import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Catalog } from "~/authoring/catalog";
import { createEngine } from "~/create";
import { initializeDatabase } from "~/database/open";
import { DatabaseOrbits } from "~/database/orbits";
import { stateDatabase } from "~/layout";
import type { PropagateResult } from "~/lib/events/orbit";
import { MemoryOrbits, workspaceOf } from "~/lib/events/orbit";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import { TASKS } from "~/lib/events/source";
import { insideState } from "~/state/workspace";
import { HostedWorkspaces } from "~/workspace/hosted";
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
});
