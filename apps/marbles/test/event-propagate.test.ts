import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import type { TaskEvent } from "@foundry/tasks";
import { Tasks } from "@foundry/tasks";
import { MemoryTaskStore } from "@foundry/tasks/store/memory";
import { observe, tasks as tasksWord, workflow } from "@foundry.sh/marbles";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { Catalog } from "~/authoring/catalog";
import { createEngine } from "~/create";
import type { Engine } from "~/lib/engine";
import { Delivery, retryDelay } from "~/lib/events";
import type { WorkspaceLocation } from "~/lib/events/paths";
import { containsPath, nearestEnclosingWorkspace } from "~/lib/events/paths";
import type { WorkspaceRecords } from "~/lib/events/records";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import type { DeliveredEvent, DomainEvent } from "~/lib/events/source";
import { TASKS } from "~/lib/events/source";
import { WorkspaceRegistry } from "~/storage/workspaces";
import { ManualClock } from "./helpers/clock";
import type { TestMachine } from "./helpers/records";
import { testMachine } from "./helpers/records";

const DAY = 24 * 60 * 60 * 1000;

function taskIds(events: readonly DomainEvent<TaskEvent>[]): string[] {
  return events.flatMap((event) =>
    event.data.tasks.map((delta) =>
      delta.kind === "deleted" ? `-${delta.id}` : delta.id
    )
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

describe("path containment and nearest enclosing workspace", () => {
  it.each([
    ["/org", "/org/repo", true],
    ["/org/", "/org/repo/pkg/", true],
    ["/", "/org", true],
    ["/org", "/org", false],
    ["/org", "/org-2/repo", false],
    ["/Org", "/org/repo", false],
    ["C:\\Org", "c:/org/repo", true],
    ["C:\\", "C:\\repo", true],
    ["C:\\Org\\", "C:\\ORG\\Repo\\Pkg\\", true],
    ["\\\\?\\C:\\Org", "C:\\org\\repo", true],
    ["C:\\Org", "C:\\Org2\\repo", false],
    ["C:\\Org", "D:\\Org\\repo", false],
    ["C:\\Org", "C:\\Org", false],
    ["C:Org", "C:\\Org\\repo", false],
    ["\\\\Server\\Share", "\\\\server\\share\\pkg", true],
    ["//Server/Share", "\\\\server\\share\\pkg", true],
    ["//Server/Share", "//server/share/pkg", true],
    ["///org", "///org/repo", true],
    ["\\\\?\\UNC\\Server\\Share", "\\\\server\\share\\pkg", true],
    ["\\\\Server\\Share", "\\\\server\\other\\pkg", false],
    ["/org", "C:\\org\\repo", false],
    ["relative/outer", "relative/outer/inner", false],
  ] as const)("containsPath(%j, %j) -> %s", (outer, inner, expected) => {
    expect(containsPath(outer, inner)).toBe(expected);
  });

  it("picks the nearest enclosing workspace on POSIX and Windows and returns undefined at the outermost", () => {
    const posix: readonly WorkspaceLocation[] = [
      { id: "outer", root: "/org" },
      { id: "inner", root: "/org/repo/pkg" },
      { id: "sibling", root: "/org/repo-2" },
      { id: "middle", root: "/org/repo" },
    ];
    expect(nearestEnclosingWorkspace("/org/repo/pkg", posix, "inner")).toBe(
      "middle"
    );
    expect(nearestEnclosingWorkspace("/org/repo", posix, "middle")).toBe(
      "outer"
    );
    expect(nearestEnclosingWorkspace("/org", posix, "outer")).toBeUndefined();
    expect(nearestEnclosingWorkspace("/org/repo-2", posix, "sibling")).toBe(
      "outer"
    );

    const win: readonly WorkspaceLocation[] = [
      { id: "outer", root: "C:\\Org" },
      { id: "middle", root: "c:/org/Repo/" },
      { id: "inner", root: "\\\\?\\C:\\ORG\\repo\\pkg" },
      { id: "other-drive", root: "D:\\org" },
    ];
    expect(nearestEnclosingWorkspace("C:\\org\\repo\\pkg", win, "inner")).toBe(
      "middle"
    );
    expect(nearestEnclosingWorkspace("c:\\ORG\\repo", win, "middle")).toBe(
      "outer"
    );
    expect(nearestEnclosingWorkspace("C:\\Org", win, "outer")).toBeUndefined();
    expect(nearestEnclosingWorkspace("D:\\org\\sub", win, "sub")).toBe(
      "other-drive"
    );
  });
});

interface NestedFixture {
  readonly deliveriesFor: (id: string) => Promise<number>;
  readonly makeEngine: (args: {
    readonly id: string;
    readonly observers: readonly ReturnType<typeof observe>[];
    readonly root: string;
  }) => Engine;
  readonly roots: {
    readonly inner: string;
    readonly innerUnderQuiet: string;
    readonly middle: string;
    readonly outer: string;
    readonly quietMiddle: string;
  };
}

async function openNestedFixture(
  backend: "memory" | "sqlite"
): Promise<NestedFixture> {
  if (backend === "memory") {
    const store = new MemoryTaskStore();
    const recordsById = new Map<string, MemoryWorkspaceRecords>();
    const roots = {
      inner: "/org/repo/pkg",
      innerUnderQuiet: "/org/quiet/leaf",
      middle: "/org/repo",
      outer: "/org",
      quietMiddle: "/org/quiet",
    };
    const locations: readonly WorkspaceLocation[] = [
      { id: "outer", root: roots.outer },
      { id: "middle", root: roots.middle },
      { id: "inner", root: roots.inner },
      { id: "quietMiddle", root: roots.quietMiddle },
      { id: "innerUnderQuiet", root: roots.innerUnderQuiet },
    ];
    return {
      deliveriesFor: (id) =>
        Promise.resolve(recordsById.get(id)?.events().length ?? 0),
      makeEngine: ({ id, observers, root }) => {
        const records = new MemoryWorkspaceRecords({ scope: id, store });
        recordsById.set(id, records);
        const engine = createEngine({
          catalog: Catalog.collect([...observers]),
          parentScope: () => nearestEnclosingWorkspace(root, locations, id),
          print: () => undefined,
          providers: [],
          root,
          stores: { records },
          workspaceId: id,
        });
        engines.push(engine);
        return engine;
      },
      roots,
    };
  }

  const base = realpathSync(machine.workspace());
  const outerRoot = join(base, "org");
  const middleRoot = join(outerRoot, "repo");
  const innerRoot = join(middleRoot, "pkg");
  const quietMiddleRoot = join(outerRoot, "quiet");
  const innerUnderQuietRoot = join(quietMiddleRoot, "leaf");
  for (const dir of [innerRoot, innerUnderQuietRoot]) {
    mkdirSync(dir, { recursive: true });
  }
  const symlinkedInner = join(base, "pkg-link");
  symlinkSync(innerRoot, symlinkedInner);

  const registry = new WorkspaceRegistry({
    directory: machine.root,
  });
  const ids = {
    inner: `${basename(base)}-inner`,
    innerUnderQuiet: `${basename(base)}-leaf`,
    middle: `${basename(base)}-middle`,
    outer: `${basename(base)}-outer`,
    quietMiddle: `${basename(base)}-quiet`,
  };
  const register = (id: string, root: string) =>
    registry.touch(
      { dir: join(machine.root, id), id, root: realpathSync(root) },
      null
    );
  await Promise.all([
    register(ids.outer, outerRoot),
    register(ids.middle, middleRoot),
    register(ids.inner, innerRoot),
    register(ids.quietMiddle, quietMiddleRoot),
    register(ids.innerUnderQuiet, innerUnderQuietRoot),
  ]);

  return {
    deliveriesFor: async (id) =>
      (await machine.deliveries(join(machine.root, id))).length,
    makeEngine: ({ id, observers, root }) => {
      const resolvedId = ids[id as keyof typeof ids] ?? id;
      const engine = createEngine({
        catalog: Catalog.collect([...observers]),
        database: machine.database.database,
        print: () => undefined,
        providers: [],
        root,
        state: machine.root,
        workspaceId: resolvedId,
      });
      engines.push(engine);
      return engine;
    },
    roots: {
      inner: symlinkedInner,
      innerUnderQuiet: innerUnderQuietRoot,
      middle: middleRoot,
      outer: outerRoot,
      quietMiddle: quietMiddleRoot,
    },
  };
}

describe.each(["memory", "sqlite"] as const)(
  "event.propagate() through observe (%s)",
  (backend) => {
    it("propagates one orbit at a time immediately, delivers to every observer with original scope, deduplicates retries, stops without matching observers, and no-ops at outermost", async () => {
      const fixture = await openNestedFixture(backend);
      const middleEntered = Promise.withResolvers<void>();
      const releaseInner = Promise.withResolvers<void>();
      const leafDone = Promise.withResolvers<void>();
      const middleRelaySeen: DeliveredEvent<DomainEvent<TaskEvent>>[] = [];
      const middleAuditSeen: DeliveredEvent<DomainEvent<TaskEvent>>[] = [];
      const outerSeen: DeliveredEvent<DomainEvent<TaskEvent>>[] = [];
      let flakyAttempts = 0;

      const outerEngine = fixture.makeEngine({
        id: "outer",
        observers: [
          observe(
            tasksWord,
            async (event) => {
              outerSeen.push(event);
              await event.propagate();
            },
            { name: "outer-obs" }
          ),
        ],
        root: fixture.roots.outer,
      });
      const middleEngine = fixture.makeEngine({
        id: "middle",
        observers: [
          observe(
            tasksWord,
            async (event) => {
              middleRelaySeen.push(event);
              const title = taskIds([event])[0] ?? "";
              if (title === "Chain") {
                middleEntered.resolve();
                await event.propagate();
              }
            },
            { name: "middle-relay" }
          ),
          observe(
            tasksWord,
            async (event) => {
              middleAuditSeen.push(event);
              if (taskIds([event])[0] === "Chain") {
                await event.propagate();
              }
            },
            { name: "middle-audit" }
          ),
        ],
        root: fixture.roots.middle,
      });
      const innerEngine = fixture.makeEngine({
        id: "inner",
        observers: [
          observe(
            tasksWord,
            async (event) => {
              const title = taskIds([event])[0] ?? "";
              if (title === "Chain") {
                await event.propagate();
                await middleEntered.promise;
                await releaseInner.promise;
                return;
              }
              if (title === "StopAtMiddle") {
                await event.propagate();
                return;
              }
              if (title === "Flaky") {
                flakyAttempts += 1;
                await event.propagate();
                if (flakyAttempts === 1) {
                  throw new Error("retry me");
                }
              }
            },
            { name: "inner-obs", retries: 1 }
          ),
        ],
        root: fixture.roots.inner,
      });
      const quietMiddleEngine = fixture.makeEngine({
        id: "quietMiddle",
        observers: [observe(workflow, () => undefined, { name: "only-runs" })],
        root: fixture.roots.quietMiddle,
      });
      const leafEngine = fixture.makeEngine({
        id: "innerUnderQuiet",
        observers: [
          observe(
            tasksWord,
            async (event) => {
              await event.propagate();
              leafDone.resolve();
            },
            { name: "leaf-obs" }
          ),
        ],
        root: fixture.roots.innerUnderQuiet,
      });

      await Promise.all([
        outerEngine.start(),
        middleEngine.start(),
        innerEngine.start(),
        quietMiddleEngine.start(),
        leafEngine.start(),
      ]);

      const innerTasks = new Tasks({ store: innerEngine.taskStore });
      await innerTasks.create({ id: "Chain", title: "Chain" });

      await vi.waitFor(() =>
        expect(taskIds(outerSeen), "outer receives Chain").toEqual(["Chain"])
      );
      expect(
        taskIds(middleRelaySeen),
        "middle received before inner returned"
      ).toEqual(["Chain"]);
      await vi.waitFor(() =>
        expect(
          taskIds(middleAuditSeen),
          "every observer in receiving workspace gets the event"
        ).toEqual(["Chain"])
      );
      expect(middleRelaySeen[0]?.scope, "middle sees originating scope").toBe(
        innerEngine.workspaceId
      );
      expect(outerSeen[0]?.scope, "outer sees originating scope").toBe(
        innerEngine.workspaceId
      );

      releaseInner.resolve();

      await innerTasks.create({ id: "StopAtMiddle", title: "StopAtMiddle" });
      await vi.waitFor(() =>
        expect(
          taskIds(middleRelaySeen),
          "middle relay receives StopAtMiddle"
        ).toEqual(["Chain", "StopAtMiddle"])
      );
      await vi.waitFor(() =>
        expect(
          taskIds(middleAuditSeen),
          "middle audit receives StopAtMiddle"
        ).toEqual(["Chain", "StopAtMiddle"])
      );

      await innerTasks.create({ id: "Flaky", title: "Flaky" });
      await vi.waitFor(
        () => expect(flakyAttempts, "flaky observer retried once").toBe(2),
        {
          timeout: retryDelay(1) + 4000,
        }
      );
      await vi.waitFor(() =>
        expect(
          taskIds(middleRelaySeen),
          "middle relay receives Flaky once across retries"
        ).toEqual(["Chain", "StopAtMiddle", "Flaky"])
      );

      const leafTasks = new Tasks({ store: leafEngine.taskStore });
      await leafTasks.create({
        id: "BlockedByQuietMiddle",
        title: "BlockedByQuietMiddle",
      });
      await leafDone.promise;
      if (backend === "sqlite") {
        await vi.waitFor(async () => {
          expect(
            await fixture.deliveriesFor(leafEngine.workspaceId),
            "leaf delivery deleted after quiet middle accepts"
          ).toBe(0);
        });
      }

      expect(
        taskIds(outerSeen),
        "outer never got StopAtMiddle, Flaky, BlockedByQuietMiddle, or a duplicate Chain"
      ).toEqual(["Chain"]);

      if (backend === "sqlite") {
        await vi.waitFor(async () => {
          expect(
            await fixture.deliveriesFor(innerEngine.workspaceId),
            "inner deliveries drained"
          ).toBe(0);
          expect(
            await fixture.deliveriesFor(middleEngine.workspaceId),
            "middle deliveries drained"
          ).toBe(0);
          expect(
            await fixture.deliveriesFor(outerEngine.workspaceId),
            "outer deliveries drained"
          ).toBe(0);
        });
      }
    });
  }
);

describe.each(["memory", "sqlite"] as const)(
  "offline receiver delivery and 7-day expiry (%s)",
  (backend) => {
    it("holds undelivered receiver until next start and drops it after 7 days", async () => {
      const clock = new ManualClock();
      let innerRecords: WorkspaceRecords;
      let outerRecords: WorkspaceRecords;
      let innerScope: string;
      let outerScope: string;
      let cleanup: () => Promise<void>;

      if (backend === "memory") {
        const store = new MemoryTaskStore();
        innerScope = "offline-inner";
        outerScope = "offline-outer";
        innerRecords = new MemoryWorkspaceRecords({ scope: innerScope, store });
        outerRecords = new MemoryWorkspaceRecords({ scope: outerScope, store });
        cleanup = async () => {
          await innerRecords.close();
          await outerRecords.close();
        };
      } else {
        const innerState = machine.workspace();
        const outerState = machine.workspace();
        innerScope = basename(innerState);
        outerScope = basename(outerState);
        innerRecords = machine.records(innerState);
        outerRecords = machine.records(outerState);
        cleanup = async () => {
          await innerRecords.close();
          await outerRecords.close();
        };
      }

      const outerDeliveries: Delivery[] = [];
      let unwatchInner: (() => void) | undefined;
      let innerDelivery: Delivery | undefined;
      onTestFinished(async () => {
        unwatchInner?.();
        await Promise.all(outerDeliveries.map((d) => d.stop()));
        await innerDelivery?.stop();
        await cleanup();
      });

      innerDelivery = new Delivery({
        clock,
        leaseTtlMs: 20 * DAY,
        parentScope: () => outerScope,
        print: () => undefined,
        records: innerRecords,
        retention: 7 * DAY,
      });
      innerDelivery.observe(
        TASKS,
        async (event) => {
          await event.propagate();
        },
        { name: "forward" }
      );
      unwatchInner = innerRecords.watch(() => innerDelivery?.wake());
      await innerDelivery.start();
      await innerDelivery.idle();

      const tasks = new Tasks({ store: innerRecords.taskStore });
      await tasks.create({ id: "BeforeFirstStart", title: "BeforeFirstStart" });
      innerDelivery.wake();
      await innerDelivery.idle();

      clock.advance(6 * DAY);
      await innerDelivery.idle();

      const outerSeen: DeliveredEvent<DomainEvent<TaskEvent>>[] = [];
      const startOuter = async () => {
        const d = new Delivery({
          clock,
          leaseTtlMs: 20 * DAY,
          print: () => undefined,
          records: outerRecords,
          retention: 7 * DAY,
        });
        outerDeliveries.push(d);
        d.observe(
          TASKS,
          (event) => {
            outerSeen.push(event);
          },
          { name: "outer-obs" }
        );
        await d.start();
        await d.idle();
        return d;
      };

      const outerFirst = await startOuter();
      expect(
        taskIds(outerSeen),
        "delivered when never-started workspace starts within 7 days"
      ).toEqual(["BeforeFirstStart"]);
      expect(
        outerSeen[0]?.scope,
        "offline delivery preserves originating scope"
      ).toBe(innerScope);
      await outerFirst.stop();

      await tasks.create({ id: "WhileStopped", title: "WhileStopped" });
      innerDelivery.wake();
      await innerDelivery.idle();

      const outerSecond = await startOuter();
      expect(
        taskIds(outerSeen),
        "delivered when previously started workspace restarts"
      ).toEqual(["BeforeFirstStart", "WhileStopped"]);
      await outerSecond.stop();

      await tasks.create({
        id: "StaleAfterSevenDays",
        title: "StaleAfterSevenDays",
      });
      innerDelivery.wake();
      await innerDelivery.idle();

      clock.advance(7 * DAY + 10 * 60 * 1000);
      await innerDelivery.idle();

      const outerAfterExpiry = await startOuter();
      expect(
        taskIds(outerSeen),
        "undelivered receiver dropped after 7 days"
      ).toEqual(["BeforeFirstStart", "WhileStopped"]);
      await outerAfterExpiry.stop();
    });

    it("retains recent observer failures when an offline propagated receiver expires past 7 days", async () => {
      const clock = new ManualClock();
      let innerRecords: WorkspaceRecords;
      let outerRecords: WorkspaceRecords;
      let outerScope: string;

      if (backend === "memory") {
        const store = new MemoryTaskStore();
        outerScope = "recent-fail-outer";
        innerRecords = new MemoryWorkspaceRecords({
          scope: "recent-fail-inner",
          store,
        });
        outerRecords = new MemoryWorkspaceRecords({ scope: outerScope, store });
      } else {
        const innerState = machine.workspace();
        const outerState = machine.workspace();
        outerScope = basename(outerState);
        innerRecords = machine.records(innerState);
        outerRecords = machine.records(outerState);
      }

      const innerDelivery = new Delivery({
        clock,
        leaseTtlMs: 20 * DAY,
        parentScope: () => outerScope,
        print: () => undefined,
        records: innerRecords,
        retention: 7 * DAY,
      });
      const unwatchInner = innerRecords.watch(() => innerDelivery.wake());
      onTestFinished(async () => {
        unwatchInner();
        await innerDelivery.stop();
        await innerRecords.close();
        await outerRecords.close();
      });

      const failRelease = Promise.withResolvers<void>();
      innerDelivery.observe(
        TASKS,
        async (event) => {
          await event.propagate();
        },
        { name: "forward" }
      );
      innerDelivery.observe(
        TASKS,
        async () => {
          await failRelease.promise;
          throw new Error("recent boom");
        },
        { name: "flaky", retries: 0, timeout: 10 * DAY }
      );

      await innerDelivery.start();
      await innerDelivery.idle();

      await new Tasks({ store: innerRecords.taskStore }).create({
        id: "RecentFailure",
        title: "RecentFailure",
      });
      innerDelivery.wake();

      clock.advance(6 * DAY);
      failRelease.resolve();
      await innerDelivery.idle();

      clock.advance(DAY + 15 * 60 * 1000);
      await innerDelivery.idle();

      const failed = await innerRecords.deliveries.failed();
      expect(
        failed.map((f) => f.observer),
        "recent failure retained after offline receiver expired"
      ).toEqual(["flaky"]);
    });

    it("does not expire a propagated receiver while its observer is actively running past 7 days", async () => {
      const clock = new ManualClock();
      let innerRecords: WorkspaceRecords;
      let outerRecords: WorkspaceRecords;
      let outerScope: string;

      if (backend === "memory") {
        const store = new MemoryTaskStore();
        outerScope = "active-outer";
        innerRecords = new MemoryWorkspaceRecords({
          scope: "active-inner",
          store,
        });
        outerRecords = new MemoryWorkspaceRecords({ scope: outerScope, store });
      } else {
        const innerState = machine.workspace();
        const outerState = machine.workspace();
        outerScope = basename(outerState);
        innerRecords = machine.records(innerState);
        outerRecords = machine.records(outerState);
      }

      const innerDelivery = new Delivery({
        clock,
        leaseTtlMs: 20 * DAY,
        parentScope: () => outerScope,
        print: () => undefined,
        records: innerRecords,
        retention: 7 * DAY,
      });
      const outerDelivery = new Delivery({
        clock,
        leaseTtlMs: 20 * DAY,
        print: () => undefined,
        records: outerRecords,
        retention: 7 * DAY,
      });
      const unwatchInner = innerRecords.watch(() => innerDelivery.wake());
      const unwatchOuter = outerRecords.watch(() => outerDelivery.wake());
      onTestFinished(async () => {
        unwatchOuter();
        unwatchInner();
        await outerDelivery.stop();
        await innerDelivery.stop();
        await innerRecords.close();
        await outerRecords.close();
      });

      const enteredOuter = Promise.withResolvers<void>();
      const releaseOuter = Promise.withResolvers<void>();
      let outerCompleted = 0;

      innerDelivery.observe(
        TASKS,
        async (event) => {
          await event.propagate();
        },
        { name: "forward" }
      );
      outerDelivery.observe(
        TASKS,
        async () => {
          enteredOuter.resolve();
          await releaseOuter.promise;
          outerCompleted += 1;
        },
        { name: "long-runner", timeout: 10 * DAY }
      );

      await Promise.all([innerDelivery.start(), outerDelivery.start()]);
      await Promise.all([innerDelivery.idle(), outerDelivery.idle()]);

      await new Tasks({ store: innerRecords.taskStore }).create({
        id: "LongRunning",
        title: "LongRunning",
      });
      innerDelivery.wake();
      await enteredOuter.promise;

      clock.advance(7 * DAY + 15 * 60 * 1000);
      await innerDelivery.idle();

      releaseOuter.resolve();
      await outerDelivery.idle();
      expect(outerCompleted, "active outer observer finished cleanly").toBe(1);
      expect(
        await outerRecords.deliveries.failed(),
        "no failures recorded for active observer"
      ).toEqual([]);
    });

    it("ignores late propagate() calls after handler timeout and never reopens terminal failed records", async () => {
      const clock = new ManualClock();
      let innerRecords: WorkspaceRecords;
      let outerRecords: WorkspaceRecords;
      let outerScope: string;

      if (backend === "memory") {
        const store = new MemoryTaskStore();
        outerScope = "timeout-outer";
        innerRecords = new MemoryWorkspaceRecords({
          scope: "timeout-inner",
          store,
        });
        outerRecords = new MemoryWorkspaceRecords({ scope: outerScope, store });
      } else {
        const innerState = machine.workspace();
        const outerState = machine.workspace();
        outerScope = basename(outerState);
        innerRecords = machine.records(innerState);
        outerRecords = machine.records(outerState);
      }

      const innerDelivery = new Delivery({
        clock,
        leaseTtlMs: 20 * DAY,
        parentScope: () => outerScope,
        print: () => undefined,
        records: innerRecords,
        retention: 7 * DAY,
      });
      const outerDelivery = new Delivery({
        clock,
        leaseTtlMs: 20 * DAY,
        print: () => undefined,
        records: outerRecords,
        retention: 7 * DAY,
      });
      const unwatchInner = innerRecords.watch(() => innerDelivery.wake());
      const unwatchOuter = outerRecords.watch(() => outerDelivery.wake());
      onTestFinished(async () => {
        unwatchOuter();
        unwatchInner();
        await outerDelivery.stop();
        await innerDelivery.stop();
        await innerRecords.close();
        await outerRecords.close();
      });

      const entered = Promise.withResolvers<void>();
      const callLatePropagate = Promise.withResolvers<void>();
      const latePropagateDone = Promise.withResolvers<void>();
      const outerSeen: DeliveredEvent<DomainEvent<TaskEvent>>[] = [];

      innerDelivery.observe(
        TASKS,
        async (event) => {
          entered.resolve();
          await callLatePropagate.promise;
          await event.propagate();
          latePropagateDone.resolve();
        },
        { name: "slow", retries: 0, timeout: 1000 }
      );
      outerDelivery.observe(
        TASKS,
        (event) => {
          outerSeen.push(event);
        },
        { name: "outer-obs" }
      );

      await Promise.all([innerDelivery.start(), outerDelivery.start()]);
      await Promise.all([innerDelivery.idle(), outerDelivery.idle()]);

      await new Tasks({ store: innerRecords.taskStore }).create({
        id: "TimedOut",
        title: "TimedOut",
      });
      innerDelivery.wake();
      await entered.promise;

      clock.advance(1000);
      await innerDelivery.idle();

      const failedBefore = await innerRecords.deliveries.failed();
      expect(
        failedBefore,
        "record settled as failed after timeout"
      ).toHaveLength(1);

      callLatePropagate.resolve();
      await latePropagateDone.promise;
      await outerDelivery.idle();

      const [failedEntry] = failedBefore;
      if (failedEntry !== undefined) {
        await innerRecords.deliveries.addReceiver(
          { id: failedEntry.eventId, scope: failedEntry.scope },
          outerScope,
          clock.now()
        );
      }
      await outerDelivery.idle();

      expect(
        outerSeen,
        "outer never received event from timed-out handler or terminal failed record"
      ).toEqual([]);
      expect(
        await innerRecords.deliveries.failed(),
        "terminal failed record remained failed"
      ).toHaveLength(1);
    });

    it("bounds hung parentScope() by handler timeout, unblocks later events, and never delivers late resolution", async () => {
      const clock = new ManualClock();
      let innerRecords: WorkspaceRecords;
      let outerRecords: WorkspaceRecords;
      let outerScope: string;

      if (backend === "memory") {
        const store = new MemoryTaskStore();
        outerScope = "hung-parent-outer";
        innerRecords = new MemoryWorkspaceRecords({
          scope: "hung-parent-inner",
          store,
        });
        outerRecords = new MemoryWorkspaceRecords({ scope: outerScope, store });
      } else {
        const innerState = machine.workspace();
        const outerState = machine.workspace();
        outerScope = basename(outerState);
        innerRecords = machine.records(innerState);
        outerRecords = machine.records(outerState);
      }

      const hungParent = Promise.withResolvers<string | undefined>();
      let calls = 0;
      const innerDelivery = new Delivery({
        clock,
        parentScope: () => {
          calls += 1;
          return calls === 1 ? hungParent.promise : outerScope;
        },
        print: () => undefined,
        records: innerRecords,
      });
      const outerDelivery = new Delivery({
        clock,
        print: () => undefined,
        records: outerRecords,
      });
      const unwatchInner = innerRecords.watch(() => innerDelivery.wake());
      const unwatchOuter = outerRecords.watch(() => outerDelivery.wake());
      onTestFinished(async () => {
        unwatchOuter();
        unwatchInner();
        await outerDelivery.stop();
        await innerDelivery.stop();
        await innerRecords.close();
        await outerRecords.close();
      });

      const seenInner: string[] = [];
      const seenOuter: DeliveredEvent<DomainEvent<TaskEvent>>[] = [];
      const firstEntered = Promise.withResolvers<void>();
      innerDelivery.observe(
        TASKS,
        async (event) => {
          const title = taskIds([event]).join(",");
          seenInner.push(title);
          if (title === "HungFirst") {
            firstEntered.resolve();
            await event.propagate();
            return;
          }
          await event.propagate();
        },
        { name: "forwarder", retries: 0, timeout: 100 }
      );
      outerDelivery.observe(
        TASKS,
        (event) => {
          seenOuter.push(event);
        },
        { name: "outer-obs" }
      );

      await Promise.all([innerDelivery.start(), outerDelivery.start()]);
      await Promise.all([innerDelivery.idle(), outerDelivery.idle()]);

      const tasks = new Tasks({ store: innerRecords.taskStore });
      await tasks.create({ id: "HungFirst", title: "HungFirst" });
      await tasks.create({ id: "SecondUnblocked", title: "SecondUnblocked" });
      innerDelivery.wake();
      await firstEntered.promise;

      clock.advance(100);
      await innerDelivery.idle();
      await outerDelivery.idle();

      expect(
        seenInner,
        "observer timed out on HungFirst and proceeded to SecondUnblocked"
      ).toEqual(["HungFirst", "SecondUnblocked"]);
      expect(
        taskIds(seenOuter),
        "only SecondUnblocked propagated to outer"
      ).toEqual(["SecondUnblocked"]);

      hungParent.resolve(outerScope);
      await Promise.resolve();
      await outerDelivery.idle();
      expect(
        taskIds(seenOuter),
        "late parentScope resolution never adds receiver"
      ).toEqual(["SecondUnblocked"]);
    });

    it("does not emit unhandledRejection when unawaited event.propagate() rejects before handler settles", async () => {
      const clock = new ManualClock();
      let records: WorkspaceRecords;
      if (backend === "memory") {
        records = new MemoryWorkspaceRecords({ scope: "unawaited-reject" });
      } else {
        records = machine.records(machine.workspace());
      }

      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);

      const lines: string[] = [];
      const delivery = new Delivery({
        clock,
        parentScope: () => Promise.reject(new Error("parent lookup boom")),
        print: (line) => lines.push(line),
        records,
      });
      const unwatch = records.watch(() => delivery.wake());
      onTestFinished(async () => {
        process.off("unhandledRejection", onUnhandled);
        unwatch();
        await delivery.stop();
        await records.close();
      });

      let completed = 0;
      delivery.observe(
        TASKS,
        async (event) => {
          event.propagate();
          await new Promise((resolve) => setTimeout(resolve, 25));
          completed += 1;
        },
        { name: "fire-and-forget" }
      );

      await delivery.start();
      await delivery.idle();
      await new Tasks({ store: records.taskStore }).create({
        id: "FireAndForget",
        title: "FireAndForget",
      });
      delivery.wake();
      await delivery.idle();
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(completed, "handler completed cleanly").toBe(1);
      expect(unhandled, "no unhandledRejection emitted").toEqual([]);
      expect(
        lines.some((line) => line.includes("parent lookup boom")),
        "propagation error was logged"
      ).toBe(true);
    });

    it("settles propagated events immediately for a running zero-observer parent and never leaks history to later observers", async () => {
      const clock = new ManualClock();
      let innerRecords: WorkspaceRecords;
      let outerRecords: WorkspaceRecords;
      let outerScope: string;
      let countInnerRecords: () => Promise<number>;

      if (backend === "memory") {
        const store = new MemoryTaskStore();
        outerScope = "zero-obs-outer";
        const memInner = new MemoryWorkspaceRecords({
          scope: "zero-obs-inner",
          store,
        });
        innerRecords = memInner;
        outerRecords = new MemoryWorkspaceRecords({ scope: outerScope, store });
        countInnerRecords = () => Promise.resolve(memInner.events().length);
      } else {
        const innerState = machine.workspace();
        const outerState = machine.workspace();
        outerScope = basename(outerState);
        innerRecords = machine.records(innerState);
        outerRecords = machine.records(outerState);
        countInnerRecords = async () =>
          (await machine.deliveries(innerState)).length;
      }

      const innerDelivery = new Delivery({
        clock,
        parentScope: () => outerScope,
        print: () => undefined,
        records: innerRecords,
      });
      const outerZero = new Delivery({
        clock,
        print: () => undefined,
        records: outerRecords,
      });
      let outerLater: Delivery | undefined;
      const unwatchInner = innerRecords.watch(() => innerDelivery.wake());
      onTestFinished(async () => {
        unwatchInner();
        await outerLater?.stop();
        await outerZero.stop();
        await innerDelivery.stop();
        await innerRecords.close();
        await outerRecords.close();
      });

      innerDelivery.observe(
        TASKS,
        async (event) => {
          await event.propagate();
        },
        { name: "forward" }
      );

      await Promise.all([innerDelivery.start(), outerZero.start()]);
      await Promise.all([innerDelivery.idle(), outerZero.idle()]);

      await new Tasks({ store: innerRecords.taskStore }).create({
        id: "BeforeOuterObserverAdded",
        title: "BeforeOuterObserverAdded",
      });
      innerDelivery.wake();
      await innerDelivery.idle();

      expect(
        await countInnerRecords(),
        "propagated record deleted immediately when zero-observer parent is synced"
      ).toBe(0);

      await outerZero.stop();

      const outerSeen: DeliveredEvent<DomainEvent<TaskEvent>>[] = [];
      outerLater = new Delivery({
        clock,
        print: () => undefined,
        records: outerRecords,
      });
      outerLater.observe(
        TASKS,
        (event) => {
          outerSeen.push(event);
        },
        { name: "later-observer" }
      );
      await outerLater.start();
      await outerLater.idle();

      expect(
        outerSeen,
        "later observer on previously zero-observer parent sees no historical events"
      ).toEqual([]);
    });
  }
);
