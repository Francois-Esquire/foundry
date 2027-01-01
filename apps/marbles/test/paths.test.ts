import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { Models } from "@foundry/models";
import { createContainers } from "@foundry/sandbox";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { Tasks } from "@foundry/tasks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { step } from "~/authoring";
import { initializeDatabase } from "~/database/open";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import { WorkspaceRegistry } from "~/database/workspaces";
import { Engine } from "~/entries/engine";
import {
  ARTIFACTS_DIR_ENV,
  databasePath,
  layout,
  MARBLES_DIR_ENV,
  PROCESSES_DIR_ENV,
  WORKSPACES_DIR_ENV,
} from "~/paths";
import { connect } from "~/process/client";
import { startDaemon } from "~/process/daemon";
import { hasRunOutput } from "~/storage/output";
import { workspaceStorage } from "~/storage/workspace";

const roots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "marbles-paths-")));
  roots.push(dir);
  return dir;
}

function makeEngine(options: {
  readonly dataDir: string;
  readonly environment: Readonly<Record<string, string>>;
  readonly root: string;
  readonly workspaceId: string;
}): Engine {
  return new Engine({
    artifacts: new Artifacts({ store: new MemoryArtifactStore() }),
    containers: createContainers({
      driver: createFakeDriver(),
      instanceLabel: "paths-test",
      store: new MemoryContainerStore(),
    }),
    dataDir: options.dataDir,
    environment: options.environment,
    models: new Models(),
    print: () => undefined,
    root: options.root,
    sessions: new MemorySessionStore(),
    workspaceId: options.workspaceId,
  });
}

describe("configured Marbles directories", () => {
  it("resolves env and programmatic overrides cleanly and keeps artifacts top-level", () => {
    const root = scratch();
    const customMarbles = join(root, "state");
    const customWorkspaces = join(root, "projects");
    const customArtifacts = join(root, "blobs-root");
    const customProcesses = join(root, "procs");

    const fromEnv = layout({
      env: {
        [ARTIFACTS_DIR_ENV]: customArtifacts,
        FOUNDRY_ROOT: join(root, "base"),
        [MARBLES_DIR_ENV]: customMarbles,
        [PROCESSES_DIR_ENV]: customProcesses,
        [WORKSPACES_DIR_ENV]: customWorkspaces,
      },
    });
    expect(fromEnv.baseDir).toBe(join(root, "base"));
    expect(fromEnv.marblesDir).toBe(customMarbles);
    expect(fromEnv.workspacesDir).toBe(customWorkspaces);
    expect(fromEnv.artifacts).toBe(customArtifacts);
    expect(fromEnv.spawned).toBe(customProcesses);
    expect(fromEnv.artifactBlobs("scope-1")).toBe(
      join(customArtifacts, "scope-1", "blobs")
    );
    expect(fromEnv.workspace(root).dir).toBe(
      join(customWorkspaces, workspaceStorage(customWorkspaces, root).id)
    );

    const explicitMarbles = join(root, "explicit-marbles");
    const overridden = layout({
      env: { [MARBLES_DIR_ENV]: customMarbles },
      marblesDir: explicitMarbles,
    });
    expect(overridden.marblesDir).toBe(explicitMarbles);
    expect(overridden.database).toBe(databasePath(explicitMarbles));
  });

  it("shares the database across daemon and generation with relative MARBLES_DIR and tightens workspacesDir to 0700", async () => {
    const root = scratch();
    const baseDir = join(root, "base");
    const cwdDepth = resolve(process.cwd()).split(sep).filter(Boolean).length;
    const rootDepth = resolve(root).split(sep).filter(Boolean).length;
    const padding = Array.from(
      { length: Math.max(1, cwdDepth - rootDepth + 1) },
      () => "a"
    );
    const marblesDir = join(root, ...padding, "s");
    const workspacesDir = join(root, "custom-projects");
    const project = join(root, "repo");
    const source = join(project, ".foundry", "marbles");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "index.ts"), "export {};\n");
    mkdirSync(workspacesDir, { mode: 0o755, recursive: true });
    chmodSync(workspacesDir, 0o755);

    const relativeMarbles = relative(process.cwd(), marblesDir);
    const driftedMarbles = resolve(marblesDir, relativeMarbles);
    expect(driftedMarbles).not.toBe(marblesDir);
    vi.stubEnv("FOUNDRY_ROOT", baseDir);
    vi.stubEnv(MARBLES_DIR_ENV, relativeMarbles);
    vi.stubEnv(WORKSPACES_DIR_ENV, workspacesDir);

    const resolved = layout();
    expect(resolved.marblesDir).toBe(marblesDir);
    expect(resolved.workspacesDir).toBe(workspacesDir);

    const daemon = await startDaemon({ layout: resolved });
    try {
      if (process.platform !== "win32") {
        // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode bitmask checks directory permissions.
        expect(statSync(workspacesDir).mode & 0o777).toBe(0o700);
      }

      const client = await connect({ layout: resolved, start: false });
      try {
        const attached = await client.attach(source, { root: project });
        const listed = await client.command("workspaces.list", {});
        expect(listed.items.map((item) => item.id)).toContain(attached.id);
      } finally {
        client.close();
      }
      expect(existsSync(databasePath(marblesDir))).toBe(true);
      expect(existsSync(driftedMarbles)).toBe(false);
    } finally {
      await daemon.close();
    }
  }, 30_000);

  it("wires an embedded Engine under custom FOUNDRY_WORKSPACES_DIR to MARBLES_DIR for tasks, output, and parent scope", async () => {
    const root = scratch();
    const marblesDir = join(root, "custom-state");
    const workspacesDir = join(root, "custom-projects");
    const parentProject = join(root, "parent-repo");
    const childProject = join(parentProject, "nested-repo");
    mkdirSync(childProject, { recursive: true });
    mkdirSync(marblesDir, { recursive: true });
    mkdirSync(workspacesDir, { recursive: true });

    const parentWs = workspaceStorage(workspacesDir, parentProject);
    const childWs = workspaceStorage(workspacesDir, childProject);
    const env = {
      FOUNDRY_ROOT: join(root, "base"),
      [MARBLES_DIR_ENV]: marblesDir,
      [WORKSPACES_DIR_ENV]: workspacesDir,
    };

    const opened = await initializeDatabase(databasePath(marblesDir));
    try {
      await new WorkspaceRegistry({ database: opened.database }).touch(
        parentWs,
        null
      );
    } finally {
      opened.close();
    }

    const ping = step("ping").do(() => "pong");
    const engine = makeEngine({
      dataDir: childWs.dir,
      environment: env,
      root: childProject,
      workspaceId: childWs.id,
    });
    engine.define(ping);
    await engine.start();
    try {
      const tasks = new Tasks({ store: engine.taskStore });
      const created = await tasks.create({ title: "custom-dir task" });
      const launched = await engine.launch("ping", {});
      await expect(launched.result).resolves.toBe("pong");
      expect(hasRunOutput(marblesDir, launched.id)).toBe(true);

      const verify = await initializeDatabase(databasePath(marblesDir));
      try {
        const listed = await new Tasks({
          store: new DatabaseWorkspaceRecords({
            database: verify.database,
            scope: childWs.id,
          }).taskStore,
        }).list({});
        expect(listed.items.map((item) => item.id)).toContain(created.id);
      } finally {
        verify.close();
      }
      expect(existsSync(databasePath(workspacesDir))).toBe(false);
    } finally {
      await engine.dispose();
    }
  });
});
