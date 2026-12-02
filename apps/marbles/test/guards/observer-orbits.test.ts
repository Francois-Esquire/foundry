import { spawn } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Tasks } from "@foundry/tasks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeDatabase, openDatabase } from "~/database/open";
import { DatabaseOrbits } from "~/database/orbits";
import { marblesPropagations } from "~/database/tables";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import { WorkspaceRegistry } from "~/database/workspaces";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import { stateDatabase } from "~/layout";
import { Delivery } from "~/lib/events";
import { CHANGE_RETENTION_MS } from "~/lib/events/log";
import type { PropagateInput, PropagateResult } from "~/lib/events/orbit";
import { MemoryOrbits, workspaceOf } from "~/lib/events/orbit";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import { TASKS } from "~/lib/events/source";
import { insideState, workspaceState } from "~/state/workspace";
import { HostedWorkspaces } from "~/workspace/hosted";
import { ManualClock } from "../helpers/clock";
import type { OrbitWorld, ReceivedFact } from "../helpers/orbits";
import {
  createDatabaseOrbitWorld,
  createMemoryOrbitWorld,
  firstTitle,
  makeDir,
  snapshotContext,
  writeOrbitModule,
} from "../helpers/orbits";

interface ChildExit {
  readonly code: number | null;
  readonly output: string;
}

describe("observer orbit path containment guards", () => {
  const cleanupDirs: string[] = [];

  function scratch(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanupDirs.push(dir);
    return realpathSync(dir);
  }

  afterEach(() => {
    for (const dir of cleanupDirs.splice(0)) {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it.each([
    { create: createDatabaseOrbitWorld, label: "sqlite" },
    { create: createMemoryOrbitWorld, label: "memory" },
  ])(
    "keeps backslashes literal in POSIX workspace paths ($label)",
    async ({ create }) => {
      const world = await create();
      try {
        const base = world.scratchDir("marbles-posix-backslash-");
        const codeRoot = makeDir(base, "code");
        const teamRoot = makeDir(codeRoot, "team");
        const backslashRepoRoot = makeDir(codeRoot, "team\\repo");

        const code = await world.createWorkspace(codeRoot);
        const team = await world.createWorkspace(teamRoot);
        const backslashRepo = await world.createWorkspace(backslashRepoRoot);

        const propagated: PropagateResult[] = [];
        const codeReceived: ReceivedFact[] = [];
        const teamReceived: ReceivedFact[] = [];

        backslashRepo.engine.observe(
          TASKS,
          async (_fact, context) => {
            propagated.push(await context.propagate());
          },
          { name: "forward-backslash" }
        );
        team.engine.observe(
          TASKS,
          (fact, context) => {
            teamReceived.push({
              context: snapshotContext(context),
              title: firstTitle(fact),
            });
          },
          { from: "inner", name: "team-listener" }
        );
        code.engine.observe(
          TASKS,
          (fact, context) => {
            codeReceived.push({
              context: snapshotContext(context),
              title: firstTitle(fact),
            });
          },
          { from: "inner", name: "code-listener" }
        );

        await Promise.all([
          code.engine.start(),
          team.engine.start(),
          backslashRepo.engine.start(),
        ]);

        await backslashRepo.tasks.create({ title: "Backslash repo task" });
        await vi.waitFor(() => expect(codeReceived).toHaveLength(1));

        expect(propagated[0], "skips team and targets code").toEqual({
          deduplicated: false,
          position: 1,
          propagated: true,
          target: workspaceOf(code.id, code.root),
        });
        expect(teamReceived, "team receives nothing").toEqual([]);
        expect(
          codeReceived[0],
          "code preserves backslash in workspace name"
        ).toEqual({
          context: {
            position: 1,
            propagated: true,
            runId: null,
            source: "tasks",
            workspace: {
              id: backslashRepo.id,
              name: "team\\repo",
              root: backslashRepo.root,
            },
          },
          title: "Backslash repo task",
        });
      } finally {
        await world.close();
      }
    }
  );

  it("normalizes separators for Windows drive paths while keeping POSIX backslashes separate", async () => {
    const orbits = new MemoryOrbits();
    const winOuter = new MemoryWorkspaceRecords({ workspaceId: "win-outer" });
    const winInner = new MemoryWorkspaceRecords({ workspaceId: "win-inner" });
    const posixTeam = new MemoryWorkspaceRecords({ workspaceId: "posix-team" });
    const posixSlash = new MemoryWorkspaceRecords({
      workspaceId: "posix-slash",
    });

    orbits.register({ id: "win-outer", root: "C:\\code\\team" }, winOuter.log);
    orbits.register(
      { id: "win-inner", root: "c:/code/team/repo" },
      winInner.log
    );
    orbits.register({ id: "posix-team", root: "/code/team" }, posixTeam.log);
    orbits.register(
      { id: "posix-slash", root: "/code/team\\repo" },
      posixSlash.log
    );

    try {
      await winOuter.log.declare(
        { name: "win-listener", source: "tasks" },
        1000,
        "inner"
      );
      await posixTeam.log.declare(
        { name: "posix-listener", source: "tasks" },
        1000,
        "inner"
      );
      const winResult = await orbits.propagate({
        fact: {
          at: new Date(0).toISOString(),
          id: "win-1",
          type: "tasks.changed",
        },
        fromWorkspace: workspaceOf("win-inner", "c:/code/team/repo"),
        origin: {
          position: 1,
          workspace: workspaceOf("win-inner", "c:/code/team/repo"),
        },
        recordedAt: 1000,
        runId: null,
        source: "tasks",
      });
      expect(winResult, "Windows child targets Windows parent").toEqual({
        deduplicated: false,
        position: 1,
        propagated: true,
        target: workspaceOf("win-outer", "C:\\code\\team"),
      });

      const posixResult = await orbits.propagate({
        fact: {
          at: new Date(0).toISOString(),
          id: "posix-1",
          type: "tasks.changed",
        },
        fromWorkspace: workspaceOf("posix-slash", "/code/team\\repo"),
        origin: {
          position: 1,
          workspace: workspaceOf("posix-slash", "/code/team\\repo"),
        },
        recordedAt: 1000,
        runId: null,
        source: "tasks",
      });
      expect(
        posixResult,
        "POSIX backslash path has no outer orbit under /code/team"
      ).toEqual({
        propagated: false,
        reason: "no-outer-orbit",
      });
    } finally {
      await Promise.all([
        winOuter.close(),
        winInner.close(),
        posixTeam.close(),
        posixSlash.close(),
      ]);
    }
  });

  it("compares symlinked workspace roots by their real path in hosted workspaces", async () => {
    const stateRoot = scratch("marbles-symlink-state-");
    const artifactsRoot = scratch("marbles-symlink-artifacts-");
    const base = scratch("marbles-symlink-base-");
    const elsewhere = scratch("marbles-symlink-elsewhere-");

    const orgRoot = makeDir(base, "org");
    const realRepoRoot = makeDir(orgRoot, "repo");
    const symlinkRepoRoot = join(elsewhere, "repo-link");
    symlinkSync(realRepoRoot, symlinkRepoRoot, "dir");

    const outerLogFile = join(orgRoot, "received.jsonl");
    const orgSource = join(orgRoot, "marbles.ts");
    const repoSource = join(realRepoRoot, "marbles.ts");

    writeOrbitModule(
      orgSource,
      `import { appendFileSync } from "node:fs";
import { observe, tasks } from "@foundry.sh/marbles";

export const fromInner = observe(
  tasks,
  (fact, ctx) => {
    appendFileSync(
      ${JSON.stringify(outerLogFile)},
      JSON.stringify({
        propagated: ctx.propagated,
        title: fact.tasks[0]?.after?.title ?? null,
        workspace: ctx.workspace,
      }) + "\\n"
    );
  },
  { from: "inner", name: "org-inbox" }
);
`
    );
    writeOrbitModule(
      repoSource,
      `import { observe, step, tasks } from "@foundry.sh/marbles";

export const createWork = step("create-work").do(async () => {
  await tasks.create({ title: "Via symlink root" });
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
      await hosted.register({ config: orgSource, root: orgRoot });
      const innerHost = await hosted.register({
        config: join(symlinkRepoRoot, "marbles.ts"),
        root: symlinkRepoRoot,
      });

      await innerHost.engine.run("create-work", undefined);

      await vi.waitFor(() => {
        const lines = readFileSync(outerLogFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean);
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0] ?? "{}")).toEqual({
          propagated: true,
          title: "Via symlink root",
          workspace: {
            id: innerHost.id,
            name: "repo",
            root: realRepoRoot,
          },
        });
      });
    } finally {
      await hosted.close();
    }
  }, 60_000);

  it("skips a workspace excluded by insideState so propagation reaches the next registered ancestor", async () => {
    const world = await createDatabaseOrbitWorld();
    try {
      const base = world.scratchDir("marbles-excluded-orbit-");
      const externalTarget = world.scratchDir("marbles-excluded-link-");
      const orgRoot = makeDir(base, "org");
      const teamRoot = makeDir(orgRoot, "team");
      const appRoot = makeDir(teamRoot, "app");

      const org = await world.createWorkspace(orgRoot);
      const team = await world.createWorkspace(teamRoot);
      const app = await world.createWorkspace(appRoot);

      if (world.stateRoot === undefined) {
        throw new Error("expected stateRoot for database orbit world");
      }
      symlinkSync(externalTarget, join(world.stateRoot, team.id), "dir");
      expect(insideState(world.stateRoot, team.id), "team excluded").toBe(
        false
      );

      const propagated: PropagateResult[] = [];
      const teamReceived: ReceivedFact[] = [];
      const orgReceived: ReceivedFact[] = [];

      app.engine.observe(
        TASKS,
        async (_fact, context) => {
          propagated.push(await context.propagate());
        },
        { name: "app-forward" }
      );
      team.engine.observe(
        TASKS,
        (fact, context) => {
          teamReceived.push({
            context: snapshotContext(context),
            title: firstTitle(fact),
          });
        },
        { from: "inner", name: "team-listener" }
      );
      org.engine.observe(
        TASKS,
        (fact, context) => {
          orgReceived.push({
            context: snapshotContext(context),
            title: firstTitle(fact),
          });
        },
        { from: "inner", name: "org-listener" }
      );

      await Promise.all([
        org.engine.start(),
        team.engine.start(),
        app.engine.start(),
      ]);

      await app.tasks.create({ title: "Skip excluded ancestor" });
      await vi.waitFor(() => expect(orgReceived).toHaveLength(1));

      expect(propagated[0], "skipped team and targeted org").toEqual({
        deduplicated: false,
        position: 1,
        propagated: true,
        target: workspaceOf(org.id, org.root),
      });
      expect(teamReceived, "excluded team received nothing").toEqual([]);
      expect(orgReceived[0]?.title, "org received app task").toBe(
        "Skip excluded ancestor"
      );
      expect(orgReceived[0]?.context.workspace.id, "origin preserved").toBe(
        app.id
      );
    } finally {
      await world.close();
    }
  });
});

describe("concurrent propagation conflict guards", () => {
  const cleanupDirs: string[] = [];

  function scratch(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanupDirs.push(dir);
    return realpathSync(dir);
  }

  afterEach(() => {
    for (const dir of cleanupDirs.splice(0)) {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("deduplicates concurrent propagation across two database handles on one file without throwing or consuming an extra outer position", async () => {
    const stateRoot = scratch("marbles-conflict-handles-state-");
    const base = scratch("marbles-conflict-handles-code-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "repo");
    const file = stateDatabase(stateRoot);

    const handleA = await initializeDatabase(file);
    const handleB = await openDatabase(file);
    if (handleB === undefined) {
      handleA.close();
      throw new Error("expected second handle on existing database");
    }

    const outerWs = workspaceState(stateRoot, outerRoot);
    const innerWs = workspaceState(stateRoot, innerRoot);
    const outerRecords = new DatabaseWorkspaceRecords({
      database: handleA.database,
      liveness: NODE_OWNER_LIVENESS,
      scope: outerWs.id,
    });

    try {
      const registry = new WorkspaceRegistry({
        acceptWorkspace: (id) => insideState(stateRoot, id),
        database: handleA.database,
      });
      await registry.touch(outerWs, null, { hosted: true });
      await registry.touch(innerWs, null, { hosted: true });
      await outerRecords.log.declare(
        { name: "outer-listener", source: "tasks" },
        1000,
        "inner"
      );

      const orbitsA = new DatabaseOrbits({
        acceptWorkspace: (id) => insideState(stateRoot, id),
        database: handleA.database,
      });
      const orbitsB = new DatabaseOrbits({
        acceptWorkspace: (id) => insideState(stateRoot, id),
        database: handleB.database,
      });

      const from = workspaceOf(innerWs.id, innerWs.root);
      const input: PropagateInput = {
        fact: {
          at: new Date(1000).toISOString(),
          id: "conflict-fact-1",
          type: "tasks.changed",
        },
        fromWorkspace: from,
        origin: { position: 1, workspace: from },
        recordedAt: 1000,
        runId: null,
        source: "tasks",
      };

      const [first, second] = await Promise.all([
        orbitsA.propagate(input),
        orbitsB.propagate(input),
      ]);

      expect(first.propagated, "first handle succeeded").toBe(true);
      expect(second.propagated, "second handle succeeded").toBe(true);
      const outcomes = [first, second].filter((item) => item.propagated);
      expect(
        outcomes.map((item) => item.deduplicated).sort(),
        "one created and one deduplicated"
      ).toEqual([false, true]);
      expect(
        outcomes.map((item) => item.position),
        "both point to outer position 1"
      ).toEqual([1, 1]);
      expect(
        await outerRecords.log.head(),
        "outer counter advanced only once"
      ).toBe(1);
      const stored = await outerRecords.log.read({
        after: 0,
        from: "inner",
        source: "tasks",
      });
      expect(stored, "only one propagated change stored").toHaveLength(1);
    } finally {
      await outerRecords.close();
      handleB.close();
      handleA.close();
    }
  });

  it("deduplicates concurrent propagation across two separate processes on one database file", async () => {
    const stateRoot = scratch("marbles-conflict-proc-state-");
    const base = scratch("marbles-conflict-proc-code-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "repo");
    const goFile = join(base, "go");
    const file = stateDatabase(stateRoot);

    const outerWs = workspaceState(stateRoot, outerRoot);
    const innerWs = workspaceState(stateRoot, innerRoot);
    const opened = await initializeDatabase(file);
    const setupOuterRecords = new DatabaseWorkspaceRecords({
      database: opened.database,
      liveness: NODE_OWNER_LIVENESS,
      scope: outerWs.id,
    });
    try {
      const registry = new WorkspaceRegistry({
        acceptWorkspace: (id) => insideState(stateRoot, id),
        database: opened.database,
      });
      await registry.touch(outerWs, null, { hosted: true });
      await registry.touch(innerWs, null, { hosted: true });
      await setupOuterRecords.log.declare(
        { name: "outer-listener", source: "tasks" },
        1000,
        "inner"
      );
    } finally {
      await setupOuterRecords.close();
      opened.close();
    }

    const children = Array.from({ length: 2 }, () =>
      spawn(
        "bun",
        [
          "--no-env-file",
          resolve("test/fixtures/orbit-propagator.ts"),
          stateRoot,
          innerWs.id,
          innerWs.root,
          "proc-conflict-fact",
          goFile,
        ],
        { cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"] }
      )
    );
    const ready = children.map(
      (child) =>
        new Promise<void>((settle) => {
          child.stdout.on("data", (chunk: Buffer) => {
            if (chunk.toString().includes("ready")) {
              settle();
            }
          });
        })
    );
    const exits = children.map(
      (child) =>
        new Promise<ChildExit>((settle) => {
          let output = "";
          child.stdout.on("data", (chunk: Buffer) => {
            output += chunk.toString();
          });
          child.stderr.on("data", (chunk: Buffer) => {
            output += chunk.toString();
          });
          child.once("exit", (code) => settle({ code, output }));
        })
    );

    await Promise.race([Promise.all(ready), Promise.all(exits)]);
    writeFileSync(goFile, "");
    const results = await Promise.all(exits);

    for (const exit of results) {
      expect(exit.code, exit.output).toBe(0);
    }
    const parsed = results.map((exit) => {
      const line = exit.output
        .split("\n")
        .find((entry) => entry.startsWith("RESULT:"));
      return JSON.parse(
        (line ?? "").slice("RESULT:".length)
      ) as PropagateResult;
    });
    expect(
      parsed
        .filter((item) => item.propagated)
        .map((item) => item.deduplicated)
        .sort(),
      "one process inserted and one deduplicated"
    ).toEqual([false, true]);
    expect(
      parsed.filter((item) => item.propagated).map((item) => item.position),
      "both reference position 1"
    ).toEqual([1, 1]);

    const verify = await initializeDatabase(file);
    const outerRecords = new DatabaseWorkspaceRecords({
      database: verify.database,
      liveness: NODE_OWNER_LIVENESS,
      scope: outerWs.id,
    });
    try {
      expect(await outerRecords.log.head(), "outer log head is 1").toBe(1);
    } finally {
      await outerRecords.close();
      verify.close();
    }
  });

  it("deduplicates concurrent propagation in MemoryOrbits without consuming an extra outer position", async () => {
    const orbits = new MemoryOrbits();
    const outer = new MemoryWorkspaceRecords({ workspaceId: "mem-outer" });
    const inner = new MemoryWorkspaceRecords({ workspaceId: "mem-inner" });
    orbits.register({ id: "mem-outer", root: "/code" }, outer.log);
    orbits.register({ id: "mem-inner", root: "/code/repo" }, inner.log);

    try {
      await outer.log.declare(
        { name: "outer-listener", source: "tasks" },
        1000,
        "inner"
      );
      const from = workspaceOf("mem-inner", "/code/repo");
      const input: PropagateInput = {
        fact: {
          at: new Date(1000).toISOString(),
          id: "mem-conflict-1",
          type: "tasks.changed",
        },
        fromWorkspace: from,
        origin: { position: 1, workspace: from },
        recordedAt: 1000,
        runId: null,
        source: "tasks",
      };

      const [first, second] = await Promise.all([
        orbits.propagate(input),
        orbits.propagate(input),
      ]);

      expect(first.propagated, "first write succeeded").toBe(true);
      expect(second.propagated, "second write succeeded").toBe(true);
      const outcomes = [first, second].filter((item) => item.propagated);
      expect(
        outcomes.map((item) => item.deduplicated).sort(),
        "one appended and one deduplicated"
      ).toEqual([false, true]);
      expect(
        outcomes.map((item) => item.position),
        "both reference position 1"
      ).toEqual([1, 1]);
      expect(await outer.log.head(), "outer log advanced once").toBe(1);
    } finally {
      await Promise.all([outer.close(), inner.close()]);
    }
  });
});

describe.each([
  { create: createDatabaseOrbitWorld, label: "sqlite" },
  { create: createMemoryOrbitWorld, label: "memory" },
])("delivery resilience and compaction guards ($label)", ({ create }) => {
  let world: OrbitWorld;

  beforeEach(async () => {
    world = await create();
  });

  afterEach(async () => {
    await world.close();
  });

  it("never delivers a workspace's own fact as a propagated fact through Delivery", async () => {
    const base = world.scratchDir("marbles-self-delivery-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "repo");

    await world.createWorkspace(outerRoot);
    const inner = await world.createWorkspace(innerRoot);

    const clock = new ManualClock();
    const delivery = new Delivery({
      clock,
      orbits: world.orbits,
      print: () => undefined,
      records: inner.records,
      workspace: workspaceOf(inner.id, inner.root),
    });

    const innerSeen: ReceivedFact[] = [];
    const allSeen: ReceivedFact[] = [];

    delivery.observe(
      TASKS,
      async (_fact, context) => {
        await context.propagate();
      },
      { name: "forward" }
    );
    delivery.observe(
      TASKS,
      (fact, context) => {
        innerSeen.push({
          context: snapshotContext(context),
          title: firstTitle(fact),
        });
      },
      { from: "inner", name: "inner-only" }
    );
    delivery.observe(
      TASKS,
      (fact, context) => {
        allSeen.push({
          context: snapshotContext(context),
          title: firstTitle(fact),
        });
      },
      { from: "all", name: "all-origins" }
    );

    await delivery.start();
    try {
      await inner.tasks.create({ title: "Own task" });
      delivery.wake();
      await delivery.idle();

      expect(innerSeen, "inner-only never sees own local fact").toEqual([]);
      expect(allSeen, "all sees own fact once").toHaveLength(1);
      expect(allSeen[0]?.context.propagated, "own fact is not propagated").toBe(
        false
      );
      expect(allSeen[0]?.context.workspace.id, "origin is self").toBe(inner.id);
    } finally {
      await delivery.stop();
    }
  });

  it("keeps propagation idempotent under handler redelivery and compacts propagated rows once outer observers complete them", async () => {
    const base = world.scratchDir("marbles-retry-compact-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "repo");

    const outer = await world.createWorkspace(outerRoot);
    const inner = await world.createWorkspace(innerRoot);

    const clock = new ManualClock(1_000_000);
    const outerDelivery = new Delivery({
      clock,
      orbits: world.orbits,
      print: () => undefined,
      records: outer.records,
      retention: 1000,
      workspace: workspaceOf(outer.id, outer.root),
    });
    const innerDelivery = new Delivery({
      clock,
      orbits: world.orbits,
      print: () => undefined,
      records: inner.records,
      workspace: workspaceOf(inner.id, inner.root),
    });

    const unwatchOrbits =
      world.orbits.watch?.(outer.id, () => outerDelivery.wake()) ??
      (() => undefined);
    const unwatchOuterRecords = outer.records.watch(() => outerDelivery.wake());

    let innerAttempts = 0;
    const propagateResults: PropagateResult[] = [];
    const outerSeen: string[] = [];
    const gate: { holding: boolean } = { holding: true };

    innerDelivery.observe(
      TASKS,
      async (_fact, context) => {
        innerAttempts += 1;
        propagateResults.push(await context.propagate());
        if (innerAttempts === 1) {
          throw new Error("crash after propagate");
        }
      },
      { name: "flaky-forwarder" }
    );
    outerDelivery.observe(TASKS, () => undefined, { name: "outer-local" });
    outerDelivery.observe(
      TASKS,
      (fact) => {
        if (gate.holding) {
          throw new Error("outer not ready");
        }
        outerSeen.push(firstTitle(fact));
      },
      { from: "inner", name: "outer-inner" }
    );

    try {
      await outerDelivery.start();
      await innerDelivery.start();

      await inner.tasks.create({ title: "Retry and compact" });
      innerDelivery.wake();
      await innerDelivery.idle();
      await outerDelivery.idle();

      expect(innerAttempts, "first attempt threw after propagate").toBe(1);
      expect(
        outerSeen,
        "outer woke immediately without poll tick and failed"
      ).toEqual([]);

      clock.advance(2000);
      innerDelivery.wake();
      await innerDelivery.idle();
      await outerDelivery.idle();

      expect(innerAttempts, "inner retried once").toBe(2);
      expect(
        propagateResults.map((result) =>
          result.propagated ? [result.deduplicated, result.position] : null
        ),
        "retry deduplicated at position 1"
      ).toEqual([
        [false, 1],
        [true, 1],
      ]);
      expect(
        await outer.records.log.read({
          after: 0,
          from: "inner",
          source: "tasks",
        }),
        "propagated row retained while outer observer is failing"
      ).toHaveLength(1);

      gate.holding = false;
      clock.advance(5000);
      outerDelivery.wake();
      await outerDelivery.idle();

      expect(outerSeen, "outer observer received once on retry").toEqual([
        "Retry and compact",
      ]);

      clock.advance(2000);
      await outerDelivery.idle();

      expect(
        await outer.records.log.read({
          after: 0,
          from: "inner",
          source: "tasks",
        }),
        "propagated row compacted after retention"
      ).toEqual([]);
      expect(await outer.records.log.head(), "outer log head stays at 1").toBe(
        1
      );
    } finally {
      unwatchOrbits();
      unwatchOuterRecords();
      await innerDelivery.stop();
      await outerDelivery.stop();
    }
  });

  it("blocks redelivery when an inner observer retries after the outer propagated row has been compacted", async () => {
    const base = world.scratchDir("marbles-post-compact-dedupe-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "repo");

    const outer = await world.createWorkspace(outerRoot);
    const inner = await world.createWorkspace(innerRoot);

    const clock = new ManualClock(1_000_000);
    const outerDelivery = new Delivery({
      clock,
      orbits: world.orbits,
      print: () => undefined,
      records: outer.records,
      retention: 1000,
      workspace: workspaceOf(outer.id, outer.root),
    });
    const innerDelivery = new Delivery({
      clock,
      orbits: world.orbits,
      print: () => undefined,
      records: inner.records,
      retention: 60_000,
      workspace: workspaceOf(inner.id, inner.root),
    });

    const unwatchOrbits =
      world.orbits.watch?.(outer.id, () => outerDelivery.wake()) ??
      (() => undefined);
    const unwatchOuterRecords = outer.records.watch(() => outerDelivery.wake());

    let innerAttempts = 0;
    const propagateResults: PropagateResult[] = [];
    const outerSeen: string[] = [];

    innerDelivery.observe(
      TASKS,
      async (_fact, context) => {
        innerAttempts += 1;
        propagateResults.push(await context.propagate());
        if (innerAttempts === 1) {
          throw new Error("crash after propagate");
        }
      },
      { name: "flaky-forwarder" }
    );
    outerDelivery.observe(
      TASKS,
      (fact) => {
        outerSeen.push(firstTitle(fact));
      },
      { from: "inner", name: "outer-inner" }
    );

    try {
      await outerDelivery.start();
      await innerDelivery.start();

      await inner.tasks.create({ title: "Compact before retry" });
      innerDelivery.wake();
      await innerDelivery.idle();
      await outerDelivery.idle();

      expect(innerAttempts, "first attempt threw after propagate").toBe(1);
      expect(outerSeen, "outer received first propagation").toEqual([
        "Compact before retry",
      ]);

      clock.advance(2000);
      await outerDelivery.idle();

      expect(
        await outer.records.log.read({
          after: 0,
          from: "inner",
          source: "tasks",
        }),
        "outer propagated row compacted"
      ).toEqual([]);
      expect(await outer.records.log.head(), "outer head is 1").toBe(1);

      innerDelivery.wake();
      await innerDelivery.idle();
      await outerDelivery.idle();

      expect(innerAttempts, "inner retried after outer compaction").toBe(2);
      expect(
        propagateResults.map((result) =>
          result.propagated ? [result.deduplicated, result.position] : null
        ),
        "post-compaction retry deduplicated at original position 1"
      ).toEqual([
        [false, 1],
        [true, 1],
      ]);
      expect(
        await outer.records.log.head(),
        "outer head did not advance on duplicate"
      ).toBe(1);
      expect(
        await outer.records.log.read({
          after: 0,
          from: "inner",
          source: "tasks",
        }),
        "no duplicate row appended to outer log"
      ).toEqual([]);
      expect(outerSeen, "outer observer was not called twice").toEqual([
        "Compact before retry",
      ]);
    } finally {
      unwatchOrbits();
      unwatchOuterRecords();
      await innerDelivery.stop();
      await outerDelivery.stop();
    }
  });

  it("prunes expired rows in an unhosted outer workspace when a new propagated fact is appended", async () => {
    const base = world.scratchDir("marbles-prune-on-append-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "repo");

    const outer = await world.createWorkspace(outerRoot);
    const inner = await world.createWorkspace(innerRoot);

    const clock = new ManualClock(1_000_000);
    const initialOuter = new Delivery({
      clock,
      orbits: world.orbits,
      print: () => undefined,
      records: outer.records,
      workspace: workspaceOf(outer.id, outer.root),
    });
    initialOuter.observe(TASKS, () => undefined, {
      from: "inner",
      name: "outer-inbox",
    });
    await initialOuter.start();
    await initialOuter.stop();

    const innerDelivery = new Delivery({
      clock,
      orbits: world.orbits,
      print: () => undefined,
      records: inner.records,
      workspace: workspaceOf(inner.id, inner.root),
    });
    const results: PropagateResult[] = [];
    innerDelivery.observe(
      TASKS,
      async (_fact, context) => {
        results.push(await context.propagate());
      },
      { name: "inner-up" }
    );

    try {
      await innerDelivery.start();

      await inner.tasks.create({ title: "Old fact" });
      innerDelivery.wake();
      await innerDelivery.idle();

      clock.advance(24 * 60 * 60 * 1000);
      await inner.tasks.create({ title: "Within retention" });
      innerDelivery.wake();
      await innerDelivery.idle();

      expect(
        (
          await outer.records.log.read({
            after: 0,
            from: "inner",
            source: "tasks",
          })
        ).map((change) => change.position),
        "rows within retention stay retained"
      ).toEqual([1, 2]);

      clock.advance(CHANGE_RETENTION_MS + 1000);
      await inner.tasks.create({ title: "Fresh fact" });
      innerDelivery.wake();
      await innerDelivery.idle();

      const remaining = await outer.records.log.read({
        after: 0,
        from: "inner",
        source: "tasks",
      });
      expect(
        remaining.map((change) => change.position),
        "expired rows pruned when fresh fact appended"
      ).toEqual([3]);
      expect(await outer.records.log.head(), "outer head is 3").toBe(3);

      const resumedSeen: string[] = [];
      const resumedOuter = new Delivery({
        clock,
        orbits: world.orbits,
        print: () => undefined,
        records: outer.records,
        workspace: workspaceOf(outer.id, outer.root),
      });
      resumedOuter.observe(
        TASKS,
        (fact) => {
          resumedSeen.push(firstTitle(fact));
        },
        { from: "inner", name: "outer-inbox" }
      );
      await resumedOuter.start();
      try {
        resumedOuter.wake();
        await resumedOuter.idle();
        expect(resumedSeen, "resumed outer receives fresh fact").toEqual([
          "Fresh fact",
        ]);
        expect(
          (await outer.records.log.observers())[0]?.missed,
          "resumed outer records missed range for pruned rows"
        ).toEqual({ from: 1, through: 2 });
      } finally {
        await resumedOuter.stop();
      }
    } finally {
      await innerDelivery.stop();
    }
  });
});

describe("propagation dedupe key cleanup guard", () => {
  const cleanupDirs: string[] = [];

  function scratch(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanupDirs.push(dir);
    return realpathSync(dir);
  }

  afterEach(() => {
    for (const dir of cleanupDirs.splice(0)) {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("retains dedupe keys while an origin or intermediate row survives and prunes them once all source copies compact", async () => {
    const stateRoot = scratch("marbles-dedupe-prune-state-");
    const base = scratch("marbles-dedupe-prune-code-");
    const orgRoot = makeDir(base, "org");
    const teamRoot = makeDir(orgRoot, "team");
    const appRoot = makeDir(teamRoot, "app");

    const opened = await initializeDatabase(stateDatabase(stateRoot));
    const registry = new WorkspaceRegistry({
      acceptWorkspace: (id) => insideState(stateRoot, id),
      database: opened.database,
    });
    const orbits = new DatabaseOrbits({
      acceptWorkspace: (id) => insideState(stateRoot, id),
      database: opened.database,
    });

    const orgWs = workspaceState(stateRoot, orgRoot);
    const teamWs = workspaceState(stateRoot, teamRoot);
    const appWs = workspaceState(stateRoot, appRoot);
    await registry.touch(orgWs, null, { hosted: true });
    await registry.touch(teamWs, null, { hosted: true });
    await registry.touch(appWs, null, { hosted: true });

    const orgRecords = new DatabaseWorkspaceRecords({
      database: opened.database,
      liveness: NODE_OWNER_LIVENESS,
      scope: orgWs.id,
    });
    const teamRecords = new DatabaseWorkspaceRecords({
      database: opened.database,
      liveness: NODE_OWNER_LIVENESS,
      scope: teamWs.id,
    });
    const appRecords = new DatabaseWorkspaceRecords({
      database: opened.database,
      liveness: NODE_OWNER_LIVENESS,
      scope: appWs.id,
    });

    const clock = new ManualClock(Date.now());
    const orgDelivery = new Delivery({
      clock,
      orbits,
      print: () => undefined,
      records: orgRecords,
      retention: 1000,
      workspace: workspaceOf(orgWs.id, orgWs.root),
    });
    const teamDelivery = new Delivery({
      clock,
      orbits,
      print: () => undefined,
      records: teamRecords,
      retention: 60_000,
      workspace: workspaceOf(teamWs.id, teamWs.root),
    });
    const appDelivery = new Delivery({
      clock,
      orbits,
      print: () => undefined,
      records: appRecords,
      retention: 10_000,
      workspace: workspaceOf(appWs.id, appWs.root),
    });

    const unwatchTeam = orbits.watch(teamWs.id, () => teamDelivery.wake());
    const unwatchOrg = orbits.watch(orgWs.id, () => orgDelivery.wake());
    const appTasks = new Tasks({ store: appRecords.taskStore });

    appDelivery.observe(
      TASKS,
      async (_fact, context) => {
        await context.propagate();
      },
      { name: "app-up" }
    );
    teamDelivery.observe(
      TASKS,
      async (_fact, context) => {
        await context.propagate();
      },
      { from: "inner", name: "team-relay" }
    );
    orgDelivery.observe(TASKS, () => undefined, {
      from: "inner",
      name: "org-sink",
    });

    try {
      await orgDelivery.start();
      await teamDelivery.start();
      await appDelivery.start();

      await appTasks.create({ title: "Chain fact" });
      appDelivery.wake();
      await appDelivery.idle();
      await teamDelivery.idle();
      await orgDelivery.idle();

      expect(
        (await opened.database.select().from(marblesPropagations)).map(
          (row) => [row.scope, row.originScope, row.originPosition]
        ),
        "both team and org recorded dedupe keys"
      ).toEqual(
        expect.arrayContaining([
          [teamWs.id, appWs.id, 1],
          [orgWs.id, appWs.id, 1],
        ])
      );

      clock.advance(2000);
      await orgDelivery.idle();
      expect(
        await orgRecords.log.read({ after: 0, from: "inner", source: "tasks" }),
        "org row compacted"
      ).toEqual([]);
      expect(
        await opened.database.select().from(marblesPropagations),
        "both keys retained while app and team still hold the fact"
      ).toHaveLength(2);

      clock.advance(10_000);
      await appDelivery.idle();
      expect(
        await appRecords.log.read({ after: 0, source: "tasks" }),
        "app origin row compacted"
      ).toEqual([]);
      expect(
        (await opened.database.select().from(marblesPropagations)).map(
          (row) => [row.scope, row.originScope, row.originPosition]
        ),
        "team key pruned while org key stays while team still retains its copy"
      ).toEqual([[orgWs.id, appWs.id, 1]]);

      clock.advance(60_000);
      await teamDelivery.idle();
      expect(
        await teamRecords.log.read({
          after: 0,
          from: "inner",
          source: "tasks",
        }),
        "team intermediate row compacted"
      ).toEqual([]);
      expect(
        await opened.database.select().from(marblesPropagations),
        "org key pruned once team copy compacted"
      ).toEqual([]);
    } finally {
      unwatchOrg();
      unwatchTeam();
      await appDelivery.stop();
      await teamDelivery.stop();
      await orgDelivery.stop();
      await Promise.all([
        appRecords.close(),
        teamRecords.close(),
        orgRecords.close(),
      ]);
      opened.close();
    }
  });
});

describe("in-process outer orbit wake guard", () => {
  it("wakes an in-process outer Delivery immediately on DatabaseOrbits propagation without advancing the poll timer", async () => {
    const world = await createDatabaseOrbitWorld();
    try {
      const base = world.scratchDir("marbles-orbit-wake-");
      const outerRoot = makeDir(base, "code");
      const innerRoot = makeDir(outerRoot, "repo");

      const outer = await world.createWorkspace(outerRoot);
      const inner = await world.createWorkspace(innerRoot);

      const clock = new ManualClock();
      const outerDelivery = new Delivery({
        clock,
        orbits: world.orbits,
        print: () => undefined,
        records: outer.records,
        workspace: workspaceOf(outer.id, outer.root),
      });
      const innerDelivery = new Delivery({
        clock,
        orbits: world.orbits,
        print: () => undefined,
        records: inner.records,
        workspace: workspaceOf(inner.id, inner.root),
      });

      const received: string[] = [];
      innerDelivery.observe(
        TASKS,
        async (_fact, context) => {
          await context.propagate();
        },
        { name: "inner-up" }
      );
      outerDelivery.observe(
        TASKS,
        (fact) => {
          received.push(firstTitle(fact));
        },
        { from: "inner", name: "outer-down" }
      );

      const unwatch =
        world.orbits.watch?.(outer.id, () => outerDelivery.wake()) ??
        (() => undefined);

      try {
        await outerDelivery.start();
        await innerDelivery.start();

        await inner.tasks.create({ title: "Immediate wake" });
        innerDelivery.wake();
        await innerDelivery.idle();
        await outerDelivery.idle();

        expect(
          received,
          "outer delivered before any poll interval elapsed"
        ).toEqual(["Immediate wake"]);
      } finally {
        unwatch();
        await innerDelivery.stop();
        await outerDelivery.stop();
      }
    } finally {
      await world.close();
    }
  });
});
