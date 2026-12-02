import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { TaskEvent } from "@foundry/tasks";
import { Tasks } from "@foundry/tasks";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Catalog } from "~/authoring/catalog";
import { observe } from "~/authoring/observe";
import { tasks as authoringTasks } from "~/authoring/tasks";
import { ChangeRecorder } from "~/database/changes";
import type { MarblesDatabase } from "~/database/open";
import { initializeDatabase } from "~/database/open";
import { DatabaseOrbits } from "~/database/orbits";
import { marblesChangeLogs, marblesChanges } from "~/database/tables";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import { WorkspaceRegistry } from "~/database/workspaces";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import { stateDatabase } from "~/layout";
import type { Engine } from "~/lib/engine";
import { Delivery } from "~/lib/events";
import type {
  ObserveContext,
  Orbits,
  PropagateResult,
} from "~/lib/events/orbit";
import { MemoryOrbits, workspaceOf } from "~/lib/events/orbit";
import type { WorkspaceRecords } from "~/lib/events/records";
import { causingRun, MemoryWorkspaceRecords } from "~/lib/events/records";
import { TASKS } from "~/lib/events/source";
import { insideState, workspaceState } from "~/state/workspace";
import { HostedWorkspaces } from "~/workspace/hosted";
import { ManualClock } from "./helpers/clock";
import { testEngine } from "./helpers/engine";

interface OrbitHarness {
  close(): Promise<void>;
  createWorkspace(root: string): Promise<{
    readonly engine: Engine;
    readonly id: string;
    readonly records: WorkspaceRecords;
    readonly root: string;
    readonly tasks: Tasks;
  }>;
  readonly orbits: Orbits;
}

interface ReceivedFact {
  readonly context: Omit<ObserveContext, "propagate">;
  readonly title: string;
}

function firstTitle(event: TaskEvent): string {
  return event.tasks[0]?.after?.title ?? "";
}

function snapshotContext(
  context: ObserveContext
): Omit<ObserveContext, "propagate"> {
  return {
    position: context.position,
    propagated: context.propagated,
    runId: context.runId,
    source: context.source,
    workspace: { ...context.workspace },
  };
}

const cleanupDirs: string[] = [];

function scratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return realpathSync(dir);
}

function makeDir(parent: string, ...segments: string[]): string {
  const target = join(parent, ...segments);
  mkdirSync(target, { recursive: true });
  return realpathSync(target);
}

async function createDatabaseHarness(): Promise<OrbitHarness> {
  const stateRoot = scratchDir("marbles-orbits-state-");
  const opened: MarblesDatabase = await initializeDatabase(
    stateDatabase(stateRoot)
  );
  const registry = new WorkspaceRegistry({
    acceptWorkspace: (id) => insideState(stateRoot, id),
    database: opened.database,
  });
  const orbits = new DatabaseOrbits({
    acceptWorkspace: (id) => insideState(stateRoot, id),
    database: opened.database,
  });
  const createdEngines: Engine[] = [];

  return {
    async close() {
      await Promise.all(
        createdEngines.splice(0).map((engine) => engine.dispose())
      );
      opened.close();
    },
    async createWorkspace(root) {
      const ws = workspaceState(stateRoot, root);
      await registry.touch(ws, null, { hosted: true });
      const records = new DatabaseWorkspaceRecords({
        changes: new ChangeRecorder(ws.id, {
          causingRun: () => causingRun() ?? undefined,
        }),
        database: opened.database,
        liveness: NODE_OWNER_LIVENESS,
        scope: ws.id,
      });
      const engine = testEngine({
        orbits,
        print: () => undefined,
        records,
        root: ws.root,
        workspaceId: ws.id,
      });
      createdEngines.push(engine);
      return {
        engine,
        id: ws.id,
        records,
        root: ws.root,
        tasks: new Tasks({ store: engine.taskStore }),
      };
    },
    orbits,
  };
}

function createMemoryHarness(): Promise<OrbitHarness> {
  const orbits = new MemoryOrbits();
  const createdEngines: Engine[] = [];
  let counter = 0;

  return Promise.resolve({
    async close() {
      await Promise.all(
        createdEngines.splice(0).map((engine) => engine.dispose())
      );
    },
    createWorkspace(root) {
      counter += 1;
      const id = `mem-ws-${String(counter)}`;
      const records = new MemoryWorkspaceRecords({ workspaceId: id });
      orbits.register({ id, root }, records);
      const engine = testEngine({
        orbits,
        print: () => undefined,
        records,
        root,
        workspaceId: id,
      });
      createdEngines.push(engine);
      return Promise.resolve({
        engine,
        id,
        records,
        root,
        tasks: new Tasks({ store: engine.taskStore }),
      });
    },
    orbits,
  });
}

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("local observer context", () => {
  it("delivers envelope metadata on local facts in memory without a database, and propagate is a safe no-op", async () => {
    const root = scratchDir("marbles-standalone-");
    const received: ReceivedFact[] = [];
    const results: PropagateResult[] = [];
    const engine = testEngine({
      print: () => undefined,
      root,
      workspaceId: "standalone-id",
    });

    try {
      engine.observe(
        TASKS,
        async (fact, context) => {
          received.push({
            context: snapshotContext(context),
            title: firstTitle(fact),
          });
          results.push(await context.propagate());
        },
        { name: "local-meta" }
      );
      await engine.start();

      const tasks = new Tasks({ store: engine.taskStore });
      await tasks.create({ title: "Solo task" });

      await vi.waitFor(() => expect(received).toHaveLength(1));
      expect(received[0], "local metadata").toEqual({
        context: {
          position: 1,
          propagated: false,
          runId: null,
          source: "tasks",
          workspace: {
            id: "standalone-id",
            name: basename(root),
            root,
          },
        },
        title: "Solo task",
      });
      expect(results[0], "no outer orbit in standalone engine").toEqual({
        propagated: false,
        reason: "no-outer-orbit",
      });
    } finally {
      await engine.dispose();
    }
  });
});

describe.each([
  { create: createDatabaseHarness, label: "sqlite" },
  { create: createMemoryHarness, label: "memory" },
])("observer orbits ($label)", ({ create }) => {
  it("propagates a fact to the outer orbit, delivers only to opted-in observers, and preserves local isolation", async () => {
    const harness = await create();
    try {
      const base = scratchDir("marbles-orbit-tree-");
      const outerRoot = makeDir(base, "code");
      const innerRoot = makeDir(outerRoot, "repo");
      const siblingRoot = makeDir(base, "code-sibling", "other");

      const outer = await harness.createWorkspace(outerRoot);
      const inner = await harness.createWorkspace(innerRoot);
      const sibling = await harness.createWorkspace(siblingRoot);

      const innerResults: PropagateResult[] = [];
      const siblingResults: PropagateResult[] = [];
      const outerDefault: ReceivedFact[] = [];
      const outerInnerOnly: ReceivedFact[] = [];
      const outerAll: ReceivedFact[] = [];

      inner.engine.observe(
        TASKS,
        async (_fact, context) => {
          innerResults.push(await context.propagate());
        },
        { name: "forward" }
      );
      sibling.engine.observe(
        TASKS,
        async (_fact, context) => {
          siblingResults.push(await context.propagate());
        },
        { name: "forward-sibling" }
      );
      outer.engine.observe(
        TASKS,
        (fact, context) => {
          outerDefault.push({
            context: snapshotContext(context),
            title: firstTitle(fact),
          });
        },
        { name: "default-local" }
      );
      outer.engine.observe(
        TASKS,
        (fact, context) => {
          outerInnerOnly.push({
            context: snapshotContext(context),
            title: firstTitle(fact),
          });
        },
        { from: "inner", name: "inner-only" }
      );
      outer.engine.observe(
        TASKS,
        (fact, context) => {
          outerAll.push({
            context: snapshotContext(context),
            title: firstTitle(fact),
          });
        },
        { from: "all", name: "both" }
      );

      await Promise.all([
        outer.engine.start(),
        inner.engine.start(),
        sibling.engine.start(),
      ]);

      await inner.tasks.create({ title: "Inner task" });
      await vi.waitFor(() => expect(outerInnerOnly).toHaveLength(1));

      expect(innerResults[0], "propagate result").toEqual({
        deduplicated: false,
        position: 1,
        propagated: true,
        target: workspaceOf(outer.id, outer.root),
      });
      expect(
        outerInnerOnly[0],
        "inner-only observer sees propagated fact"
      ).toEqual({
        context: {
          position: 1,
          propagated: true,
          runId: null,
          source: "tasks",
          workspace: {
            id: inner.id,
            name: "repo",
            root: inner.root,
          },
        },
        title: "Inner task",
      });
      expect(
        outerDefault,
        "default observer never sees propagated fact"
      ).toEqual([]);

      await outer.tasks.create({ title: "Outer local task" });
      await vi.waitFor(() => expect(outerDefault).toHaveLength(1));
      await vi.waitFor(() => expect(outerAll).toHaveLength(2));

      expect(outerDefault[0], "default observer sees local task").toEqual({
        context: {
          position: 2,
          propagated: false,
          runId: null,
          source: "tasks",
          workspace: {
            id: outer.id,
            name: "code",
            root: outer.root,
          },
        },
        title: "Outer local task",
      });
      expect(
        outerInnerOnly,
        "inner-only observer skips local task"
      ).toHaveLength(1);
      expect(
        outerAll.map((entry) => [
          entry.title,
          entry.context.propagated,
          entry.context.workspace.id,
        ]),
        "all-origins observer sees both in log order"
      ).toEqual([
        ["Inner task", true, inner.id],
        ["Outer local task", false, outer.id],
      ]);

      await sibling.tasks.create({ title: "Sibling task" });
      await vi.waitFor(() => expect(siblingResults).toHaveLength(1));
      expect(
        siblingResults[0],
        "prefix-only sibling has no outer orbit"
      ).toEqual({
        propagated: false,
        reason: "no-outer-orbit",
      });
    } finally {
      await harness.close();
    }
  });

  it("propagates one orbit at a time across three nested workspaces, preserving origin", async () => {
    const harness = await create();
    try {
      const base = scratchDir("marbles-three-orbits-");
      const outerRoot = makeDir(base, "org");
      const middleRoot = makeDir(outerRoot, "team");
      const innerRoot = makeDir(middleRoot, "service");

      const outer = await harness.createWorkspace(outerRoot);
      const middle = await harness.createWorkspace(middleRoot);
      const inner = await harness.createWorkspace(innerRoot);

      const innerPropagations: PropagateResult[] = [];
      const middleReceived: ReceivedFact[] = [];
      const middlePropagations: PropagateResult[] = [];
      const outerReceived: ReceivedFact[] = [];
      const outerPropagations: PropagateResult[] = [];

      const relay: { forward: boolean } = { forward: false };

      inner.engine.observe(
        TASKS,
        async (_fact, context) => {
          innerPropagations.push(await context.propagate());
        },
        { name: "inner-up" }
      );
      middle.engine.observe(
        TASKS,
        async (fact, context) => {
          middleReceived.push({
            context: snapshotContext(context),
            title: firstTitle(fact),
          });
          if (relay.forward) {
            middlePropagations.push(await context.propagate());
          }
        },
        { from: "inner", name: "middle-relay" }
      );
      outer.engine.observe(
        TASKS,
        async (fact, context) => {
          outerReceived.push({
            context: snapshotContext(context),
            title: firstTitle(fact),
          });
          outerPropagations.push(await context.propagate());
        },
        { from: "inner", name: "outer-sink" }
      );

      await Promise.all([
        outer.engine.start(),
        middle.engine.start(),
        inner.engine.start(),
      ]);

      await inner.tasks.create({ title: "Stop at middle" });
      await vi.waitFor(() => expect(middleReceived).toHaveLength(1));
      expect(innerPropagations[0], "first hop targets middle").toMatchObject({
        propagated: true,
        target: { id: middle.id, name: "team", root: middle.root },
      });
      expect(
        outerReceived,
        "outer stays silent until middle propagates"
      ).toEqual([]);

      relay.forward = true;
      await inner.tasks.create({ title: "Reach outer" });
      await vi.waitFor(() => expect(outerReceived).toHaveLength(1));

      expect(middlePropagations[0], "second hop targets outer").toEqual({
        deduplicated: false,
        position: 1,
        propagated: true,
        target: workspaceOf(outer.id, outer.root),
      });
      expect(
        outerReceived[0],
        "outer preserves original inner workspace"
      ).toEqual({
        context: {
          position: 1,
          propagated: true,
          runId: null,
          source: "tasks",
          workspace: {
            id: inner.id,
            name: "service",
            root: inner.root,
          },
        },
        title: "Reach outer",
      });
      expect(outerPropagations[0], "topmost orbit has no outer orbit").toEqual({
        propagated: false,
        reason: "no-outer-orbit",
      });
    } finally {
      await harness.close();
    }
  });

  it("keeps propagation idempotent under redelivery and across multiple inner observers", async () => {
    const harness = await create();
    try {
      const base = scratchDir("marbles-idempotent-");
      const outerRoot = makeDir(base, "code");
      const innerRoot = makeDir(outerRoot, "repo");

      const outer = await harness.createWorkspace(outerRoot);
      const inner = await harness.createWorkspace(innerRoot);

      const clock = new ManualClock();
      const innerDelivery = new Delivery({
        clock,
        orbits: harness.orbits,
        print: () => undefined,
        records: inner.records,
        workspace: workspaceOf(inner.id, inner.root),
      });

      let attempts = 0;
      const propagateResults: PropagateResult[] = [];
      const outerSeen: string[] = [];

      innerDelivery.observe(
        TASKS,
        async (_fact, context) => {
          attempts += 1;
          propagateResults.push(await context.propagate());
          if (attempts === 1) {
            throw new Error("crash after propagate");
          }
        },
        { name: "flaky-forwarder" }
      );
      innerDelivery.observe(
        TASKS,
        async (_fact, context) => {
          propagateResults.push(await context.propagate());
        },
        { name: "second-forwarder" }
      );
      outer.engine.observe(
        TASKS,
        (fact) => {
          outerSeen.push(firstTitle(fact));
        },
        { from: "inner", name: "outer-listener" }
      );

      await outer.engine.start();
      await innerDelivery.start();

      await inner.tasks.create({ title: "Once only" });
      innerDelivery.wake();
      await innerDelivery.idle();

      clock.advance(2000);
      innerDelivery.wake();
      await innerDelivery.idle();

      await vi.waitFor(() => expect(outerSeen).toEqual(["Once only"]));
      expect(attempts, "flaky handler retried once").toBe(2);
      expect(
        propagateResults,
        "all three calls point to position 1"
      ).toHaveLength(3);
      expect(
        propagateResults.filter(
          (result) => result.propagated && !result.deduplicated
        ),
        "exactly one write created the outer row"
      ).toHaveLength(1);
      expect(
        propagateResults.filter(
          (result) => result.propagated && result.deduplicated
        ),
        "subsequent calls deduplicated"
      ).toHaveLength(2);
      expect(
        await outer.records.log.head(),
        "outer log advanced only once"
      ).toBe(1);

      await innerDelivery.stop();
    } finally {
      await harness.close();
    }
  });
});

describe("unhosted outer workspace and hosted orchestration", () => {
  it("accumulates propagated facts while the outer workspace is unhosted and delivers them when next hosted", async () => {
    const stateRoot = scratchDir("marbles-unhosted-state-");
    const artifactsRoot = scratchDir("marbles-unhosted-artifacts-");
    const base = scratchDir("marbles-unhosted-code-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "app");

    const outerLogFile = join(outerRoot, "received.jsonl");
    const outerSource = join(outerRoot, "marbles.ts");
    const innerSource = join(innerRoot, "marbles.ts");

    writeFileSync(
      outerSource,
      `import { appendFileSync } from "node:fs";
import { observe, tasks } from "@foundry.sh/marbles";

export const fromInner = observe(
  tasks,
  (fact, ctx) => {
    appendFileSync(
      ${JSON.stringify(outerLogFile)},
      JSON.stringify({
        position: ctx.position,
        propagated: ctx.propagated,
        runId: ctx.runId,
        source: ctx.source,
        title: fact.tasks[0]?.after?.title ?? null,
        workspace: ctx.workspace,
      }) + "\\n"
    );
  },
  { from: "inner", name: "outer-inbox" }
);
`
    );
    writeFileSync(
      innerSource,
      `import { observe, step, tasks } from "@foundry.sh/marbles";

export const createWork = step("create-work").do(async () => {
  const created = await tasks.create({ title: "Queued while outer offline" });
  return created.id;
});

export const relay = observe(
  tasks,
  async (_fact, ctx) => {
    await ctx.propagate();
  },
  { name: "relay-out" }
);
`
    );

    const hosted = await HostedWorkspaces.open({
      artifacts: artifactsRoot,
      state: stateRoot,
    });

    try {
      const outerHost = await hosted.register({
        config: outerSource,
        root: outerRoot,
      });
      const innerHost = await hosted.register({
        config: innerSource,
        root: innerRoot,
      });

      const unregistered = await hosted.unregister(outerHost.id);
      expect(unregistered, "outer workspace unhosted").toBe(true);

      const run = await innerHost.engine.launch("create-work", undefined);
      await run.result;

      const openedDb = await initializeDatabase(stateDatabase(stateRoot));
      try {
        await vi.waitFor(async () => {
          const rows = await openedDb.database.select().from(marblesChanges);
          const outerRows = rows.filter((row) => row.scope === outerHost.id);
          expect(outerRows).toHaveLength(1);
          expect(outerRows[0]?.originScope).toBe(innerHost.id);
          expect(outerRows[0]?.runId).toBe(run.id);
        });
      } finally {
        openedDb.close();
      }

      const restartedOuter = await hosted.register({
        config: outerSource,
        root: outerRoot,
      });
      expect(restartedOuter.id).toBe(outerHost.id);

      const { readFileSync } = await import("node:fs");
      await vi.waitFor(() => {
        const lines = readFileSync(outerLogFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean);
        expect(lines).toHaveLength(1);
        const record = JSON.parse(lines[0] ?? "{}");
        expect(record).toEqual({
          position: 1,
          propagated: true,
          runId: run.id,
          source: "tasks",
          title: "Queued while outer offline",
          workspace: {
            id: innerHost.id,
            name: "app",
            root: innerHost.root,
          },
        });
      });
    } finally {
      await hosted.close();
    }
  }, 60_000);
});

describe("compaction, retention, and loop guards", () => {
  it("compacts propagated rows after retention once outer observers have moved past them", async () => {
    const stateRoot = scratchDir("marbles-compact-state-");
    const opened = await initializeDatabase(stateDatabase(stateRoot));
    const base = scratchDir("marbles-compact-code-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "pkg");
    const outerWs = workspaceState(stateRoot, outerRoot);
    const innerWs = workspaceState(stateRoot, innerRoot);

    const registry = new WorkspaceRegistry({
      acceptWorkspace: (id) => insideState(stateRoot, id),
      database: opened.database,
    });
    await registry.touch(outerWs, null, { hosted: true });
    await registry.touch(innerWs, null, { hosted: true });

    const orbits = new DatabaseOrbits({
      acceptWorkspace: (id) => insideState(stateRoot, id),
      database: opened.database,
    });
    const outerRecords = new DatabaseWorkspaceRecords({
      database: opened.database,
      liveness: NODE_OWNER_LIVENESS,
      scope: outerWs.id,
    });
    const innerRecords = new DatabaseWorkspaceRecords({
      database: opened.database,
      liveness: NODE_OWNER_LIVENESS,
      scope: innerWs.id,
    });

    const clock = new ManualClock(1_000_000);
    const outerSeen: string[] = [];
    const gate: { holding: boolean } = { holding: true };
    const outerDelivery = new Delivery({
      clock,
      orbits,
      print: () => undefined,
      records: outerRecords,
      retention: 1000,
      workspace: workspaceOf(outerWs.id, outerWs.root),
    });
    const innerDelivery = new Delivery({
      clock,
      orbits,
      print: () => undefined,
      records: innerRecords,
      workspace: workspaceOf(innerWs.id, innerWs.root),
    });

    outerDelivery.observe(TASKS, () => undefined, { name: "outer-local-only" });
    outerDelivery.observe(
      TASKS,
      (fact) => {
        if (gate.holding) {
          throw new Error("not ready yet");
        }
        outerSeen.push(firstTitle(fact));
      },
      { from: "inner", name: "outer-inner" }
    );
    innerDelivery.observe(
      TASKS,
      async (_fact, context) => {
        await context.propagate();
      },
      { name: "inner-forward" }
    );

    try {
      await outerDelivery.start();
      await innerDelivery.start();

      await new Tasks({ store: innerRecords.taskStore }).create({
        title: "Compactable propagated task",
      });
      innerDelivery.wake();
      await innerDelivery.idle();

      outerDelivery.wake();
      await outerDelivery.idle();
      expect(outerSeen, "inner observer still failing").toEqual([]);

      clock.advance(2000);
      await outerDelivery.idle();
      const heldRows = await opened.database
        .select()
        .from(marblesChanges)
        .where(eq(marblesChanges.scope, outerWs.id));
      expect(
        heldRows,
        "propagated row held back while inner observer has not completed it"
      ).toHaveLength(1);

      gate.holding = false;
      clock.advance(5000);
      outerDelivery.wake();
      await outerDelivery.idle();
      expect(outerSeen, "inner observer delivered on retry").toEqual([
        "Compactable propagated task",
      ]);

      clock.advance(2000);
      await outerDelivery.idle();

      const afterRows = await opened.database
        .select()
        .from(marblesChanges)
        .where(eq(marblesChanges.scope, outerWs.id));
      expect(afterRows, "propagated row compacted after retention").toEqual([]);

      const [counter] = await opened.database
        .select()
        .from(marblesChangeLogs)
        .where(eq(marblesChangeLogs.scope, outerWs.id));
      expect(counter?.compacted, "compacted watermark advanced").toBe(1);
    } finally {
      await innerDelivery.stop();
      await outerDelivery.stop();
      await innerRecords.close();
      await outerRecords.close();
      opened.close();
    }
  });

  it("never delivers a propagated row back to its origin workspace", async () => {
    const stateRoot = scratchDir("marbles-loop-state-");
    const opened = await initializeDatabase(stateDatabase(stateRoot));
    const wsRoot = scratchDir("marbles-loop-ws-");
    const ws = workspaceState(stateRoot, wsRoot);
    const records = new DatabaseWorkspaceRecords({
      database: opened.database,
      liveness: NODE_OWNER_LIVENESS,
      scope: ws.id,
    });

    try {
      await opened.database.insert(marblesChanges).values({
        id: "loop-fact",
        originPosition: 1,
        originRoot: ws.root,
        originScope: ws.id,
        payload: {
          at: new Date(0).toISOString(),
          dependencies: { added: [], removed: [] },
          id: "loop-fact",
          tasks: [],
          type: "tasks.changed",
        },
        position: 1,
        recordedAt: Date.now(),
        runId: null,
        scope: ws.id,
        source: "tasks",
        type: "tasks.changed",
      });

      expect(
        await records.log.read({ after: 0, from: "local", source: "tasks" }),
        "local read excludes self-originated propagated row"
      ).toEqual([]);
      expect(
        await records.log.read({ after: 0, from: "inner", source: "tasks" }),
        "inner read excludes self-originated propagated row"
      ).toEqual([]);
      expect(
        await records.log.read({ after: 0, from: "all", source: "tasks" }),
        "all read excludes self-originated propagated row"
      ).toEqual([]);

      const memoryRecords = new MemoryWorkspaceRecords({ workspaceId: ws.id });
      await memoryRecords.receivePropagated({
        fact: {
          at: new Date(0).toISOString(),
          id: "loop-fact-memory",
          type: "tasks.changed",
        },
        fromWorkspace: workspaceOf("other-id", "/other"),
        origin: {
          position: 1,
          workspace: workspaceOf(ws.id, ws.root),
        },
        recordedAt: Date.now(),
        runId: null,
        source: "tasks",
      });
      expect(
        await memoryRecords.log.read({
          after: 0,
          from: "local",
          source: "tasks",
        }),
        "memory local read excludes self-originated propagated row"
      ).toEqual([]);
      expect(
        await memoryRecords.log.read({
          after: 0,
          from: "inner",
          source: "tasks",
        }),
        "memory inner read excludes self-originated propagated row"
      ).toEqual([]);
      expect(
        await memoryRecords.log.read({
          after: 0,
          from: "all",
          source: "tasks",
        }),
        "memory all read excludes self-originated propagated row"
      ).toEqual([]);
      await memoryRecords.close();
    } finally {
      await records.close();
      opened.close();
    }
  });
});

describe("authoring observe options", () => {
  it("records valid from options and rejects unknown values", () => {
    const innerObserver = observe(authoringTasks, () => undefined, {
      from: "inner",
      name: "inner-obs",
    });
    const allObserver = observe(authoringTasks, () => undefined, {
      from: "all",
      name: "all-obs",
    });
    const defaultObserver = observe(authoringTasks, () => undefined, {
      name: "default-obs",
    });

    expect(innerObserver.from).toBe("inner");
    expect(allObserver.from).toBe("all");
    expect("from" in defaultObserver).toBe(false);

    const catalog = Catalog.collect([
      innerObserver,
      allObserver,
      defaultObserver,
    ]);
    expect(catalog.observerEntries()).toEqual([
      { from: "inner", name: "inner-obs", source: "tasks" },
      { from: "all", name: "all-obs", source: "tasks" },
      { name: "default-obs", source: "tasks" },
    ]);

    expect(() =>
      observe(authoringTasks, () => undefined, {
        from: "outer" as never,
        name: "bad",
      })
    ).toThrow('observe: `from` must be "local", "inner", or "all"');
  });
});
