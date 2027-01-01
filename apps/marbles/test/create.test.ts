import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { agent, step, workspace } from "@foundry.sh/marbles";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { Catalog } from "~/authoring/catalog";
import { createEngine } from "~/create";
import { openHostDatabase } from "~/database/open";
import { Engine } from "~/lib/engine";
import { RunScope } from "~/lib/runs/scope";
import { settingsPath } from "~/paths";
import { claudeCode } from "~/providers/claude-code";
import { codex } from "~/providers/codex";
import { vercel } from "~/providers/vercel";
import { saveSettings } from "~/storage/settings";
import { workspaceStorage } from "~/storage/workspace";

import { fakeCodex } from "./helpers/codex";
import { testInstances } from "./helpers/engine";
import { bindLaunch, launch } from "./helpers/launch";

const NOT_A_REPOSITORY = /not a git repository/;
const _ECHOED_EXEC = /^\[exec\] .*git status$/;
const _ECHOED_TURN = /^\[paid\/chosen\] /;

it("exposes the config directory through the engine's workspaces", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "runtime-")));
  const lines: string[] = [];
  const engine = createEngine({
    catalog: new Catalog(),
    plugins: [claudeCode, codex],
    print: (line) => lines.push(line),
    root,
    workspaceId: "ws",
  });
  const scope = new RunScope("runtime-test", root);
  try {
    await engine.providers?.refresh();
    expect(engine.harnesses).toEqual(["claude-code", "codex"]);
    await writeFile(join(root, "notes.md"), "initial");
    const workspaces = engine.bindings.workspaces({
      frame: scope.frame(["root"]),
      scope,
      write: () => undefined,
    });
    expect(workspaces.current.root).toBe(root);
    const files = await workspaces.current.files();
    expect(files.map((file) => file.path)).toContain("notes.md");
    const loaded = await workspaces.load({ path: root });
    expect(loaded.root).toBe(root);
    expect(() => workspaces.current.git).toThrow(NOT_A_REPOSITORY);
  } finally {
    await scope.settle();
    await engine.dispose();
    await rm(root, { force: true, recursive: true });
  }
});

it("builds an engine with no providers from an empty plugin list and an empty catalog", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "runtime-")));
  const engine = createEngine({
    catalog: new Catalog(),
    plugins: [],
    print: () => undefined,
    root,
    workspaceId: "ws",
  });
  try {
    await engine.providers?.refresh();
    expect(engine.harnesses).toEqual([]);
    expect(engine.models.providers).toEqual([]);
    expect(engine.providers?.list().length).toBeGreaterThan(0);
    expect(
      engine.providers
        ?.list()
        .every((entry) => entry.problem?.includes("does not define"))
    ).toBe(true);
  } finally {
    await engine.dispose();
    await rm(root, { force: true, recursive: true });
  }
});

it("refuses a plugin given to the engine under the id of a provider the workspace defined", () => {
  const defined = new Catalog();
  defined.provide(vercel, undefined);
  expect(() =>
    createEngine({
      catalog: defined,
      plugins: [{ ...vercel }],
      print: () => undefined,
      root: process.cwd(),
      workspaceId: "ws",
    })
  ).toThrow(
    "provider \"vercel\" is defined by the workspace's source and is also one of the engine's own plugins"
  );
  const same = createEngine({
    catalog: defined,
    plugins: [vercel],
    print: () => undefined,
    root: process.cwd(),
    workspaceId: "ws",
  });
  return same.dispose();
});

it("runs deterministic steps without any provider", async () => {
  const engine = createEngine({
    catalog: new Catalog(),
    print: () => undefined,
    providers: [],
    root: process.cwd(),
    workspaceId: "ws",
  });
  try {
    expect(engine.harnesses).toEqual([]);
    bindLaunch(engine.bindings);
    const count = step("count")
      .input(z.object({ text: z.string() }))
      .do((input) => input.text.length);
    await expect(launch(count, { text: "hello" })).resolves.toBe(5);
  } finally {
    await engine.dispose();
  }
});

it("keeps a persisting engine's worktrees under its state dir", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "create-state-"));
  const engine = createEngine({
    catalog: new Catalog(),
    dataDir,
    print: () => undefined,
    root: process.cwd(),
    workspaceId: "ws",
  });
  try {
    expect(engine.dataDir).toBe(dataDir);
    expect(engine.worktrees).toBe(join(dataDir, "worktrees"));
  } finally {
    await engine.dispose();
    await rm(dataDir, { force: true, recursive: true });
  }
});

it("declares the config to the engine it builds", () => {
  const count = step("count").do(() => 1);
  const collected = Catalog.collect([count]);
  const engine = createEngine({
    catalog: collected,
    print: () => undefined,
    root: process.cwd(),
    workspaceId: "ws",
  });
  expect(engine.definitions().map((entry) => entry.name)).toEqual(["count"]);
  expect([...collected.definitions.keys()]).toEqual(["count"]);
  expect(engine.has("__automation_monitor")).toBe(true);
});

it("builds an engine over the instances a host hands in", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "create-")));
  const instances = testInstances({ root });
  const engine = new Engine({ ...instances, root, workspaceId: "ws" });
  const reviewer = agent({ prompt: "Review." });
  engine.define(
    step("review").do(async () => {
      const session = await reviewer.session();
      await session.generate("Look.");
      return { root: workspace.current.root, session: session.ref.id };
    })
  );
  try {
    expect(engine.models).toBe(instances.models);
    expect(engine.sessions).toBe(instances.sessions);
    expect(engine.workspaces.system).toBe(instances.workspaces);
    await engine.start();
    const result = await engine.run<{ root: string; session: string }>(
      "review",
      {}
    );
    expect(result.root).toBe(root);
    await expect(
      instances.sessions.getSession(result.session)
    ).resolves.toBeDefined();
  } finally {
    await engine.stop();
    await engine.dispose();
    await rm(root, { force: true, recursive: true });
  }
});

it("runs model-free work without provider configuration, and refuses a session with guidance", async () => {
  const root = await mkdtemp(join(tmpdir(), "create-unconfigured-"));
  const stateRoot = join(root, "state");
  await mkdir(stateRoot);
  const reviewer = agent({ prompt: "Review." });
  const count = step("count").do(() => 1);
  const review = step("review").do(async () => {
    const session = await reviewer.session();
    return (await session.generate("Look.")).text;
  });
  const engine = createEngine({
    catalog: Catalog.collect([reviewer, count, review]),
    marblesDir: stateRoot,
    print: () => undefined,
    root: process.cwd(),
    workspaceId: "ws",
  });
  try {
    await engine.start();
    await expect(engine.run("count", {})).resolves.toBe(1);
    await expect(engine.run("review", {})).rejects.toThrow(
      "No model providers are configured. Run marbles providers setup --yes (or marbles providers to inspect detected providers)."
    );
    await engine.providers?.add(
      { id: "codex", plugin: "codex", settings: { binPath: fakeCodex(root) } },
      { scope: "machine" }
    );
    expect(engine.providers?.list().map((entry) => entry.id)).toEqual([
      "codex",
    ]);
  } finally {
    await engine.dispose();
    await rm(root, { force: true, recursive: true });
  }
});

it("fails closed on usageAccess across stateDir, database, and stores even when stateRoot is omitted", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "create-usage-")));
  const repo = join(base, "repo");
  const foundryHome = join(base, "foundry-home");
  const machineState = join(foundryHome, "marbles");
  const workspaceStateRoot = join(base, "workspace-state-root");
  await mkdir(repo, { recursive: true });
  await mkdir(machineState, { recursive: true });
  await mkdir(workspaceStateRoot, { recursive: true });
  saveSettings(settingsPath(machineState), { usageAccess: false });
  saveSettings(settingsPath(workspaceStateRoot), { theme: "light" });

  const ws = workspaceStorage(workspaceStateRoot, repo);
  await mkdir(ws.dir, { recursive: true });
  const db = await openHostDatabase(base);
  const env = { FOUNDRY_ROOT: foundryHome };
  const limitsSpy = vi.fn(async () => ({ limits: [] }));
  const historySpy = vi.fn(async () => undefined);
  const probeAccount = {
    history: historySpy,
    limits: limitsSpy,
    name: "probe",
  };

  const cases = [
    createEngine({
      catalog: new Catalog(),
      dataDir: ws.dir,
      environment: env,
      plugins: [],
      print: () => undefined,
      root: repo,
      workspaceId: ws.id,
    }),
    createEngine({
      catalog: new Catalog(),
      database: db.database,
      databaseFile: db.file,
      environment: env,
      plugins: [],
      print: () => undefined,
      root: repo,
      workspaceId: ws.id,
    }),
    createEngine({
      catalog: new Catalog(),
      environment: env,
      plugins: [],
      print: () => undefined,
      root: repo,
      stores: {
        artifacts: new MemoryArtifactStore(),
        sessions: new MemorySessionStore(),
      },
      workspaceId: ws.id,
    }),
  ];

  const previousFoundryRoot = process.env.FOUNDRY_ROOT;
  process.env.FOUNDRY_ROOT = foundryHome;
  const emptyHome = join(base, "empty-home");
  await mkdir(emptyHome, { recursive: true });
  const fallbackEngine = createEngine({
    catalog: new Catalog(),
    environment: {},
    home: emptyHome,
    plugins: [],
    print: () => undefined,
    root: repo,
    workspaceId: ws.id,
  });
  cases.push(fallbackEngine);

  try {
    for (const engine of cases) {
      engine.providerUsage.add(probeAccount);
      const snapshot = await engine.providerUsage.query("probe");
      expect(snapshot.unsupported).toContain("disabled");
    }
    expect(
      limitsSpy,
      "limits never queried when usageAccess is false"
    ).not.toHaveBeenCalled();
    expect(
      historySpy,
      "history never queried when usageAccess is false"
    ).not.toHaveBeenCalled();
  } finally {
    if (previousFoundryRoot === undefined) {
      delete process.env.FOUNDRY_ROOT;
    } else {
      process.env.FOUNDRY_ROOT = previousFoundryRoot;
    }
    await Promise.all(cases.map((engine) => engine.dispose()));
    db.close();
    await rm(base, { force: true, recursive: true });
  }
});
