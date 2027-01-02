import { basename } from "node:path";
import { Tasks } from "@foundry/tasks";
import type { DomainEvent, TaskEvent } from "@foundry.sh/marbles";
import {
  agent,
  artifact,
  observe,
  run,
  sandbox,
  step,
  tasks,
  workflow,
  workspace,
} from "@foundry.sh/marbles";
import { Catalog, TaskConflictError } from "@foundry.sh/marbles/lib";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  tasks as authoringTasks,
  TaskError,
  type TaskErrorCode,
} from "~/authoring";
import type { CollectInput } from "~/authoring/catalog";
import { setHost } from "~/authoring/runtime";
import type { Engine } from "~/lib/engine";
import { TASKS } from "~/lib/events/source";
import { current } from "~/lib/runs/scope";
import { testEngine } from "./helpers/engine";
import type { TestMachine } from "./helpers/records";
import { testMachine } from "./helpers/records";
import { temporaryDirectory } from "./helpers/temporary";

const NOT_A_SOURCE = /not something Marbles emits/;
const DISPOSED = /host that held these tasks was disposed/;

const engines: Engine[] = [];
let machine: TestMachine;

beforeAll(async () => {
  machine = await testMachine();
});

afterAll(() => {
  machine.close();
});

afterEach(async () => {
  await Promise.all(engines.splice(0).map((engine) => engine.dispose()));
});

function host(state: string, askable = false, collect?: CollectInput): Engine {
  const engine = testEngine({
    askable,
    collect,
    dataDir: state,
    print: () => undefined,
    records: machine.records(state),
    workspaceId: basename(state),
  });
  engines.push(engine);
  setHost(engine);
  return engine;
}

describe("tasks", () => {
  it("is one backlog the package creates and exports", async () => {
    expect(tasks).toBeInstanceOf(Tasks);
    const again = await import("@foundry.sh/marbles");
    expect(again.tasks).toBe(tasks);
  });

  it("is held in memory in a script no host loaded", async () => {
    const task = await tasks.create({ title: "Scripted" });
    expect((await tasks.get(task.id))?.title).toBe("Scripted");
  });

  it("re-exports TaskError classes from authoring so duplicate create conflicts can be caught by instanceof", async () => {
    const state = machine.workspace();
    const engine = host(state);
    await engine.start();

    const created = await authoringTasks.create({
      id: "tsk-authoring-conflict",
      title: "Original",
    });

    let caught: unknown;
    try {
      await authoringTasks.create({
        id: created.id,
        title: "Duplicate",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TaskError);
    expect(caught).toBeInstanceOf(TaskConflictError);
    const code: TaskErrorCode | undefined =
      caught instanceof TaskError ? caught.code : undefined;
    expect(code).toBe("conflict");
  });

  it("is the host's workspace tasks, delivered to what the source observes", async () => {
    const seen: DomainEvent<TaskEvent>[] = [];
    const argCounts: number[] = [];
    const obs = observe(
      tasks,
      (event, ...extra: unknown[]) => {
        argCounts.push(1 + extra.length);
        seen.push(event);
      },
      { name: "hosted" }
    );
    const state = machine.workspace();
    const engine = host(state, false, [obs]);
    await engine.start();

    const task = await tasks.create({ tags: ["review"], title: "Hosted" });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(argCounts).toEqual([1]);
    expect(seen[0]?.id.length).toBeGreaterThan(0);
    expect(seen[0]?.type).toBe("tasks.changed");
    expect(Number.isNaN(Date.parse(seen[0]?.timestamp ?? ""))).toBe(false);
    expect(seen[0]?.scope).toBe(engine.workspaceId);
    expect(seen[0]?.data.tasks[0]).toMatchObject({
      id: task.id,
      kind: "created",
      revision: task.revision,
      status: task.status,
    });
    expect("workspace" in (seen[0] ?? {})).toBe(false);
    expect("tasks" in (seen[0] ?? {})).toBe(false);
    expect("at" in (seen[0] ?? {})).toBe(false);
    expect("id" in (seen[0]?.data ?? {})).toBe(false);
    expect("at" in (seen[0]?.data ?? {})).toBe(false);
    expect("type" in (seen[0]?.data ?? {})).toBe(false);
    const stored = async (dir: string) => {
      const records = machine.records(dir);
      try {
        return (await records.taskStore.list()).map((item) => item.id);
      } finally {
        await records.close();
      }
    };
    expect(await stored(state)).toEqual([task.id]);

    await engine.dispose();
    await expect(tasks.create({ title: "Late" })).rejects.toThrow(DISPOSED);
    await expect(tasks.list()).rejects.toThrow(DISPOSED);

    const nextState = machine.workspace();
    const next = host(nextState);
    await next.start();
    expect((await tasks.list()).items).toEqual([]);
    const moved = await tasks.create({ title: "Next workspace" });
    expect((await tasks.list()).items.map((item) => item.id)).toEqual([
      moved.id,
    ]);
    expect(await stored(state)).toEqual([task.id]);

    expect(await tasks.get(task.id), "get across workspaces").toEqual(task);
    expect(task.scope, "task carries its workspace scope").toBe(
      basename(state)
    );
    await expect(
      tasks.create({ id: task.id, title: "Duplicate id" }),
      "duplicate id across workspaces rejected"
    ).rejects.toBeInstanceOf(TaskConflictError);
    const deliveriesInNextBefore = (
      await machine.deliveries(nextState, "tasks")
    ).length;
    const updated = await tasks.update(task.id, {
      status: "completed",
      title: "Hosted updated from next",
    });
    expect(
      updated,
      "cross-workspace update keeps original scope"
    ).toMatchObject({
      id: task.id,
      scope: basename(state),
      status: "completed",
      title: "Hosted updated from next",
    });
    expect(
      (await machine.deliveries(nextState, "tasks")).length,
      "caller workspace records no event for foreign task update"
    ).toBe(deliveriesInNextBefore);
    const stateDeliveries = await machine.deliveries(state, "tasks");
    expect(
      stateDeliveries.at(-1)?.event,
      "task's own workspace records the cross-workspace change"
    ).toMatchObject({
      data: {
        tasks: [
          {
            changed: expect.arrayContaining(["title"]),
            id: task.id,
            kind: "updated",
          },
        ],
      },
      scope: basename(state),
      type: "tasks.changed",
    });
  });

  it("a handler's call starts its own run, even when a step's write woke delivery; a call in a step body still joins that step's run", async () => {
    const ids: Record<string, string> = {};
    const asked = step("observed-question").do(async () => {
      ids.asked = run.id ?? "";
      return await run.ask.question({ title: "Proceed?" });
    });
    const nested = step("nested-call").do(() => {
      ids.nested = run.id ?? "";
      return "nested";
    });
    const writer = step("waking-writer").do(async () => {
      ids.writer = run.id ?? "";
      await tasks.create({ id: "Trigger", title: "Trigger" });
      return await run.invoke(nested);
    });
    const triggerObs = observe(
      tasks,
      (event) => {
        if (event.data.tasks.some((delta) => delta.id === "Trigger")) {
          ids.handler = current.getStore()?.scope.id ?? "outside any run";
          run.invoke(asked).catch(() => undefined);
        }
      },
      { name: "trigger" }
    );
    const declarations = [asked, nested, writer, triggerObs];
    const state = temporaryDirectory("marbles-tasks-");
    const first = host(state, true, declarations);
    await first.start();
    await new Promise((done) => setTimeout(done, 0));

    await expect(run.invoke(writer)).resolves.toBe("nested");
    expect(ids.nested).toBe(ids.writer);
    const suspended = await vi.waitFor(async () => {
      const found = (await first.runs()).find(
        (item) => item.step === "observed-question"
      );
      expect(found?.status).toBe("suspended");
      return found;
    });
    expect(ids.handler).toBe("outside any run");
    expect(suspended?.id).toBe(ids.asked);
    expect(ids.asked).not.toBe(ids.writer);
    expect(
      (await first.runs()).find((item) => item.id === ids.writer)?.status
    ).toBe("complete");

    await first.stop({ cancel: true });
    await first.dispose();
    engines.splice(engines.indexOf(first), 1);
    const next = host(state, true, declarations);
    await next.start();
    const question = await vi.waitFor(async () => {
      const open = (await next.feed()).find(
        (entry) => entry.input?.status === "open"
      );
      expect(open).toBeDefined();
      return open;
    });
    await next.answer(question?.id ?? "", "yes");
    await vi.waitFor(async () =>
      expect(
        (await next.runs()).find((item) => item.id === ids.asked)?.status
      ).toBe("complete")
    );
    expect(
      (await next.runs()).filter((item) => item.step === "observed-question")
    ).toHaveLength(1);
  });

  it("an engine built inside a step body delivers outside that step's run", async () => {
    const seen: string[] = [];
    let inner: Engine | undefined;
    const builder = step("engine-builder").do(async () => {
      inner = testEngine({
        dataDir: temporaryDirectory("marbles-inner-"),
        print: () => undefined,
      });
      engines.push(inner);
      inner.observe(
        TASKS,
        () => {
          seen.push(current.getStore()?.scope.id ?? "outside any run");
        },
        { name: "inner" }
      );
      await inner.start();
      return run.id ?? "";
    });
    const outer = host(temporaryDirectory("marbles-tasks-"));
    await outer.start();
    const builderRun = await run.invoke(builder);
    if (inner === undefined) {
      throw new Error("unreachable");
    }

    await new Tasks({ store: inner.taskStore }).create({ title: "Outside" });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    const store = inner.taskStore;
    await run.invoke(
      step("inner-writer").do(async () => {
        await new Tasks({ store }).create({ title: "Inside" });
      })
    );
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen).toEqual(["outside any run", "outside any run"]);
    expect(seen).not.toContain(builderRun);
  });

  it("hands an observer with tags only the tasks that gained one", async () => {
    const seen: { scope: string; ids: (string | undefined)[] }[] = [];
    const either: (string | undefined)[][] = [];
    const staged = observe(
      tasks,
      (event) => {
        expect(event.type).toBe("tasks.changed");
        expect(event.signal).toBeInstanceOf(AbortSignal);
        expect(event.propagate).toBeTypeOf("function");
        seen.push({
          ids: event.data.tasks.map((delta) => delta.id),
          scope: event.scope,
        });
      },
      { name: "staged", tags: ["review"] }
    );
    const eitherStage = observe(
      tasks,
      (event) => {
        either.push(event.data.tasks.map((delta) => delta.id));
      },
      { name: "either", tags: ["review", "ship"] }
    );
    const batchSizes: number[] = [];
    const unfiltered = observe(
      tasks,
      (event) => {
        batchSizes.push(event.data.tasks.length);
      },
      { name: "unfiltered" }
    );
    const state = machine.workspace();
    const engine = host(state, false, [staged, eitherStage, unfiltered]);
    await engine.start();

    const plain = await tasks.create({ id: "Plain", title: "Plain" });
    await tasks.update(plain.id, { tags: ["review"] });
    await tasks.update(plain.id, { title: "Plain again" });
    await tasks.update(plain.id, { tags: ["review", "ship"] });
    await tasks.create({ id: "Born", tags: ["review"], title: "Born" });
    await tasks.create([
      { id: "Tagged", tags: ["review"], title: "Tagged" },
      { title: "Untagged" },
    ]);
    await tasks.delete(plain.id);

    await vi.waitFor(() => expect(batchSizes).toEqual([1, 1, 1, 1, 1, 2, 1]));
    await vi.waitFor(() => expect(either).toHaveLength(4));
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    expect(seen, "review only").toEqual([
      { ids: ["Plain"], scope: engine.workspaceId },
      { ids: ["Born"], scope: engine.workspaceId },
      { ids: ["Tagged"], scope: engine.workspaceId },
    ]);
    expect(either, "review or ship").toEqual([
      ["Plain"],
      ["Plain"],
      ["Born"],
      ["Tagged"],
    ]);
    const probe = machine.records(state);
    try {
      expect(await probe.deliveries.failed(), "nothing failed").toEqual([]);
    } finally {
      await probe.close();
    }
  });

  it("observe takes a source, a handler, and how the observer is named and what it is handed", () => {
    expect(() =>
      // @ts-expect-error A plain Tasks is not something Marbles emits.
      observe(new Tasks(), () => undefined, { name: "plain" })
    ).toThrow(NOT_A_SOURCE);
    // @ts-expect-error Only a name and types.
    const extra = observe(tasks, () => undefined, { id: "x", name: "extra" });
    const typed = observe(
      tasks,
      (event) => {
        // @ts-expect-error The event has no unknown top-level field.
        expect(event.missing).toBeUndefined();
        // @ts-expect-error Domain fields live under event.data, not on the event.
        expect(event.tasks).toBeUndefined();
        // @ts-expect-error timestamp replaces at on MarblesEvent.
        expect(event.at).toBeUndefined();
        // @ts-expect-error scope replaces workspace on MarblesEvent.
        expect(event.workspace).toBeUndefined();
        // @ts-expect-error id lives on event, not event.data.
        expect(event.data.id).toBeUndefined();
        // @ts-expect-error at is stripped from event.data.
        expect(event.data.at).toBeUndefined();
        // @ts-expect-error type lives on event, not event.data.
        expect(event.data.type).toBeUndefined();
        expect(event.data.tasks).toBeDefined();
        expect(event.scope).toBeTypeOf("string");
      },
      { name: "typed" }
    );
    expect(typed).toMatchObject({
      kind: "observer",
      name: "typed",
      source: "tasks",
    });
    const handed: string[] = [];
    const byFunctionObs = observe(tasks, function byFunction(event) {
      handed.push(event.type);
    });
    expect(byFunctionObs).toMatchObject({ name: "byFunction" });
    const runs = observe(
      workflow,
      (event) => {
        handed.push(event.data.runId);
        if (event.type === "run.updated") {
          handed.push(...event.data.changed);
        }
      },
      { name: "runs", types: ["run.failed"] }
    );
    expect(runs).toMatchObject({
      kind: "observer",
      name: "runs",
      source: "runs",
    });
    const a = observe(
      artifact,
      (event) => {
        if (event.type === "artifact.renamed") {
          handed.push(event.data.name);
        }
      },
      { name: "a" }
    );
    const s = observe(
      sandbox,
      (event) => {
        handed.push(event.data.containerId);
      },
      { name: "s" }
    );
    const w = observe(
      workspace,
      (event) => {
        if (event.type === "workspace.entries.changed") {
          handed.push(...event.data.added);
        }
      },
      { name: "w" }
    );
    const g = observe(
      agent,
      (event) => {
        if (event.type === "session.messages.appended") {
          handed.push(...event.data.messageIds);
        }
      },
      { name: "g" }
    );
    expect(a.source).toBe("artifacts");
    expect(s.source).toBe("sandboxes");
    expect(w.source).toBe("workspaces");
    expect(g.source).toBe("sessions");
    // @ts-expect-error A type the source does not emit.
    const bad = observe(workflow, () => undefined, {
      name: "bad",
      types: ["nope"],
    });
    expect(() =>
      // @ts-expect-error tags is only for the tasks source.
      observe(workflow, () => undefined, { name: "tagged", tags: ["x"] })
    ).toThrow("`tags` is only for the `tasks` source");
    expect(() =>
      observe(tasks, () => undefined, { name: "none", tags: [] })
    ).toThrow("at least one tag");
    const unnamed = observe(tasks, () => undefined);
    expect(() => Catalog.collect([unnamed])).toThrow("name this observer");
    const dup = observe(tasks, () => undefined, { name: "typed" });
    expect(() => Catalog.collect([typed, dup])).toThrow(
      'named "typed" is already declared'
    );
    const collected = Catalog.collect([
      extra,
      typed,
      byFunctionObs,
      runs,
      a,
      s,
      w,
      g,
      bad,
    ]);
    expect(collected.observers.map((observer) => observer.name)).toEqual([
      "extra",
      "typed",
      "byFunction",
      "runs",
      "a",
      "s",
      "w",
      "g",
      "bad",
    ]);
    expect(collected.observers[3]?.types).toEqual(["run.failed"]);
  });
});
