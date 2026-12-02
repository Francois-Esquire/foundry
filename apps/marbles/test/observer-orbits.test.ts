import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Tasks } from "@foundry/tasks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Catalog } from "~/authoring/catalog";
import { observe } from "~/authoring/observe";
import { tasks as authoringTasks } from "~/authoring/tasks";
import type { Engine } from "~/lib/engine";
import { Delivery } from "~/lib/events";
import type { PropagateResult } from "~/lib/events/orbit";
import { workspaceOf } from "~/lib/events/orbit";
import { RUNS, TASKS } from "~/lib/events/source";
import { HostedWorkspaces } from "~/workspace/hosted";
import { testEngine } from "./helpers/engine";
import type { OrbitWorld, ReceivedFact } from "./helpers/orbits";
import {
  createDatabaseOrbitWorld,
  createMemoryOrbitWorld,
  firstTitle,
  makeDir,
  snapshotContext,
  writeOrbitModule,
} from "./helpers/orbits";

function readJsonLines(file: string): unknown[] {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe("local observer context", () => {
  let root: string;
  let engine: Engine;
  let tasks: Tasks;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "marbles-standalone-")));
    engine = testEngine({
      print: () => undefined,
      root,
      workspaceId: "standalone-id",
    });
    tasks = new Tasks({ store: engine.taskStore });
  });

  afterEach(async () => {
    await engine.dispose();
    rmSync(root, { force: true, recursive: true });
  });

  it("delivers local envelope metadata, keeps propagation a no-op without an outer orbit, and never delivers local facts as propagated", async () => {
    const received: ReceivedFact[] = [];
    const innerOnly: ReceivedFact[] = [];
    const allOrigins: ReceivedFact[] = [];
    const results: PropagateResult[] = [];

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
    engine.observe(
      TASKS,
      (fact, context) => {
        innerOnly.push({
          context: snapshotContext(context),
          title: firstTitle(fact),
        });
      },
      { from: "inner", name: "inner-only" }
    );
    engine.observe(
      TASKS,
      (fact, context) => {
        allOrigins.push({
          context: snapshotContext(context),
          title: firstTitle(fact),
        });
      },
      { from: "all", name: "all-origins" }
    );
    await engine.start();

    await tasks.create({ title: "Solo task" });

    await vi.waitFor(() => expect(received).toHaveLength(1));
    await vi.waitFor(() => expect(allOrigins).toHaveLength(1));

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
    expect(innerOnly, "inner-only skips local fact").toEqual([]);
    expect(allOrigins[0]?.context.propagated, "all sees local as local").toBe(
      false
    );
  });
});

describe.each([
  { create: createDatabaseOrbitWorld, label: "sqlite" },
  { create: createMemoryOrbitWorld, label: "memory" },
])("observer orbits ($label)", ({ create }) => {
  let world: OrbitWorld;

  beforeEach(async () => {
    world = await create();
  });

  afterEach(async () => {
    await world.close();
  });

  it("propagates a fact to the outer orbit, delivers only to opted-in observers, and isolates prefix siblings", async () => {
    const base = world.scratchDir("marbles-orbit-tree-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "repo");
    const siblingRoot = makeDir(base, "code-sibling", "other");

    const outer = await world.createWorkspace(outerRoot);
    const inner = await world.createWorkspace(innerRoot);
    const sibling = await world.createWorkspace(siblingRoot);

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
      "inner-only observer receives propagated fact"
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
    expect(outerDefault, "default observer skips propagated fact").toEqual([]);

    await outer.tasks.create({ title: "Outer local task" });
    await vi.waitFor(() => expect(outerDefault).toHaveLength(1));
    await vi.waitFor(() => expect(outerAll).toHaveLength(2));

    expect(outerDefault[0], "default observer receives local task").toEqual({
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
    expect(outerInnerOnly, "inner-only observer skips local task").toHaveLength(
      1
    );
    expect(
      outerAll.map((entry) => [
        entry.title,
        entry.context.propagated,
        entry.context.workspace.id,
      ]),
      "all-origins observer receives both in log order"
    ).toEqual([
      ["Inner task", true, inner.id],
      ["Outer local task", false, outer.id],
    ]);

    await sibling.tasks.create({ title: "Sibling task" });
    await vi.waitFor(() => expect(siblingResults).toHaveLength(1));
    expect(siblingResults[0], "prefix-only sibling has no outer orbit").toEqual(
      {
        propagated: false,
        reason: "no-outer-orbit",
      }
    );
  });

  it("propagates one orbit at a time across three nested workspaces, preserving origin", async () => {
    const base = world.scratchDir("marbles-three-orbits-");
    const outerRoot = makeDir(base, "org");
    const middleRoot = makeDir(outerRoot, "team");
    const innerRoot = makeDir(middleRoot, "service");

    const outer = await world.createWorkspace(outerRoot);
    const middle = await world.createWorkspace(middleRoot);
    const inner = await world.createWorkspace(innerRoot);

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
    expect(outerReceived, "outer stays silent until middle propagates").toEqual(
      []
    );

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
  });

  it("delivers a fact once to the outer orbit when multiple inner observers propagate it", async () => {
    const base = world.scratchDir("marbles-multi-forward-");
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "repo");

    const outer = await world.createWorkspace(outerRoot);
    const inner = await world.createWorkspace(innerRoot);

    const results: PropagateResult[] = [];
    const outerSeen: string[] = [];

    inner.engine.observe(
      TASKS,
      async (_fact, context) => {
        results.push(await context.propagate());
      },
      { name: "first-forwarder" }
    );
    inner.engine.observe(
      TASKS,
      async (_fact, context) => {
        results.push(await context.propagate());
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

    await Promise.all([outer.engine.start(), inner.engine.start()]);
    await inner.tasks.create({ title: "Shared fact" });

    await vi.waitFor(() => expect(results).toHaveLength(2));
    await vi.waitFor(() => expect(outerSeen).toEqual(["Shared fact"]));

    expect(
      results.filter((item) => item.propagated && !item.deduplicated),
      "one write appended the outer row"
    ).toHaveLength(1);
    expect(
      results.filter((item) => item.propagated && item.deduplicated),
      "second observer deduplicated"
    ).toHaveLength(1);
    expect(await outer.records.log.head(), "outer log advanced once").toBe(1);
  });

  it("returns no-listener and appends nothing when the nearest outer workspace has no opted-in listener for that source, without skipping to a farther ancestor", async () => {
    const base = world.scratchDir("marbles-no-listener-");
    const orgRoot = makeDir(base, "org");
    const teamRoot = makeDir(orgRoot, "team");
    const appRoot = makeDir(teamRoot, "app");

    const org = await world.createWorkspace(orgRoot);
    const team = await world.createWorkspace(teamRoot);
    const app = await world.createWorkspace(appRoot);

    const appResults: PropagateResult[] = [];
    const orgSeen: string[] = [];
    const teamLocalSeen: string[] = [];

    org.engine.observe(
      TASKS,
      (fact) => {
        orgSeen.push(firstTitle(fact));
      },
      { from: "inner", name: "org-inner" }
    );
    app.engine.observe(
      TASKS,
      async (_fact, context) => {
        appResults.push(await context.propagate());
      },
      { name: "app-up" }
    );

    await Promise.all([org.engine.start(), app.engine.start()]);

    await app.tasks.create({ title: "While team never started" });
    await vi.waitFor(() => expect(appResults).toHaveLength(1));

    expect(appResults[0], "never-started outer returns no-listener").toEqual({
      propagated: false,
      reason: "no-listener",
    });
    expect(await team.records.log.head(), "team log untouched").toBe(0);
    expect(await org.records.log.head(), "org not skipped to").toBe(0);
    expect(orgSeen, "org receives nothing").toEqual([]);

    team.engine.observe(
      TASKS,
      (fact) => {
        teamLocalSeen.push(firstTitle(fact));
      },
      { name: "team-local-only" }
    );
    team.engine.observe(RUNS, () => undefined, {
      from: "inner",
      name: "team-runs-inner",
    });
    await team.engine.start();

    await app.tasks.create({
      title: "While team has only local task observer",
    });
    await vi.waitFor(() => expect(appResults).toHaveLength(2));

    expect(
      appResults[1],
      "local-only observer and other-source inner observer still return no-listener"
    ).toEqual({
      propagated: false,
      reason: "no-listener",
    });
    expect(await team.records.log.head(), "team log still empty").toBe(0);
    expect(
      await team.records.log.read({ after: 0, from: "inner", source: "tasks" }),
      "nothing appended to team"
    ).toEqual([]);
    expect(teamLocalSeen, "local-only team observer received nothing").toEqual(
      []
    );
    expect(orgSeen, "org still receives nothing").toEqual([]);

    const optedRoot = makeDir(base, "opted");
    const optedInnerRoot = makeDir(optedRoot, "repo");
    const optedOuter = await world.createWorkspace(optedRoot);
    const optedInner = await world.createWorkspace(optedInnerRoot);

    const optedResults: PropagateResult[] = [];
    const optedSeen: string[] = [];
    const outerDelivery = new Delivery({
      orbits: world.orbits,
      print: () => undefined,
      records: optedOuter.records,
      workspace: workspaceOf(optedOuter.id, optedOuter.root),
    });
    const innerDelivery = new Delivery({
      orbits: world.orbits,
      print: () => undefined,
      records: optedInner.records,
      workspace: workspaceOf(optedInner.id, optedInner.root),
    });
    const unwatchOuter =
      world.orbits.watch?.(optedOuter.id, () => outerDelivery.wake()) ??
      (() => undefined);
    const unwatchOuterRecords = optedOuter.records.watch(() =>
      outerDelivery.wake()
    );
    const unwatchInnerRecords = optedInner.records.watch(() =>
      innerDelivery.wake()
    );

    outerDelivery.observe(
      TASKS,
      (fact) => {
        optedSeen.push(firstTitle(fact));
      },
      { from: "inner", name: "opted-inner" }
    );
    innerDelivery.observe(
      TASKS,
      async (_fact, context) => {
        optedResults.push(await context.propagate());
      },
      { name: "opted-up" }
    );

    try {
      await outerDelivery.start();
      await innerDelivery.start();

      expect(
        optedSeen,
        "first-time inner observer starts at head with no backlog"
      ).toEqual([]);

      await optedInner.tasks.create({ title: "Listener present" });
      await vi.waitFor(() => expect(optedSeen).toEqual(["Listener present"]));
      expect(optedResults[0], "listener present appends").toEqual({
        deduplicated: false,
        position: 1,
        propagated: true,
        target: workspaceOf(optedOuter.id, optedOuter.root),
      });

      await outerDelivery.stop();

      const optedOutOuter = new Delivery({
        orbits: world.orbits,
        print: () => undefined,
        records: optedOuter.records,
        workspace: workspaceOf(optedOuter.id, optedOuter.root),
      });
      optedOutOuter.observe(TASKS, () => undefined, {
        from: "local",
        name: "opted-inner",
      });
      await optedOutOuter.start();
      try {
        await optedInner.tasks.create({ title: "After opt-out" });
        await vi.waitFor(() => expect(optedResults).toHaveLength(2));
        expect(
          optedResults[1],
          "switching observer back to local returns no-listener"
        ).toEqual({
          propagated: false,
          reason: "no-listener",
        });
        expect(await optedOuter.records.log.head(), "head stayed at 1").toBe(1);
      } finally {
        await optedOutOuter.stop();
      }
    } finally {
      unwatchOuter();
      unwatchOuterRecords();
      unwatchInnerRecords();
      await innerDelivery.stop();
      await outerDelivery.stop();
    }
  });
});

describe("hosted workspaces", () => {
  let stateRoot: string;
  let artifactsRoot: string;
  let base: string;
  let hosted: HostedWorkspaces;

  beforeEach(async () => {
    stateRoot = realpathSync(
      mkdtempSync(join(tmpdir(), "marbles-hosted-state-"))
    );
    artifactsRoot = realpathSync(
      mkdtempSync(join(tmpdir(), "marbles-hosted-artifacts-"))
    );
    base = realpathSync(mkdtempSync(join(tmpdir(), "marbles-hosted-code-")));
    hosted = await HostedWorkspaces.open({
      artifacts: artifactsRoot,
      state: stateRoot,
    });
  });

  afterEach(async () => {
    await hosted.close();
    rmSync(stateRoot, { force: true, recursive: true });
    rmSync(artifactsRoot, { force: true, recursive: true });
    rmSync(base, { force: true, recursive: true });
  });

  it("delivers propagated facts live across hosted workspaces and after an outer workspace returns from unhosted", async () => {
    const outerRoot = makeDir(base, "code");
    const innerRoot = makeDir(outerRoot, "app");

    const outerLogFile = join(outerRoot, "received.jsonl");
    const innerLogFile = join(innerRoot, "propagated.jsonl");
    const outerSource = join(outerRoot, "marbles.ts");
    const innerSource = join(innerRoot, "marbles.ts");

    writeOrbitModule(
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
    writeOrbitModule(
      innerSource,
      `import { appendFileSync } from "node:fs";
import { observe, step, tasks } from "@foundry.sh/marbles";
import { z } from "zod";

export const createWork = step("create-work")
  .input(z.object({ title: z.string() }))
  .do(async ({ title }) => {
    const created = await tasks.create({ title });
    return created.id;
  });

export const relay = observe(
  tasks,
  async (_fact, ctx) => {
    const result = await ctx.propagate();
    appendFileSync(
      ${JSON.stringify(innerLogFile)},
      JSON.stringify(result) + "\\n"
    );
  },
  { name: "relay-out" }
);
`
    );

    const outerHost = await hosted.register({
      config: outerSource,
      root: outerRoot,
    });
    const innerHost = await hosted.register({
      config: innerSource,
      root: innerRoot,
    });

    const liveRun = await innerHost.engine.launch("create-work", {
      title: "Delivered live",
    });
    await liveRun.result;

    await vi.waitFor(() => {
      const records = readJsonLines(outerLogFile);
      expect(records).toEqual([
        {
          position: 1,
          propagated: true,
          runId: liveRun.id,
          source: "tasks",
          title: "Delivered live",
          workspace: {
            id: innerHost.id,
            name: "app",
            root: innerHost.root,
          },
        },
      ]);
    });

    const unregistered = await hosted.unregister(outerHost.id);
    expect(unregistered, "outer workspace unhosted").toBe(true);

    const offlineRun = await innerHost.engine.launch("create-work", {
      title: "Queued while outer offline",
    });
    await offlineRun.result;

    await vi.waitFor(() => {
      const forwarded = readJsonLines(innerLogFile);
      expect(forwarded).toHaveLength(2);
      expect(forwarded[1]).toMatchObject({
        deduplicated: false,
        position: 2,
        propagated: true,
        target: { id: outerHost.id, name: "code", root: outerHost.root },
      });
    });

    const restartedOuter = await hosted.register({
      config: outerSource,
      root: outerRoot,
    });
    expect(restartedOuter.id).toBe(outerHost.id);

    await vi.waitFor(() => {
      const records = readJsonLines(outerLogFile);
      expect(records).toEqual([
        {
          position: 1,
          propagated: true,
          runId: liveRun.id,
          source: "tasks",
          title: "Delivered live",
          workspace: {
            id: innerHost.id,
            name: "app",
            root: innerHost.root,
          },
        },
        {
          position: 2,
          propagated: true,
          runId: offlineRun.id,
          source: "tasks",
          title: "Queued while outer offline",
          workspace: {
            id: innerHost.id,
            name: "app",
            root: innerHost.root,
          },
        },
      ]);
    });
  }, 60_000);

  it("returns no-listener for a hosted outer workspace with only local observers and starts a newly added inner observer from head", async () => {
    const outerRoot = makeDir(base, "code-local");
    const innerRoot = makeDir(outerRoot, "app");

    const outerLogFile = join(outerRoot, "received.jsonl");
    const innerLogFile = join(innerRoot, "propagated.jsonl");
    const outerSource = join(outerRoot, "marbles.ts");
    const innerSource = join(innerRoot, "marbles.ts");

    writeOrbitModule(
      outerSource,
      `import { observe, tasks } from "@foundry.sh/marbles";

export const localOnly = observe(tasks, () => undefined, { name: "local-only" });
`
    );
    writeOrbitModule(
      innerSource,
      `import { appendFileSync } from "node:fs";
import { observe, step, tasks } from "@foundry.sh/marbles";
import { z } from "zod";

export const createWork = step("create-work")
  .input(z.object({ title: z.string() }))
  .do(async ({ title }) => {
    const created = await tasks.create({ title });
    return created.id;
  });

export const relay = observe(
  tasks,
  async (_fact, ctx) => {
    const result = await ctx.propagate();
    appendFileSync(
      ${JSON.stringify(innerLogFile)},
      JSON.stringify(result) + "\\n"
    );
  },
  { name: "relay-out" }
);
`
    );

    const outerHost = await hosted.register({
      config: outerSource,
      root: outerRoot,
    });
    const innerHost = await hosted.register({
      config: innerSource,
      root: innerRoot,
    });

    await innerHost.engine.run("create-work", { title: "Skipped local-only" });

    await vi.waitFor(() => {
      expect(readJsonLines(innerLogFile)).toEqual([
        { propagated: false, reason: "no-listener" },
      ]);
    });

    await hosted.unregister(outerHost.id);
    writeOrbitModule(
      outerSource,
      `import { appendFileSync } from "node:fs";
import { observe, tasks } from "@foundry.sh/marbles";

export const fromInner = observe(
  tasks,
  (fact) => {
    appendFileSync(
      ${JSON.stringify(outerLogFile)},
      JSON.stringify(fact.tasks[0]?.after?.title ?? null) + "\\n"
    );
  },
  { from: "inner", name: "outer-inbox" }
);
`
    );
    await hosted.register({ config: outerSource, root: outerRoot });

    await innerHost.engine.run("create-work", {
      title: "Delivered after opt-in",
    });

    await vi.waitFor(() => {
      expect(readJsonLines(outerLogFile)).toEqual(["Delivered after opt-in"]);
    });
    expect(readJsonLines(innerLogFile)[1]).toEqual({
      deduplicated: false,
      position: 1,
      propagated: true,
      target: {
        id: outerHost.id,
        name: "code-local",
        root: outerHost.root,
      },
    });
  }, 60_000);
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
