import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Tasks } from "@foundry/tasks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Catalog } from "~/authoring/catalog";
import { createEngine } from "~/create";
import { initializeDatabase } from "~/database/open";
import { DatabaseOrbits } from "~/database/orbits";
import { marblesChanges } from "~/database/tables";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import { WorkspaceRegistry } from "~/database/workspaces";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import { stateDatabase } from "~/layout";
import { Delivery } from "~/lib/events";
import type { PropagateResult } from "~/lib/events/orbit";
import {
  ancestorRootsOf,
  MemoryOrbits,
  outerOrbitOf,
  workspaceOf,
} from "~/lib/events/orbit";
import type { WorkspaceRecords } from "~/lib/events/records";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import { TASKS } from "~/lib/events/source";
import { insideState, workspaceState } from "~/state/workspace";
import { HostedWorkspaces } from "~/workspace/hosted";
import { ManualClock } from "../helpers/clock";
import type { ReceivedFact } from "../helpers/orbits";
import {
  createDatabaseOrbitWorld,
  createMemoryOrbitWorld,
  firstTitle,
  makeDir,
  snapshotContext,
  writeOrbitModule,
} from "../helpers/orbits";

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
        fromPosition: 1,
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
        fromPosition: 1,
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

  it("normalizes Windows drive and UNC roots case-insensitively in ancestorRootsOf and outerOrbitOf while keeping POSIX case-sensitive", () => {
    expect(
      ancestorRootsOf("C:\\Users\\Me\\Code\\Repo"),
      "Windows drive ancestors are lowercased"
    ).toEqual({
      kind: "windows",
      roots: ["c:/users/me/code", "c:/users/me", "c:/users", "c:/", "c:"],
    });
    expect(
      ancestorRootsOf("\\\\Server\\Share\\Code\\Repo"),
      "UNC ancestors are lowercased"
    ).toEqual({
      kind: "windows",
      roots: ["//server/share/code", "//server/share", "//server", "//"],
    });
    expect(
      ancestorRootsOf("/Users/Me/Code/Repo"),
      "POSIX ancestors stay case-sensitive"
    ).toEqual({
      kind: "posix",
      roots: ["/Users/Me/Code", "/Users/Me", "/Users", "/"],
    });

    expect(
      outerOrbitOf(workspaceOf("win-child", "C:\\Users\\Me\\Code\\Repo"), [
        workspaceOf("win-parent", "C:\\Users\\Me\\Code"),
      ]),
      "mixed-case Windows drive parent preserves stored root"
    ).toEqual(workspaceOf("win-parent", "C:\\Users\\Me\\Code"));

    expect(
      outerOrbitOf(workspaceOf("win-child", "c:/users/me/code/repo"), [
        workspaceOf("win-parent", "C:\\USERS\\ME\\CODE"),
      ]),
      "different-case Windows drive parent matches and preserves stored root"
    ).toEqual(workspaceOf("win-parent", "C:\\USERS\\ME\\CODE"));

    expect(
      outerOrbitOf(workspaceOf("unc-child", "\\\\server\\SHARE\\Org\\Repo"), [
        workspaceOf("unc-parent", "\\\\Server\\Share\\Org\\"),
      ]),
      "different-case UNC parent with trailing separator matches and preserves stored root"
    ).toEqual(workspaceOf("unc-parent", "\\\\Server\\Share\\Org\\"));

    expect(
      outerOrbitOf(workspaceOf("posix-child", "/users/me/code/repo"), [
        workspaceOf("posix-parent", "/Users/Me/Code"),
      ]),
      "POSIX roots stay case-sensitive"
    ).toBeUndefined();

    expect(
      outerOrbitOf(workspaceOf("posix-child", "/Users/Me/Code/Repo"), [
        workspaceOf("posix-parent", "/Users/Me/Code/"),
      ]),
      "POSIX parent with trailing separator matches and preserves stored root"
    ).toEqual(workspaceOf("posix-parent", "/Users/Me/Code/"));
  });

  it("matches mixed-case Windows drive, UNC, and trailing-separator roots in DatabaseOrbits while preserving original stored roots", async () => {
    const stateRoot = scratch("marbles-win-orbits-state-");
    const opened = await initializeDatabase(stateDatabase(stateRoot));
    const registry = new WorkspaceRegistry({ database: opened.database });
    const orbits = new DatabaseOrbits({ database: opened.database });
    const clock = new ManualClock(1_000_000);
    const deliveries: Delivery[] = [];
    const recordSets: DatabaseWorkspaceRecords[] = [];

    const makeRecords = (scope: string) => {
      const records = new DatabaseWorkspaceRecords({
        database: opened.database,
        liveness: NODE_OWNER_LIVENESS,
        scope,
      });
      recordSets.push(records);
      return records;
    };

    const cases = [
      {
        childId: "win-mixed-child",
        childRoot: "C:\\Users\\Me\\Code\\Repo",
        label: "mixed-case drive root and child",
        parentId: "win-mixed-parent",
        parentRoot: "C:\\Users\\Me\\Code",
      },
      {
        childId: "win-case-child",
        childRoot: "d:\\users\\team\\app\\service",
        label: "different casing between drive parent and child",
        parentId: "win-case-parent",
        parentRoot: "D:\\USERS\\TEAM\\APP",
      },
      {
        childId: "unc-child",
        childRoot: "\\\\server\\SHARE\\Org\\Repo",
        label: "UNC parent and child",
        parentId: "unc-parent",
        parentRoot: "\\\\Server\\Share\\Org",
      },
      {
        childId: "win-trailing-child",
        childRoot: "E:\\Work\\Team\\Pkg",
        label: "Windows stored root with trailing separator",
        parentId: "win-trailing-parent",
        parentRoot: "E:\\Work\\Team\\",
      },
      {
        childId: "posix-trailing-child",
        childRoot: "/srv/Team/App",
        label: "POSIX stored root with trailing separator",
        parentId: "posix-trailing-parent",
        parentRoot: "/srv/Team/",
      },
    ];

    try {
      for (const entry of cases) {
        await registry.touch(
          {
            dir: join(stateRoot, entry.parentId),
            id: entry.parentId,
            root: entry.parentRoot,
          },
          null,
          { hosted: true }
        );
        await registry.touch(
          {
            dir: join(stateRoot, entry.childId),
            id: entry.childId,
            root: entry.childRoot,
          },
          null,
          { hosted: true }
        );

        const outerRecords = makeRecords(entry.parentId);
        const innerRecords = makeRecords(entry.childId);
        const outerDelivery = new Delivery({
          clock,
          orbits,
          print: () => undefined,
          records: outerRecords,
          workspace: workspaceOf(entry.parentId, entry.parentRoot),
        });
        const innerDelivery = new Delivery({
          clock,
          orbits,
          print: () => undefined,
          records: innerRecords,
          workspace: workspaceOf(entry.childId, entry.childRoot),
        });
        deliveries.push(outerDelivery, innerDelivery);

        const propagated: PropagateResult[] = [];
        const outerReceived: ReceivedFact[] = [];
        outerDelivery.observe(
          TASKS,
          (fact, context) => {
            outerReceived.push({
              context: snapshotContext(context),
              title: firstTitle(fact),
            });
          },
          { from: "inner", name: "outer-inbox" }
        );
        innerDelivery.observe(
          TASKS,
          async (_fact, context) => {
            propagated.push(await context.propagate());
          },
          { name: "inner-up" }
        );

        await outerDelivery.start();
        await innerDelivery.start();

        const innerTasks = new Tasks({ store: innerRecords.taskStore });
        await innerTasks.create({ title: entry.label });
        innerDelivery.wake();
        await innerDelivery.idle();
        outerDelivery.wake();
        await outerDelivery.idle();

        expect(
          propagated[0],
          `${entry.label}: target preserves stored root`
        ).toEqual({
          deduplicated: false,
          position: 1,
          propagated: true,
          target: workspaceOf(entry.parentId, entry.parentRoot),
        });
        expect(
          outerReceived[0]?.context.workspace,
          `${entry.label}: handler context preserves original child root`
        ).toEqual(workspaceOf(entry.childId, entry.childRoot));
      }

      await registry.touch(
        {
          dir: join(stateRoot, "posix-case-parent"),
          id: "posix-case-parent",
          root: "/Posix/Code",
        },
        null,
        { hosted: true }
      );
      await registry.touch(
        {
          dir: join(stateRoot, "posix-case-child"),
          id: "posix-case-child",
          root: "/posix/code/repo",
        },
        null,
        { hosted: true }
      );
      const posixOuterRecords = makeRecords("posix-case-parent");
      const posixInnerRecords = makeRecords("posix-case-child");
      await posixOuterRecords.log.declare(
        { name: "posix-outer", source: "tasks" },
        clock.now(),
        "inner"
      );
      const posixInnerDelivery = new Delivery({
        clock,
        orbits,
        print: () => undefined,
        records: posixInnerRecords,
        workspace: workspaceOf("posix-case-child", "/posix/code/repo"),
      });
      deliveries.push(posixInnerDelivery);
      const posixMismatch: PropagateResult[] = [];
      posixInnerDelivery.observe(
        TASKS,
        async (_fact, context) => {
          posixMismatch.push(await context.propagate());
        },
        { name: "posix-up" }
      );
      await posixInnerDelivery.start();
      const posixTasks = new Tasks({ store: posixInnerRecords.taskStore });
      await posixTasks.create({ title: "Case mismatch" });
      posixInnerDelivery.wake();
      await posixInnerDelivery.idle();

      expect(
        posixMismatch[0],
        "POSIX different casing finds no outer orbit"
      ).toEqual({
        propagated: false,
        reason: "no-outer-orbit",
      });
    } finally {
      await Promise.all(deliveries.map((delivery) => delivery.stop()));
      await Promise.all(recordSets.map((records) => records.close()));
      opened.close();
    }
  });

  it("refuses DatabaseOrbits paired with in-memory records in createEngine", async () => {
    const stateRoot = scratch("marbles-mismatch-state-");
    const root = scratch("marbles-mismatch-root-");
    const opened = await initializeDatabase(stateDatabase(stateRoot));
    const orbits = new DatabaseOrbits({ database: opened.database });
    try {
      expect(() =>
        createEngine({
          catalog: new Catalog(),
          orbits,
          print: () => undefined,
          root,
          workspaceId: "ws-memory-no-db",
        })
      ).toThrow("DatabaseOrbits requires database-backed records");

      expect(() =>
        createEngine({
          catalog: new Catalog(),
          database: opened.database,
          orbits,
          print: () => undefined,
          root,
          stores: { records: new MemoryWorkspaceRecords() },
          workspaceId: "ws-memory-override",
        })
      ).toThrow("DatabaseOrbits requires database-backed records");
    } finally {
      opened.close();
    }
  });

  it("omits assembled database orbits when custom records are supplied without orbits, and honours explicit records and orbits", async () => {
    const stateRoot = scratch("marbles-custom-records-state-");
    const base = scratch("marbles-custom-records-code-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "repo");
    const outerWs = workspaceState(stateRoot, outerRoot);
    const innerWs = workspaceState(stateRoot, innerRoot);
    const opened = await initializeDatabase(stateDatabase(stateRoot));
    const registry = new WorkspaceRegistry({
      acceptWorkspace: (id) => insideState(stateRoot, id),
      database: opened.database,
    });
    const outerDbRecords = new DatabaseWorkspaceRecords({
      database: opened.database,
      liveness: NODE_OWNER_LIVENESS,
      scope: outerWs.id,
    });

    const wrapRecords = (inner: MemoryWorkspaceRecords): WorkspaceRecords => ({
      claimDelivery: () => inner.claimDelivery(),
      close: () => inner.close(),
      log: inner.log,
      releaseDelivery: () => inner.releaseDelivery(),
      taskStore: inner.taskStore,
      watch: (listener) => inner.watch(listener),
    });

    try {
      await registry.touch(outerWs, null, { hosted: true });
      await registry.touch(innerWs, null, { hosted: true });
      await outerDbRecords.log.declare(
        { name: "outer-db-listener", source: "tasks" },
        Date.now(),
        "inner"
      );

      const dbCustomInner = new MemoryWorkspaceRecords({
        workspaceId: innerWs.id,
      });
      const dbCustomRecords = wrapRecords(dbCustomInner);
      expect(
        dbCustomRecords instanceof MemoryWorkspaceRecords,
        "custom records adapter is not MemoryWorkspaceRecords"
      ).toBe(false);

      const engineWithDatabase = createEngine({
        catalog: new Catalog(),
        database: opened.database,
        print: () => undefined,
        root: innerWs.root,
        stateRoot,
        stores: { records: dbCustomRecords },
        workspaceId: innerWs.id,
      });
      try {
        const dbResults: PropagateResult[] = [];
        engineWithDatabase.observe(
          TASKS,
          async (_fact, context) => {
            dbResults.push(await context.propagate());
          },
          { name: "custom-db-up" }
        );
        await engineWithDatabase.start();
        const tasks = new Tasks({ store: engineWithDatabase.taskStore });
        await tasks.create({ title: "Custom records with database" });
        await vi.waitFor(() => expect(dbResults).toHaveLength(1));

        expect(
          dbResults[0],
          "custom records with supplied database gets no assembled orbits"
        ).toEqual({
          propagated: false,
          reason: "no-outer-orbit",
        });
        expect(
          await opened.database.select().from(marblesChanges),
          "nothing written to database change log"
        ).toEqual([]);
      } finally {
        await engineWithDatabase.dispose();
      }

      const stateCustomInner = new MemoryWorkspaceRecords({
        workspaceId: innerWs.id,
      });
      const stateCustomRecords = wrapRecords(stateCustomInner);
      const engineWithStateDir = createEngine({
        catalog: new Catalog(),
        print: () => undefined,
        root: innerWs.root,
        stateDir: innerWs.dir,
        stateRoot,
        stores: { records: stateCustomRecords },
        workspaceId: innerWs.id,
      });
      try {
        const stateResults: PropagateResult[] = [];
        engineWithStateDir.observe(
          TASKS,
          async (_fact, context) => {
            stateResults.push(await context.propagate());
          },
          { name: "custom-state-up" }
        );
        await engineWithStateDir.start();
        const tasks = new Tasks({ store: engineWithStateDir.taskStore });
        await tasks.create({ title: "Custom records with stateDir" });
        await vi.waitFor(() => expect(stateResults).toHaveLength(1));

        expect(
          stateResults[0],
          "custom records with stateDir gets no assembled orbits"
        ).toEqual({
          propagated: false,
          reason: "no-outer-orbit",
        });
        expect(
          await opened.database.select().from(marblesChanges),
          "nothing written to database change log for stateDir override"
        ).toEqual([]);
      } finally {
        await engineWithStateDir.dispose();
      }

      const pairedOuter = new MemoryWorkspaceRecords({
        workspaceId: outerWs.id,
      });
      const pairedInner = new MemoryWorkspaceRecords({
        workspaceId: innerWs.id,
      });
      const customOrbits = new MemoryOrbits();
      customOrbits.register(
        { id: outerWs.id, root: outerWs.root },
        pairedOuter.log
      );
      customOrbits.register(
        { id: innerWs.id, root: innerWs.root },
        pairedInner.log
      );
      await pairedOuter.log.declare(
        { name: "paired-outer", source: "tasks" },
        Date.now(),
        "inner"
      );
      const pairedEngine = createEngine({
        catalog: new Catalog(),
        database: opened.database,
        orbits: customOrbits,
        print: () => undefined,
        root: innerWs.root,
        stateDir: innerWs.dir,
        stateRoot,
        stores: { records: wrapRecords(pairedInner) },
        workspaceId: innerWs.id,
      });
      try {
        const pairedResults: PropagateResult[] = [];
        pairedEngine.observe(
          TASKS,
          async (_fact, context) => {
            pairedResults.push(await context.propagate());
          },
          { name: "paired-up" }
        );
        await pairedEngine.start();
        const tasks = new Tasks({ store: pairedEngine.taskStore });
        await tasks.create({ title: "Paired custom records and orbits" });
        await vi.waitFor(() => expect(pairedResults).toHaveLength(1));

        expect(
          pairedResults[0],
          "explicit records and orbits pairing is honoured"
        ).toEqual({
          deduplicated: false,
          position: 1,
          propagated: true,
          target: workspaceOf(outerWs.id, outerWs.root),
        });
        expect(
          await opened.database.select().from(marblesChanges),
          "paired custom orbits never writes to database change log"
        ).toEqual([]);
      } finally {
        await pairedEngine.dispose();
        await pairedOuter.close();
      }
    } finally {
      await outerDbRecords.close();
      opened.close();
    }
  });
});
