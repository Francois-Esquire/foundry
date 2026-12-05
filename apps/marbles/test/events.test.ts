import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { basename, join, resolve as resolvePath } from "node:path";
import type { TaskEvent } from "@foundry/tasks";
import { Tasks, taskId } from "@foundry/tasks";
import { MemoryTaskStore } from "@foundry/tasks/store/memory";
import { observe, tasks as tasksWord } from "@foundry.sh/marbles";
import { sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Catalog } from "~/authoring/catalog";
import { createEngine } from "~/create";
import { openWorkspaceRecords } from "~/database/managed";
import { openDatabase } from "~/database/open";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import type { Engine } from "~/lib/engine";
import { DELIVERY_POLL_MS, Delivery, retryDelay } from "~/lib/events";
import type { WorkspaceRecords } from "~/lib/events/records";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import type {
  DeliveredEvent,
  DomainEvent,
  Handler,
  MarblesEvent,
  RawEvent,
} from "~/lib/events/source";
import { TASKS } from "~/lib/events/source";
import type { DeliveryRecord } from "~/lib/events/store";
import { applyOutcome, MemoryDeliveryStore } from "~/lib/events/store";
import { recordSpawned } from "~/process/spawned";
import { readStatus } from "~/process/status";
import { ManualClock } from "./helpers/clock";
import { testEngine } from "./helpers/engine";
import type { TestMachine } from "./helpers/records";
import { testMachine } from "./helpers/records";
import { seedWorkspace } from "./helpers/registry";

const REFUSED = /refused/;
const DAY = 24 * 60 * 60 * 1000;

function causedBy(pattern: RegExp): (error: unknown) => boolean {
  return (error) => {
    for (let cause = error; cause instanceof Error; cause = cause.cause) {
      if (pattern.test(cause.message)) {
        return true;
      }
    }
    return false;
  };
}

function titles(events: readonly DomainEvent<TaskEvent>[]): string[] {
  return events.flatMap((event) =>
    event.data.tasks.map((delta) => delta.after?.title ?? `-${delta.id}`)
  );
}

let machine: TestMachine;
const engines: Engine[] = [];

beforeAll(async () => {
  machine = await testMachine();
});

afterAll(() => {
  machine.close();
});

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
});

function engineWith(
  state: string | undefined,
  observers: Readonly<
    Record<
      string,
      | Handler<DomainEvent<TaskEvent>>
      | {
          readonly concurrency?: number;
          readonly handler: Handler<DomainEvent<TaskEvent>>;
          readonly retries?: number;
          readonly timeout?: number;
          readonly types?: readonly string[];
        }
    >
  >,
  print: (line: string) => void = () => undefined
): Engine {
  const engine = testEngine({
    print,
    ...(state
      ? { records: machine.records(state), state, workspaceId: basename(state) }
      : {}),
  });
  for (const [name, entry] of Object.entries(observers)) {
    if (typeof entry === "function") {
      engine.observe(TASKS, entry, { name });
    } else {
      engine.observe(TASKS, entry.handler, {
        concurrency: entry.concurrency,
        name,
        retries: entry.retries,
        timeout: entry.timeout,
        types: entry.types,
      });
    }
  }
  engines.push(engine);
  return engine;
}

const BACKENDS = [
  {
    name: "memory",
    open: () => {
      const records = new MemoryWorkspaceRecords({ scope: "mem-ws" });
      return {
        close: () => records.close(),
        records,
        scope: "mem-ws",
        state: undefined as string | undefined,
      };
    },
  },
  {
    name: "sqlite",
    open: () => {
      const state = machine.workspace();
      const records = machine.records(state);
      return {
        close: () => records.close(),
        records,
        scope: basename(state),
        state,
      };
    },
  },
] as const;

describe.each(BACKENDS)("event delivery lifecycle ($name)", (backend) => {
  it("delivers independently to multiple observers, skips late observers, deletes on acceptance, and supports self-writes", async () => {
    const { close, records, scope, state } = backend.open();
    const clock = new ManualClock();
    const tasks = new Tasks({ store: records.taskStore });
    await tasks.create({ title: "Before any observer" });

    const seenA: DeliveredEvent<DomainEvent<TaskEvent>>[] = [];
    const seenB: string[] = [];
    const argCounts: number[] = [];
    const hungGate = Promise.withResolvers<void>();
    const hungEntered = Promise.withResolvers<void>();

    const delivery = new Delivery({
      clock,
      print: () => undefined,
      records,
    });
    delivery.observe(
      TASKS,
      async (event, ...extra: unknown[]) => {
        argCounts.push(1 + extra.length);
        seenA.push(event);
        const created = event.data.tasks.find(
          (delta) =>
            delta.before === null && delta.after?.tags.includes("follow")
        );
        if (created !== undefined) {
          await tasks.create({ title: `Follow ${created.after?.title}` });
        }
      },
      { name: "alpha" }
    );
    delivery.observe(
      TASKS,
      async (event) => {
        seenB.push(titles([event]).join(","));
        if (seenB.length === 1) {
          hungEntered.resolve();
          await hungGate.promise;
        }
      },
      { name: "slow" }
    );
    const unwatch = records.watch(() => delivery.wake());
    await delivery.start();
    await delivery.idle();

    await tasks.create({ tags: ["follow"], title: "First" });
    await tasks.create({ title: "Second" });
    delivery.wake();

    await hungEntered.promise;
    await vi.waitFor(() =>
      expect(titles(seenA), "alpha never blocked by slow").toEqual([
        "First",
        "Second",
        "Follow First",
      ])
    );
    expect(argCounts, "handler takes one argument").toEqual([1, 1, 1]);
    expect(seenA[0]?.signal, "event carries AbortSignal").toBeInstanceOf(
      AbortSignal
    );
    expect(seenA[0]?.scope, "event carries workspace scope").toBe(scope);
    expect(seenB, "slow still on first").toEqual(["First"]);
    if (state !== undefined) {
      expect(
        (await machine.deliveries(state)).length,
        "records remain until all observers finish"
      ).toBe(3);
    }

    hungGate.resolve();
    await vi.waitFor(() =>
      expect(seenB, "slow finishes all three").toEqual([
        "First",
        "Second",
        "Follow First",
      ])
    );
    await delivery.idle();
    unwatch();
    await delivery.stop();

    if (state !== undefined) {
      expect(
        await machine.deliveries(state),
        "successful records deleted at once"
      ).toEqual([]);
    }

    const lateSeen: string[] = [];
    await tasks.create({ title: "Between restarts" });
    const next = new Delivery({ clock, print: () => undefined, records });
    next.observe(
      TASKS,
      (event) => {
        seenA.push(event);
      },
      { name: "alpha" }
    );
    next.observe(
      TASKS,
      (event) => {
        lateSeen.push(titles([event]).join(","));
      },
      { name: "late" }
    );
    await next.start();
    await next.idle();
    expect(
      titles(seenA),
      "persisted observer receives event recorded while stopped"
    ).toEqual(["First", "Second", "Follow First", "Between restarts"]);
    expect(
      lateSeen,
      "observer added after event was recorded gets nothing for it"
    ).toEqual([]);

    await tasks.create({ title: "After late joined" });
    next.wake();
    await next.idle();
    expect(lateSeen, "late observer receives subsequent events").toEqual([
      "After late joined",
    ]);
    expect(
      (await records.deliveries.observers()).map((observer) => observer.name),
      "removed observer dropped from persisted observers"
    ).toEqual(["alpha", "late"]);
    await next.stop();
    if (state !== undefined) {
      expect(await machine.deliveries(state)).toEqual([]);
    }
    await close();
  });

  it("retries failures with step-aside, aborts signal on timeout, keeps permanent failures for 7 days, and honors concurrency", async () => {
    const { close, records, scope, state } = backend.open();
    const clock = new ManualClock();
    const lines: string[] = [];
    const tasks = new Tasks({ store: records.taskStore });
    const calls: string[] = [];
    const abortedSignals: boolean[] = [];

    const delivery = new Delivery({
      clock,
      print: (line) => lines.push(line),
      records,
      retention: 7 * DAY,
    });
    delivery.observe(
      TASKS,
      (event) => {
        const title = titles([event]).join(",");
        calls.push(title);
        if (title === "Flaky") {
          throw new Error("always fails");
        }
      },
      { name: "flaky" }
    );
    delivery.observe(
      TASKS,
      (event) => {
        const title = titles([event]).join(",");
        if (title !== "Timeout") {
          return;
        }
        return new Promise<void>((_resolve, reject) => {
          event.signal.addEventListener("abort", () => {
            abortedSignals.push(event.signal.aborted);
            reject(event.signal.reason);
          });
        });
      },
      { name: "slow-timeout", retries: 0, timeout: 5000 }
    );

    let active = 0;
    let peak = 0;
    const gates: (() => void)[] = [];
    delivery.observe(
      TASKS,
      async () => {
        active += 1;
        peak = Math.max(peak, active);
        const gate = Promise.withResolvers<void>();
        gates.push(gate.resolve);
        await gate.promise;
        active -= 1;
      },
      { concurrency: 3, name: "parallel" }
    );

    await delivery.start();
    await delivery.idle();

    await tasks.create({ title: "Flaky" });
    await tasks.create({ title: "Behind" });
    await tasks.create({ title: "Third" });
    await tasks.create({ title: "Fourth" });
    delivery.wake();

    await vi.waitFor(() => expect(gates).toHaveLength(3));
    expect(peak, "concurrency option caps parallel calls at 3").toBe(3);
    for (const release of gates.splice(0)) {
      release();
    }
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    for (const release of gates.splice(0)) {
      release();
    }
    await delivery.idle();

    expect(
      calls,
      "failed event stepped aside so events behind ran immediately"
    ).toEqual(["Flaky", "Behind", "Third", "Fourth"]);

    clock.advance(retryDelay(1));
    await delivery.idle();
    expect(calls, "default retries=1 runs one retry then stops").toEqual([
      "Flaky",
      "Behind",
      "Third",
      "Fourth",
      "Flaky",
    ]);

    clock.advance(retryDelay(2) * 10);
    await delivery.idle();
    expect(calls, "no further retries after retries used up").toHaveLength(5);

    await tasks.create({ title: "Timeout" });
    delivery.wake();
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    for (const release of gates.splice(0)) {
      release();
    }
    clock.advance(5000);
    await delivery.idle();
    expect(abortedSignals, "timeout aborts event.signal").toEqual([true]);

    const failures = await records.deliveries.failed();
    expect(
      failures,
      "permanent failures kept with scope, observer, and error"
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          attempts: 2,
          lastError: "always fails",
          observer: "flaky",
          scope,
          source: "tasks",
        }),
        expect.objectContaining({
          attempts: 1,
          lastError: "the handler did not finish within 5s",
          observer: "slow-timeout",
          scope,
          source: "tasks",
        }),
      ])
    );

    if (state !== undefined) {
      await seedWorkspace(machine.root, {
        config: null,
        firstSeen: new Date(clock.now()).toISOString(),
        hosted: false,
        id: scope,
        lastSeen: new Date(clock.now()).toISOString(),
        root: state,
      });
      const report = await readStatus(machine.root);
      const workspace = report.workspaces.find((w) => w.id === scope);
      expect(workspace?.failedDeliveries).toHaveLength(2);
    }

    clock.advance(7 * DAY - 60_000);
    await delivery.idle();
    expect(await records.deliveries.failed(), "kept until 7 days").toHaveLength(
      2
    );

    clock.advance(10 * 60 * 1000);
    await delivery.idle();
    expect(await records.deliveries.failed(), "deleted after 7 days").toEqual(
      []
    );

    await delivery.stop();
    await close();
  });
});

describe("multi-receiver delivery record", () => {
  it("keeps one JSON record across receivers, deletes only when every receiver accepts, and retains on failure", async () => {
    const store = new MemoryDeliveryStore();
    const storeA = store.forScope("ws-a");
    const storeB = store.forScope("ws-b");
    const now = Date.now();
    await storeA.syncObservers(
      [{ name: "obs-a", source: "tasks", types: null }],
      now
    );
    await storeB.syncObservers(
      [{ name: "obs-b", source: "tasks", types: null }],
      now
    );

    const event: MarblesEvent = {
      data: { ok: true },
      id: "evt-multi-1",
      scope: "ws-a",
      timestamp: new Date(now).toISOString(),
      type: "tasks.changed",
    };
    const woken = store.record("tasks", [event], ["ws-a", "ws-b"], now);
    expect([...woken].sort()).toEqual(["ws-a", "ws-b"]);
    expect(
      store.records(),
      "single delivery record for both receivers"
    ).toEqual([
      {
        accepted: [],
        deliveries: {
          "ws-a": { "obs-a": { attempts: 0, status: "pending" } },
          "ws-b": { "obs-b": { attempts: 0, status: "pending" } },
        },
        event,
        failedAt: null,
        id: "evt-multi-1",
        receivers: ["ws-a", "ws-b"],
        recordedAt: now,
        source: "tasks",
      } satisfies DeliveryRecord,
    ]);

    const claimA = await storeA.claimNext(
      { name: "obs-a", source: "tasks" },
      now
    );
    expect(claimA.kind).toBe("claimed");
    if (claimA.kind === "claimed") {
      await storeA.recordOutcome(
        { name: "obs-a", source: "tasks" },
        { id: claimA.id, scope: claimA.scope },
        { kind: "succeeded" },
        now
      );
    }
    expect(store.records()[0]?.accepted, "only ws-a accepted so far").toEqual([
      "ws-a",
    ]);

    const claimB = await storeB.claimNext(
      { name: "obs-b", source: "tasks" },
      now
    );
    expect(claimB.kind).toBe("claimed");
    if (claimB.kind === "claimed") {
      await storeB.recordOutcome(
        { name: "obs-b", source: "tasks" },
        { id: claimB.id, scope: claimB.scope },
        { kind: "succeeded" },
        now
      );
    }
    expect(store.records(), "deleted once every receiver accepts").toEqual([]);
  });
});

describe("observe options and refusals", () => {
  it("refuses invalid names, duplicates, timeouts, retries, and concurrency, and forwards valid options from authoring", async () => {
    const engine = engineWith(undefined, {});
    engine.observe(TASKS, () => undefined, { name: "twice" });
    expect(() =>
      engine.observe(TASKS, () => undefined, { name: "twice" })
    ).toThrow('named "twice" is already declared');
    expect(() => engine.observe(TASKS, () => undefined)).toThrow(
      "give the observer a name"
    );
    expect(() =>
      engine.observe(TASKS, () => undefined, { name: "bad-r", retries: -1 })
    ).toThrow("retries");
    expect(() =>
      engine.observe(TASKS, () => undefined, { concurrency: 0, name: "bad-c" })
    ).toThrow("concurrency");
    expect(() =>
      observe(tasksWord, () => undefined, { name: "a", retries: 1.5 })
    ).toThrow("retries");
    expect(() =>
      observe(tasksWord, () => undefined, { concurrency: -2, name: "b" })
    ).toThrow("concurrency");

    let active = 0;
    let peak = 0;
    const gates: (() => void)[] = [];
    const obs = observe(
      tasksWord,
      async () => {
        active += 1;
        peak = Math.max(peak, active);
        const gate = Promise.withResolvers<void>();
        gates.push(gate.resolve);
        await gate.promise;
        active -= 1;
      },
      { concurrency: 2, name: "authored", retries: 0 }
    );
    expect(obs.concurrency).toBe(2);
    expect(obs.retries).toBe(0);
    const catalog = Catalog.collect([obs]);
    const hosted = createEngine({
      catalog,
      print: () => undefined,
      providers: [],
      root: machine.root,
      workspaceId: "authored-ws",
    });
    engines.push(hosted);
    await hosted.start();
    const tasks = new Tasks({ store: hosted.taskStore });
    await tasks.create({ title: "One" });
    await tasks.create({ title: "Two" });
    await tasks.create({ title: "Three" });
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    expect(peak).toBe(2);
    for (const release of gates.splice(0)) {
      release();
    }
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    for (const release of gates.splice(0)) {
      release();
    }
  });
});

describe("delivery guards", () => {
  it("commits a task change and its delivery record together, or neither", async () => {
    const state = machine.workspace();
    const seen: DomainEvent<TaskEvent>[] = [];
    const engine = engineWith(state, {
      notify: (payload) => {
        seen.push(payload);
      },
    });
    const tasks = new Tasks({ store: engine.taskStore });
    await engine.start();
    await tasks.create({ title: "Before" });
    await vi.waitFor(() => expect(titles(seen)).toEqual(["Before"]));
    const { database } = machine.database;
    await database.run(
      sql.raw(
        "CREATE TRIGGER refuse_delivery BEFORE INSERT ON marbles_deliveries WHEN NEW.record LIKE '%Lost change%' BEGIN SELECT RAISE(ABORT, 'refused'); END"
      )
    );
    await database.run(
      sql.raw(
        "CREATE TRIGGER refuse_task BEFORE INSERT ON tasks WHEN NEW.title = 'Lost task' BEGIN SELECT RAISE(ABORT, 'refused'); END"
      )
    );
    try {
      await expect(tasks.create({ title: "Lost change" })).rejects.toSatisfy(
        causedBy(REFUSED)
      );
      await expect(tasks.create({ title: "Lost task" })).rejects.toSatisfy(
        causedBy(REFUSED)
      );
    } finally {
      await database.run(sql.raw("DROP TRIGGER refuse_delivery"));
      await database.run(sql.raw("DROP TRIGGER refuse_task"));
    }

    expect((await tasks.list()).items.map((t) => t.title)).toEqual(["Before"]);
    await tasks.create({ title: "After" });
    await vi.waitFor(() => expect(titles(seen)).toEqual(["Before", "After"]));
    await vi.waitFor(async () =>
      expect(await machine.deliveries(state)).toEqual([])
    );
  });

  it("counts an attempt as used and never re-runs it when the process dies mid-handler", async () => {
    const state = machine.workspace();
    const script = join(state, "deliverer.ts");
    writeFileSync(
      script,
      `import { openDatabase } from ${JSON.stringify(resolvePath("src/database/open.ts"))};
import { DatabaseWorkspaceRecords } from ${JSON.stringify(resolvePath("src/database/tasks.ts"))};
import { NODE_OWNER_LIVENESS } from ${JSON.stringify(resolvePath("src/host/liveness.ts"))};
import { Delivery } from ${JSON.stringify(resolvePath("src/lib/events/index.ts"))};
import { TASKS } from ${JSON.stringify(resolvePath("src/lib/events/source.ts"))};
const opened = await openDatabase(${JSON.stringify(machine.database.file)});
if (opened === undefined) throw new Error("no database");
const records = new DatabaseWorkspaceRecords({ liveness: NODE_OWNER_LIVENESS, database: opened.database, scope: ${JSON.stringify(basename(state))} });
const delivery = new Delivery({ print: () => undefined, records });
delivery.observe(TASKS, () => { process.stdout.write("handling\\n"); return new Promise(() => undefined); }, { name: "notify" });
records.watch(() => delivery.wake());
await delivery.start();
process.stdout.write("delivering\\n");
setInterval(() => undefined, 1000);
`
    );
    const deliverer = spawn("bun", [script], { cwd: resolvePath(".") });
    recordSpawned(deliverer.pid, false);
    let output = "";
    const said = (text: string) =>
      new Promise<void>((ready, reject) => {
        const look = () => {
          if (output.includes(text)) {
            ready();
          }
        };
        deliverer.stdout?.on("data", (chunk: Buffer) => {
          output += chunk.toString();
          look();
        });
        deliverer.once("exit", (code) => reject(new Error(`exited ${code}`)));
        look();
      });
    try {
      await said("delivering");
      const writer = machine.records(state);
      await new Tasks({ store: writer.taskStore }).create({
        title: "Interrupted",
      });
      await writer.close();
      await said("handling");
    } finally {
      deliverer.kill("SIGKILL");
    }
    await new Promise((settle) => deliverer.once("exit", settle));

    const seen: DomainEvent<TaskEvent>[] = [];
    const next = engineWith(state, {
      notify: (payload) => {
        seen.push(payload);
      },
    });
    await next.start();
    await new Tasks({ store: next.taskStore }).create({ title: "After crash" });
    await vi.waitFor(() => expect(titles(seen)).toEqual(["After crash"]), {
      timeout: DELIVERY_POLL_MS * 5,
    });
    const probe = machine.records(state);
    const failed = await probe.deliveries.failed();
    expect(failed).toEqual([
      expect.objectContaining({
        attempts: 1,
        observer: "notify",
        scope: basename(state),
        source: "tasks",
      }),
    ]);
    await probe.close();
  });

  it("filters events by observer types, isolates execution context, and refuses writes after losing delivery claim", async () => {
    const caller = new AsyncLocalStorage<string>();
    const contextSeen: (string | undefined)[] = [];
    const wantedIds: string[] = [];
    const state = machine.workspace();
    const records = machine.records(state);
    const delivery = new Delivery({ print: () => undefined, records });
    delivery.observe(
      TASKS,
      (event: MarblesEvent) => {
        contextSeen.push(caller.getStore());
        wantedIds.push(event.id);
      },
      { name: "picky", types: ["tasks.wanted"] }
    );
    await delivery.start();
    await delivery.idle();

    const makeEvent = (id: string, type: string): RawEvent => ({
      at: new Date(0).toISOString(),
      id,
      type,
    });
    await caller.run("caller-context", async () => {
      await machine.database.database.transaction((transaction) =>
        records.changes.record(transaction, "tasks", [
          makeEvent("a", "tasks.wanted"),
          makeEvent("b", "tasks.other"),
          makeEvent("c", "tasks.wanted"),
        ])
      );
      delivery.wake();
    });
    await delivery.idle();
    await delivery.stop();
    expect(wantedIds).toEqual(["a", "c"]);
    expect(contextSeen).toEqual([undefined, undefined]);
    expect(await machine.deliveries(state)).toEqual([]);

    const older = machine.records(state);
    expect(await older.claimDelivery()).toBeUndefined();
    await older.releaseDelivery();
    const newer = machine.records(state);
    expect(await newer.claimDelivery()).toBeUndefined();
    expect(
      await older.deliveries.claimNext(
        { name: "picky", source: "tasks" },
        Date.now()
      )
    ).toEqual({ kind: "unclaimed" });
    expect(
      await older.deliveries.recordOutcome(
        { name: "picky", source: "tasks" },
        { id: "x", scope: basename(state) },
        { kind: "succeeded" },
        Date.now()
      )
    ).toBe(false);
    await older.close();
    await newer.close();
    await records.close();
  });

  it("hands delivery from one engine to the next without holding up zero-observer engines or keeping processes alive", async () => {
    const state = machine.workspace();
    const idle = engineWith(state, {});
    await idle.start();

    const calls: string[] = [];
    const older = engineWith(state, {
      notify: (event) => {
        calls.push(`old:${titles([event]).join()}`);
      },
    });
    await older.start();
    const lines: string[] = [];
    const newer = engineWith(
      state,
      {
        notify: (event) => {
          calls.push(`new:${titles([event]).join()}`);
        },
      },
      (line) => lines.push(line)
    );
    await newer.start();
    expect(lines.some((line) => line.includes("not delivering here"))).toBe(
      true
    );
    const tasks = new Tasks({ store: newer.taskStore });
    await tasks.create({ title: "One" });
    await vi.waitFor(() => expect(calls).toEqual(["old:One"]), {
      timeout: DELIVERY_POLL_MS * 5,
    });

    await older.dispose();
    engines.splice(engines.indexOf(older), 1);
    await tasks.create({ title: "Two" });
    await vi.waitFor(() => expect(calls).toEqual(["old:One", "new:Two"]), {
      timeout: DELIVERY_POLL_MS * 5,
    });
    await idle.dispose();
    engines.splice(engines.indexOf(idle), 1);

    const dir = machine.workspace();
    const script = join(dir, "never-stopped.ts");
    writeFileSync(
      script,
      `import { Delivery } from ${JSON.stringify(resolvePath("src/lib/events/index.ts"))};
import { MemoryWorkspaceRecords } from ${JSON.stringify(resolvePath("src/lib/events/records.ts"))};
import { TASKS } from ${JSON.stringify(resolvePath("src/lib/events/source.ts"))};
const delivery = new Delivery({ print: () => undefined, records: new MemoryWorkspaceRecords({ scope: "test" }) });
delivery.observe(TASKS, () => undefined, { name: "idle" });
await delivery.start();
process.stdout.write("started\\n");
`
    );
    const child = spawn("bun", [script], { cwd: resolvePath(".") });
    recordSpawned(child.pid, false);
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    const code = await new Promise((settle) => child.once("exit", settle));
    expect(output).toContain("started");
    expect(code).toBe(0);
  });

  it("gives up after stop grace, aborts signal, and stops cleanly with zero grace", async () => {
    const records = new MemoryWorkspaceRecords({ scope: "grace" });
    const clock = new ManualClock();
    const aborted: boolean[] = [];
    const entered = Promise.withResolvers<void>();
    const delivery = new Delivery({
      clock,
      print: () => undefined,
      records,
      stopGrace: 10_000,
    });
    delivery.observe(
      TASKS,
      (event) => {
        entered.resolve();
        return new Promise<void>(() => {
          event.signal.addEventListener("abort", () => {
            aborted.push(true);
          });
        });
      },
      { name: "hung" }
    );
    await delivery.start();
    await new Tasks({ store: records.taskStore }).create({ title: "Late" });
    delivery.wake();
    await entered.promise;

    let stopped = false;
    const stopping = delivery.stop().then(() => {
      stopped = true;
    });
    await vi.waitFor(() => expect(clock.waiting).toBeGreaterThanOrEqual(2));
    expect(stopped).toBe(false);
    clock.advance(10_000);
    await stopping;
    expect(aborted).toEqual([true]);
    expect(clock.ticking).toBe(0);
    await records.close();
  });

  it("takes delivery over from a process that exited holding it", async () => {
    const state = machine.workspace();
    const script = join(state, "holder.ts");
    writeFileSync(
      script,
      `import { openDatabase } from ${JSON.stringify(resolvePath("src/database/open.ts"))};
import { DatabaseWorkspaceRecords } from ${JSON.stringify(resolvePath("src/database/tasks.ts"))};
import { NODE_OWNER_LIVENESS } from ${JSON.stringify(resolvePath("src/host/liveness.ts"))};
const opened = await openDatabase(${JSON.stringify(machine.database.file)});
if (opened === undefined) throw new Error("no database");
const records = new DatabaseWorkspaceRecords({ liveness: NODE_OWNER_LIVENESS, database: opened.database, scope: ${JSON.stringify(basename(state))} });
if ((await records.claimDelivery()) !== undefined) throw new Error("not claimed");
process.stdout.write("held\\n");
setInterval(() => undefined, 1000);
`
    );
    const holder = spawn("bun", [script], { cwd: resolvePath(".") });
    recordSpawned(holder.pid, false);
    await new Promise<void>((ready, failed) => {
      holder.stdout?.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("held")) {
          ready();
        }
      });
      holder.once("exit", (code) => failed(new Error(`exited ${code}`)));
    });
    const seen: DomainEvent<TaskEvent>[] = [];
    const survivor = engineWith(state, {
      notify: (payload) => {
        seen.push(payload);
      },
    });
    try {
      await survivor.start();
      holder.kill("SIGKILL");
      await new Promise((settle) => holder.once("exit", settle));
      await vi.waitFor(
        async () => {
          const probe = machine.records(state);
          const obs = await probe.deliveries.observers();
          await probe.close();
          expect(obs.map((o) => o.name)).toEqual(["notify"]);
        },
        { timeout: DELIVERY_POLL_MS * 5 }
      );
      await new Tasks({ store: survivor.taskStore }).create({
        title: "After takeover",
      });
      await vi.waitFor(() => expect(titles(seen)).toEqual(["After takeover"]), {
        timeout: DELIVERY_POLL_MS * 5,
      });
    } finally {
      holder.kill("SIGKILL");
    }
  });

  it("delivers events recorded from another connection over SQLite", async () => {
    const state = machine.workspace();
    const seen: DomainEvent<TaskEvent>[] = [];
    const records = machine.records(state);
    const owner = new Delivery({ print: () => undefined, records });
    owner.observe(
      TASKS,
      (event) => {
        seen.push(event);
      },
      { name: "notify" }
    );
    await owner.start();
    await owner.idle();
    const elsewhere = await openDatabase(machine.database.file);
    if (elsewhere === undefined) {
      throw new Error("no database");
    }
    const otherRecords = new DatabaseWorkspaceRecords({
      database: elsewhere.database,
      liveness: NODE_OWNER_LIVENESS,
      scope: basename(state),
    });
    try {
      await new Tasks({ store: otherRecords.taskStore }).create({
        title: "From elsewhere",
      });
      await vi.waitFor(() => expect(titles(seen)).toEqual(["From elsewhere"]), {
        timeout: DELIVERY_POLL_MS * 5,
      });
    } finally {
      await otherRecords.close();
      elsewhere.close();
      await owner.stop();
      await records.close();
    }
  });
});

it("wakes the owning workspace immediately on cross-workspace task writes", async () => {
  const ownerState = machine.workspace();
  const writerState = machine.workspace();
  const owner = new DatabaseWorkspaceRecords({
    database: machine.database.database,
    liveness: NODE_OWNER_LIVENESS,
    scope: basename(ownerState),
  });
  const writer = new DatabaseWorkspaceRecords({
    database: machine.database.database,
    liveness: NODE_OWNER_LIVENESS,
    scope: basename(writerState),
  });
  let wakes = 0;
  const unwatch = owner.watch(() => {
    wakes += 1;
  });
  try {
    expect(
      await owner.claimDelivery(),
      "owner claims delivery"
    ).toBeUndefined();
    await owner.deliveries.syncObservers(
      [{ name: "notify", source: "tasks", types: null }],
      Date.now()
    );
    const ownerTasks = new Tasks({ store: owner.taskStore });
    const writerTasks = new Tasks({ store: writer.taskStore });
    const created = await ownerTasks.create({ title: "Owned" });
    await vi.waitFor(() => expect(wakes, "after own create").toBe(1), {
      timeout: 300,
    });

    await writerTasks.update(created.id, { title: "Updated from writer" });
    await vi.waitFor(
      () => expect(wakes, "after cross-workspace update").toBe(2),
      { timeout: 300 }
    );
  } finally {
    unwatch();
    await writer.close();
    await owner.close();
  }
});

it("routes MemoryWorkspaceRecords events using any existing referenced task ID", async () => {
  const backing = new MemoryTaskStore();
  const owner = new MemoryWorkspaceRecords({
    scope: "ws-owner",
    store: backing,
  });
  const writer = new MemoryWorkspaceRecords({
    scope: "ws-writer",
    store: backing,
  });
  try {
    await owner.deliveries.syncObservers(
      [{ name: "notify", source: "tasks", types: null }],
      0
    );
    const ownerTasks = new Tasks({ store: owner.taskStore });
    const created = await ownerTasks.create({ title: "Owned" });
    const initial = await owner.deliveries.claimNext(
      { name: "notify", source: "tasks" },
      1
    );
    expect(initial.kind, "initial create claimed").toBe("claimed");

    await writer.taskStore.commit({
      events: [
        {
          at: new Date(0).toISOString(),
          dependencies: { added: [], removed: [] },
          id: "ev-dep",
          tasks: [],
          type: "tasks.changed",
        },
      ],
      putDependencies: [
        {
          dependsOnId: created.id,
          taskId: "missing-task" as typeof created.id,
        },
      ],
    });
    const depClaim = await owner.deliveries.claimNext(
      { name: "notify", source: "tasks" },
      2
    );
    expect(depClaim.kind, "dependency event routed via dependsOnId").toBe(
      "claimed"
    );

    await writer.taskStore.commit({
      deleteTasks: ["missing-task" as typeof created.id, created.id],
      events: [
        {
          at: new Date(0).toISOString(),
          dependencies: { added: [], removed: [] },
          id: "ev-del",
          tasks: [],
          type: "tasks.changed",
        },
      ],
    });
    const delClaim = await owner.deliveries.claimNext(
      { name: "notify", source: "tasks" },
      3
    );
    expect(delClaim.kind, "delete event routed via second deleteTasks ID").toBe(
      "claimed"
    );
  } finally {
    await writer.close();
    await owner.close();
  }
});

it("rejects malformed event scopes before mutating MemoryWorkspaceRecords", async () => {
  const backing = new MemoryTaskStore();
  const records = new MemoryWorkspaceRecords({
    scope: "ws-valid",
    store: backing,
  });
  try {
    const [existing] = await new Tasks({ store: records.taskStore }).create([
      { title: "Seed" },
    ]);
    expect(existing, "seed task created").toBeDefined();
    if (existing === undefined) {
      return;
    }
    const malformed = {
      ...existing,
      id: "task-malformed" as typeof existing.id,
      scope: "bad\u0000scope",
    };
    await expect(
      records.taskStore.commit({
        events: [
          {
            at: new Date(0).toISOString(),
            dependencies: { added: [], removed: [] },
            id: "ev-bad-scope",
            tasks: [{ after: malformed, before: null, id: malformed.id }],
            type: "tasks.changed",
          },
        ],
        putTasks: [malformed],
      }),
      "commit with malformed event scope rejects"
    ).rejects.toThrow(RangeError);
    expect(
      await backing.get(malformed.id),
      "store was not mutated when event validation failed"
    ).toBeNull();
  } finally {
    await records.close();
  }
});

it("clears stale observers on restart with zero observers without holding the claim", async () => {
  const state = machine.workspace();
  const first = machine.records(state);
  const firstDelivery = new Delivery({
    print: () => undefined,
    records: first,
  });
  firstDelivery.observe(TASKS, () => undefined, { name: "stale" });
  await firstDelivery.start();
  await firstDelivery.stop();
  await first.close();

  const second = machine.records(state);
  const secondDelivery = new Delivery({
    print: () => undefined,
    records: second,
  });
  const probe = machine.records(state);
  try {
    await secondDelivery.start();
    expect(
      await second.deliveries.observers(),
      "stale observer removed on zero-observer start"
    ).toEqual([]);
    expect(
      await probe.claimDelivery(),
      "zero-observer host does not hold the delivery claim"
    ).toBeUndefined();
    await probe.releaseDelivery();

    await new Tasks({ store: second.taskStore }).create({
      title: "After removing all observers",
    });
    const rows = await machine.database.database.all<{ count: number }>(
      sql`select count(*) as count from marbles_deliveries where scope = ${basename(state)}`
    );
    expect(
      rows[0]?.count,
      "no pending delivery rows created after removing all observers"
    ).toBe(0);
  } finally {
    await secondDelivery.stop();
    await probe.close();
    await second.close();
  }
});

it("enforces exclusive delivery claims across MemoryWorkspaceRecords sharing a store and scope", async () => {
  const backing = new MemoryTaskStore();
  const first = new MemoryWorkspaceRecords({
    scope: "ws-shared",
    store: backing,
  });
  const second = new MemoryWorkspaceRecords({
    scope: "ws-shared",
    store: backing,
  });
  const clock = new ManualClock();
  const seenFirst: string[] = [];
  const seenSecond: string[] = [];
  const d1 = new Delivery({ clock, print: () => undefined, records: first });
  const d2 = new Delivery({ clock, print: () => undefined, records: second });
  d1.observe(
    TASKS,
    (event) => {
      seenFirst.push(event.id);
    },
    { name: "obs" }
  );
  d2.observe(
    TASKS,
    (event) => {
      seenSecond.push(event.id);
    },
    { name: "obs" }
  );
  const offFirst = first.watch(() => d1.wake());
  const offSecond = second.watch(() => d2.wake());
  try {
    await d1.start();
    await d2.start();
    const tasks = new Tasks({ store: first.taskStore });
    await tasks.create({ title: "Once" });
    await d1.idle();
    await d2.idle();
    expect(seenFirst).toHaveLength(1);
    expect(seenSecond).toHaveLength(0);

    await d1.stop();
    clock.advance(DELIVERY_POLL_MS);
    await d2.idle();
    await tasks.create({ title: "After handoff" });
    await d2.idle();
    expect(seenFirst).toHaveLength(1);
    expect(seenSecond).toHaveLength(1);
  } finally {
    offFirst();
    offSecond();
    await d1.stop();
    await d2.stop();
    await first.close();
    await second.close();
  }
});

it("handles special prototype property names as scopes and observer names", async () => {
  const clock = new ManualClock();
  const records = new MemoryWorkspaceRecords({ scope: "__proto__" });
  const delivery = new Delivery({ clock, print: () => undefined, records });
  let protoCalls = 0;
  let constructorCalls = 0;
  delivery.observe(
    TASKS,
    () => {
      protoCalls += 1;
      if (protoCalls === 1) {
        throw new Error("first proto failure");
      }
    },
    { name: "__proto__", retries: 1 }
  );
  delivery.observe(
    TASKS,
    () => {
      constructorCalls += 1;
      throw new Error("constructor terminal failure");
    },
    { name: "constructor", retries: 0 }
  );
  try {
    await delivery.start();
    await delivery.idle();
    await new Tasks({ store: records.taskStore }).create({
      title: "Special names",
    });
    delivery.wake();
    await delivery.idle();
    expect(protoCalls, "__proto__ attempted once before retry").toBe(1);
    expect(constructorCalls, "constructor failed terminally").toBe(1);

    clock.advance(retryDelay(1));
    await delivery.idle();
    expect(protoCalls, "__proto__ retried and succeeded").toBe(2);

    const failed = await records.deliveries.failed();
    expect(
      failed.map((entry) => ({
        observer: entry.observer,
        scope: entry.scope,
      })),
      "failed delivery preserves special names"
    ).toEqual([{ observer: "constructor", scope: "__proto__" }]);
  } finally {
    await delivery.stop();
    await records.close();
  }
});

it("releases an unrun claim when stop({ grace }) begins while claimNext is in flight so a successor delivers it", async () => {
  const clock = new ManualClock();
  const backing = new MemoryTaskStore();
  const memory = new MemoryWorkspaceRecords({
    scope: "stop-race",
    store: backing,
  });
  const entered = Promise.withResolvers<void>();
  const releaseClaim = Promise.withResolvers<void>();
  let holdNext = false;
  const records: WorkspaceRecords = {
    claimDelivery: () => memory.claimDelivery(),
    close: () => memory.close(),
    deliveries: {
      ...memory.deliveries,
      claimNext: async (key, now) => {
        if (holdNext) {
          holdNext = false;
          entered.resolve();
          await releaseClaim.promise;
        }
        return memory.deliveries.claimNext(key, now);
      },
    },
    releaseDelivery: () => memory.releaseDelivery(),
    taskStore: memory.taskStore,
    watch: (listener) => memory.watch(listener),
  };
  let handled = 0;
  const delivery = new Delivery({ clock, print: () => undefined, records });
  delivery.observe(
    TASKS,
    () => {
      handled += 1;
    },
    { name: "worker" }
  );
  const successorRecords = new MemoryWorkspaceRecords({
    scope: "stop-race",
    store: backing,
  });
  const successor = new Delivery({
    clock,
    print: () => undefined,
    records: successorRecords,
  });
  let successorHandled = 0;
  successor.observe(
    TASKS,
    () => {
      successorHandled += 1;
    },
    { name: "worker" }
  );
  try {
    await delivery.start();
    await delivery.idle();

    holdNext = true;
    await new Tasks({ store: memory.taskStore }).create({
      title: "Raced with stop",
    });
    delivery.wake();
    await entered.promise;

    const stopping = delivery.stop({ grace: 5000 });
    releaseClaim.resolve();
    await stopping;

    expect(handled, "no handler launched after stop began").toBe(0);

    await successor.start();
    await successor.idle();
    expect(successorHandled, "successor receives the unrun event").toBe(1);
    expect(
      await successorRecords.deliveries.failed(),
      "no spurious failed delivery"
    ).toEqual([]);
  } finally {
    await successor.stop();
    await successorRecords.close();
    await memory.close();
  }
});

it("reclaims and resumes delivery after losing the claim mid-run", async () => {
  const clock = new ManualClock();
  const memory = new MemoryWorkspaceRecords({ scope: "reclaim" });
  let lost = false;
  let competitorHolding = false;
  const records: WorkspaceRecords = {
    claimDelivery: async () =>
      competitorHolding ? "other-host" : memory.claimDelivery(),
    close: () => memory.close(),
    deliveries: {
      ...memory.deliveries,
      claimNext: async (key, now) => {
        if (lost) {
          return { kind: "unclaimed" };
        }
        return memory.deliveries.claimNext(key, now);
      },
    },
    releaseDelivery: () => memory.releaseDelivery(),
    taskStore: memory.taskStore,
    watch: (listener) => memory.watch(listener),
  };
  const seen: DomainEvent<TaskEvent>[] = [];
  const delivery = new Delivery({ clock, print: () => undefined, records });
  delivery.observe(
    TASKS,
    (event) => {
      seen.push(event);
    },
    { name: "resumer" }
  );
  try {
    await delivery.start();
    await delivery.idle();

    lost = true;
    competitorHolding = true;
    delivery.wake();
    await delivery.idle();

    await new Tasks({ store: memory.taskStore }).create({
      title: "During competing hold",
    });
    clock.advance(DELIVERY_POLL_MS);
    await delivery.idle();
    expect(titles(seen), "not delivered while competitor holds claim").toEqual(
      []
    );

    lost = false;
    competitorHolding = false;
    clock.advance(DELIVERY_POLL_MS);
    await delivery.idle();
    expect(titles(seen), "delivered after reclaiming").toEqual([
      "During competing hold",
    ]);
  } finally {
    await delivery.stop();
    await memory.close();
  }
});

it("wakes standalone ManagedWorkspaceRecords across separate handles on the same database", async () => {
  const { root } = machine;
  const owner = openWorkspaceRecords({
    state: root,
    workspaceId: "ws-m-owner",
  });
  const writer = openWorkspaceRecords({
    state: root,
    workspaceId: "ws-m-writer",
  });
  let wakes = 0;
  const unwatch = owner.watch(() => {
    wakes += 1;
  });
  const ownerDelivery = new Delivery({
    print: () => undefined,
    records: owner,
  });
  ownerDelivery.observe(TASKS, () => undefined, { name: "wake-obs" });
  try {
    await ownerDelivery.start();
    await ownerDelivery.idle();
    const ownerTasks = new Tasks({ store: owner.taskStore });
    const writerTasks = new Tasks({ store: writer.taskStore });
    const created = await ownerTasks.create({ title: "Managed owned" });
    await vi.waitFor(() => expect(wakes, "after own create").toBe(1), {
      timeout: 300,
    });

    await writerTasks.update(created.id, { title: "Updated by standalone" });
    await vi.waitFor(() => expect(wakes, "after cross-handle update").toBe(2), {
      timeout: 300,
    });
  } finally {
    unwatch();
    await ownerDelivery.stop();
    await writer.close();
    await owner.close();
  }
});

it("resolves MemoryWorkspaceRecords write scope atomically behind an in-flight transaction", async () => {
  const backing = new MemoryTaskStore();
  const owner = new MemoryWorkspaceRecords({
    scope: "ws-atomic-owner",
    store: backing,
  });
  const writer = new MemoryWorkspaceRecords({
    scope: "ws-atomic-writer",
    store: backing,
  });
  const ownerSeen: string[] = [];
  const writerSeen: string[] = [];
  const ownerDelivery = new Delivery({
    print: () => undefined,
    records: owner,
  });
  const writerDelivery = new Delivery({
    print: () => undefined,
    records: writer,
  });
  ownerDelivery.observe(
    TASKS,
    (event) => {
      ownerSeen.push(event.id);
    },
    { name: "owner-obs" }
  );
  writerDelivery.observe(
    TASKS,
    (event) => {
      writerSeen.push(event.id);
    },
    { name: "writer-obs" }
  );
  const offOwner = owner.watch(() => ownerDelivery.wake());
  const offWriter = writer.watch(() => writerDelivery.wake());
  try {
    await ownerDelivery.start();
    await writerDelivery.start();
    await ownerDelivery.idle();
    await writerDelivery.idle();

    const { promise: entered, resolve: enter } = Promise.withResolvers<void>();
    const { promise: release, resolve: unblock } =
      Promise.withResolvers<void>();
    const id = taskId("t-atomic");

    const tx = owner.taskStore.transaction?.(async (view) => {
      enter();
      await release;
      await view.commit({
        putTasks: [
          {
            createdAt: 0,
            depth: 0,
            description: null,
            id,
            metadata: {},
            parentId: null,
            path: "000001",
            revision: 1,
            scope: "ws-atomic-owner",
            settledAt: null,
            status: "open",
            tags: [],
            title: "Created in tx",
            updatedAt: 0,
          },
        ],
      });
    });
    await entered;

    const queued = writer.taskStore.commit({
      deleteTasks: [id],
      events: [
        {
          at: new Date(0).toISOString(),
          dependencies: { added: [], removed: [] },
          id: "ev-atomic-del",
          tasks: [],
          type: "tasks.changed",
        },
      ],
    });
    unblock();
    await Promise.all([tx, queued]);
    await ownerDelivery.idle();
    await writerDelivery.idle();
    expect(ownerSeen).toEqual(["ev-atomic-del"]);
    expect(writerSeen).toEqual([]);
  } finally {
    offOwner();
    offWriter();
    await ownerDelivery.stop();
    await writerDelivery.stop();
    await writer.close();
    await owner.close();
  }
});

it("retries persisting a transient recordOutcome failure so retries still execute", async () => {
  const clock = new ManualClock();
  const memory = new MemoryWorkspaceRecords({ scope: "retry-outcome" });
  let failOutcomeOnce = true;
  const records: WorkspaceRecords = {
    claimDelivery: () => memory.claimDelivery(),
    close: () => memory.close(),
    deliveries: {
      ...memory.deliveries,
      recordOutcome: async (key, target, outcome, now) => {
        if (failOutcomeOnce) {
          failOutcomeOnce = false;
          throw new Error("transient busy");
        }
        return memory.deliveries.recordOutcome(key, target, outcome, now);
      },
    },
    releaseDelivery: () => memory.releaseDelivery(),
    taskStore: memory.taskStore,
    watch: (listener) => memory.watch(listener),
  };
  let attempts = 0;
  const delivery = new Delivery({ clock, print: () => undefined, records });
  delivery.observe(
    TASKS,
    () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("first attempt failed");
      }
    },
    { name: "flaky", retries: 1 }
  );
  try {
    await delivery.start();
    await delivery.idle();
    await new Tasks({ store: memory.taskStore }).create({ title: "Retry me" });
    delivery.wake();
    await delivery.idle();
    expect(attempts, "first attempt ran before transient outcome failure").toBe(
      1
    );

    clock.advance(DELIVERY_POLL_MS);
    await delivery.idle();
    expect(attempts, "outcome flushed on tick and retry attempt executed").toBe(
      2
    );
    expect(await memory.deliveries.failed()).toEqual([]);
  } finally {
    await delivery.stop();
    await memory.close();
  }
});

it("retries zero-observer cleanup after an earlier host releases delivery", async () => {
  const clock = new ManualClock();
  const state = machine.workspace();
  const first = machine.records(state);
  const firstDelivery = new Delivery({
    clock,
    print: () => undefined,
    records: first,
  });
  firstDelivery.observe(TASKS, () => undefined, { name: "old-obs" });

  const second = machine.records(state);
  const secondDelivery = new Delivery({
    clock,
    print: () => undefined,
    records: second,
  });
  try {
    await firstDelivery.start();
    await secondDelivery.start();
    expect(
      (await second.deliveries.observers()).map((o) => o.name),
      "stale observer still present while first host holds delivery"
    ).toEqual(["old-obs"]);

    await firstDelivery.stop();
    clock.advance(DELIVERY_POLL_MS);
    await secondDelivery.idle();

    expect(
      await second.deliveries.observers(),
      "zero-observer successor cleared stale observers after handoff"
    ).toEqual([]);
    await new Tasks({ store: second.taskStore }).create({
      title: "After zero-observer cleanup",
    });
    const rows = await machine.database.database.all<{ count: number }>(
      sql`select count(*) as count from marbles_deliveries where scope = ${basename(state)}`
    );
    expect(rows[0]?.count, "no leaked delivery rows").toBe(0);
  } finally {
    await secondDelivery.stop();
    await firstDelivery.stop();
    await second.close();
    await first.close();
  }
});

it("scopes pruneFailed to each workspace and ignores non-running entries in applyOutcome", async () => {
  const clock = new ManualClock();
  const stateA = machine.workspace();
  const stateB = machine.workspace();
  const recA = machine.records(stateA);
  const recB = machine.records(stateB);
  const dA = new Delivery({
    clock,
    print: () => undefined,
    records: recA,
    retention: 60_000,
  });
  const dB = new Delivery({
    clock,
    print: () => undefined,
    records: recB,
    retention: 1000,
  });
  dA.observe(
    TASKS,
    () => {
      throw new Error("permanent failure in A");
    },
    { name: "fail-a", retries: 0 }
  );
  try {
    await dA.start();
    await dA.idle();
    await new Tasks({ store: recA.taskStore }).create({ title: "Fail A" });
    dA.wake();
    await dA.idle();
    expect(await recA.deliveries.failed()).toHaveLength(1);

    clock.advance(5000);
    await dB.start();
    await dB.idle();
    expect(
      await recA.deliveries.failed(),
      "workspace B pruning with shorter retention must not delete workspace A's failure"
    ).toHaveLength(1);

    const backing = new MemoryTaskStore();
    const memA = new MemoryWorkspaceRecords({ scope: "mem-a", store: backing });
    const memB = new MemoryWorkspaceRecords({ scope: "mem-b", store: backing });
    const mdA = new Delivery({
      clock,
      print: () => undefined,
      records: memA,
      retention: 60_000,
    });
    mdA.observe(
      TASKS,
      () => {
        throw new Error("fail mem A");
      },
      { name: "fail-mem-a", retries: 0 }
    );
    await mdA.start();
    await mdA.idle();
    await new Tasks({ store: memA.taskStore }).create({ title: "Fail mem A" });
    mdA.wake();
    await mdA.idle();
    expect(await memB.deliveries.pruneFailed(clock.now() + 100_000)).toBe(0);
    expect(await memA.deliveries.failed()).toHaveLength(1);
    await mdA.stop();
    await memA.close();
    await memB.close();

    const record: DeliveryRecord = {
      accepted: ["ws"],
      deliveries: {
        ws: {
          obs: {
            attempts: 1,
            failedAt: 10,
            lastError: "abandoned",
            status: "failed",
          },
        },
      },
      event: {
        data: {},
        id: "ev-1",
        scope: "ws",
        timestamp: new Date(0).toISOString(),
        type: "tasks.changed",
      },
      failedAt: 10,
      id: "ev-1",
      receivers: ["ws"],
      recordedAt: 0,
      source: "tasks",
    };
    const applied = applyOutcome(
      record,
      "ws",
      "obs",
      { kind: "succeeded" },
      20
    );
    expect(applied.changed).toBe(false);
    expect(applied.next).toBe(record);
  } finally {
    await dB.stop();
    await dA.stop();
    await recB.close();
    await recA.close();
  }
});
