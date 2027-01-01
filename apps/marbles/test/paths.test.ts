import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACCOUNTS_DIR,
  ARTIFACTS_DIR_ENV,
  accountsDirPath,
  artifactBlobsPath,
  BLOBS_DIR,
  COW_MOUNTS_DIR,
  cowMountsDirPath,
  DAEMON_LOG_FILE,
  DATABASE_FILE,
  daemonLogPath,
  databasePath,
  defaultBaseDir,
  defaultWorkspacesDir,
  LOCKS_DIR,
  layout,
  lockFilePath,
  locksDirPath,
  MARBLES_DIR_ENV,
  OUTPUT_DIR,
  outputDirPath,
  outputFilePath,
  PROCESS_FILE,
  PROCESSES_DIR_ENV,
  processFilePath,
  resolveMarblesDir,
  SETTINGS_FILE,
  SOCKET_FILE,
  settingsPath,
  socketPath,
  WORKSPACES_DIR_ENV,
  WORKTREES_DIR,
  workspaceDirPath,
  worktreesDirPath,
} from "~/paths";
import { workspaceStorage } from "~/storage/workspace";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "marbles-paths-")));
  roots.push(dir);
  return dir;
}

describe("defaultBaseDir", () => {
  it("uses FOUNDRY_ROOT when set and falls back to ~/.foundry when unset or empty", () => {
    expect(defaultBaseDir({})).toBe(resolve(join(homedir(), ".foundry")));
    expect(defaultBaseDir({ FOUNDRY_ROOT: "" })).toBe(
      resolve(join(homedir(), ".foundry"))
    );
    expect(defaultBaseDir({ FOUNDRY_ROOT: "/custom/foundry" })).toBe(
      resolve("/custom/foundry")
    );
  });
});

describe("path builders", () => {
  it("places Marbles files under marblesDir and workspace subdirectories under dataDir", () => {
    const marbles = "/tmp/example/marbles";
    const workspaces = "/tmp/example/workspaces";
    const artifacts = "/tmp/example/artifacts";
    const dataDir = "/tmp/example/workspaces/ws-1";

    expect(databasePath(marbles)).toBe(join(marbles, DATABASE_FILE));
    expect(socketPath(marbles)).toBe(join(marbles, SOCKET_FILE));
    expect(processFilePath(marbles)).toBe(join(marbles, PROCESS_FILE));
    expect(daemonLogPath(marbles)).toBe(join(marbles, DAEMON_LOG_FILE));
    expect(settingsPath(marbles)).toBe(join(marbles, SETTINGS_FILE));
    expect(locksDirPath(marbles)).toBe(join(marbles, LOCKS_DIR));
    expect(lockFilePath(marbles, "process")).toBe(
      join(marbles, LOCKS_DIR, "process")
    );
    expect(outputDirPath(marbles)).toBe(join(marbles, OUTPUT_DIR));
    expect(outputFilePath(marbles, "rn-1")).toBe(
      join(marbles, OUTPUT_DIR, "rn-1.jsonl")
    );
    expect(accountsDirPath(marbles)).toBe(join(marbles, ACCOUNTS_DIR));
    expect(workspaceDirPath(workspaces, "ws-1")).toBe(join(workspaces, "ws-1"));
    expect(worktreesDirPath(dataDir)).toBe(join(dataDir, WORKTREES_DIR));
    expect(cowMountsDirPath(dataDir)).toBe(join(dataDir, COW_MOUNTS_DIR));
    expect(artifactBlobsPath(artifacts, "ws-1")).toBe(
      join(artifacts, "ws-1", BLOBS_DIR)
    );
    expect(artifactBlobsPath(artifacts, "ws-1")).not.toContain("workspaces");
  });
});

describe("layout", () => {
  it("derives all default directories and files under baseDir", () => {
    const base = scratch();
    const repo = join(base, "repo");
    mkdirSync(repo);

    const resolved = layout({ baseDir: base, env: {} });
    const marblesDir = join(base, "marbles");
    const workspacesDir = join(base, "workspaces");
    const artifacts = join(base, "artifacts");
    const spawned = join(base, "processes");

    expect(resolved.baseDir).toBe(base);
    expect(resolved.marblesDir).toBe(marblesDir);
    expect(resolved.workspacesDir).toBe(workspacesDir);
    expect(resolved.artifacts).toBe(artifacts);
    expect(resolved.spawned).toBe(spawned);
    expect(resolved.database).toBe(join(marblesDir, DATABASE_FILE));
    expect(resolved.socket).toBe(join(marblesDir, SOCKET_FILE));
    expect(resolved.processFile).toBe(join(marblesDir, PROCESS_FILE));
    expect(resolved.daemonLog).toBe(join(marblesDir, DAEMON_LOG_FILE));
    expect(resolved.settingsFile).toBe(join(marblesDir, SETTINGS_FILE));
    expect(resolved.locksDir).toBe(join(marblesDir, LOCKS_DIR));
    expect(resolved.lockFile("process")).toBe(
      join(marblesDir, LOCKS_DIR, "process")
    );
    expect(resolved.outputDir).toBe(join(marblesDir, OUTPUT_DIR));
    expect(resolved.outputFile("rn-42")).toBe(
      join(marblesDir, OUTPUT_DIR, "rn-42.jsonl")
    );
    expect(resolved.accountsDir).toBe(join(marblesDir, ACCOUNTS_DIR));
    expect(resolved.artifactBlobs("ws-1")).toBe(
      join(artifacts, "ws-1", BLOBS_DIR)
    );
    expect(resolved.artifactBlobs("ws-1")).not.toContain("workspaces");
    expect(resolved.workspaceDir("ws-1")).toBe(join(workspacesDir, "ws-1"));
    expect(resolved.workspaceAt("ws-1", repo)).toEqual({
      dir: join(workspacesDir, "ws-1"),
      id: "ws-1",
      root: repo,
    });

    const workspace = resolved.workspace(repo);
    expect(workspace.root).toBe(repo);
    expect(workspace.dir).toBe(join(workspacesDir, workspace.id));
  });

  it("applies FOUNDRY_ROOT and per-directory environment overrides and ignores empty strings", () => {
    const base = scratch();
    const repo = join(base, "repo");
    mkdirSync(repo);

    const fromRoot = layout({
      env: { FOUNDRY_ROOT: join(base, "custom-home") },
    });
    expect(fromRoot.baseDir).toBe(join(base, "custom-home"));
    expect(fromRoot.marblesDir).toBe(join(base, "custom-home", "marbles"));
    expect(fromRoot.workspacesDir).toBe(
      join(base, "custom-home", "workspaces")
    );
    expect(fromRoot.artifacts).toBe(join(base, "custom-home", "artifacts"));
    expect(fromRoot.spawned).toBe(join(base, "custom-home", "processes"));

    const overridden = layout({
      env: {
        FOUNDRY_ROOT: join(base, "home"),
        [MARBLES_DIR_ENV]: join(base, "m-state"),
        [WORKSPACES_DIR_ENV]: join(base, "ws-root"),
        [ARTIFACTS_DIR_ENV]: join(base, "art-root"),
        [PROCESSES_DIR_ENV]: join(base, "proc-root"),
      },
    });
    expect(overridden.baseDir).toBe(join(base, "home"));
    expect(overridden.marblesDir).toBe(join(base, "m-state"));
    expect(overridden.database).toBe(join(base, "m-state", DATABASE_FILE));
    expect(overridden.socket).toBe(join(base, "m-state", SOCKET_FILE));
    expect(overridden.settingsFile).toBe(join(base, "m-state", SETTINGS_FILE));
    expect(overridden.workspacesDir).toBe(join(base, "ws-root"));
    expect(overridden.workspace(repo).dir).toBe(
      join(base, "ws-root", overridden.workspace(repo).id)
    );
    expect(overridden.artifacts).toBe(join(base, "art-root"));
    expect(overridden.artifactBlobs("scope-a")).toBe(
      join(base, "art-root", "scope-a", BLOBS_DIR)
    );
    expect(overridden.spawned).toBe(join(base, "proc-root"));

    const withEmpties = layout({
      baseDir: base,
      env: {
        [MARBLES_DIR_ENV]: "",
        [WORKSPACES_DIR_ENV]: "",
        [ARTIFACTS_DIR_ENV]: "",
        [PROCESSES_DIR_ENV]: "",
      },
    });
    expect(withEmpties.marblesDir).toBe(join(base, "marbles"));
    expect(withEmpties.workspacesDir).toBe(join(base, "workspaces"));
    expect(withEmpties.artifacts).toBe(join(base, "artifacts"));
    expect(withEmpties.spawned).toBe(join(base, "processes"));
  });

  it("lets programmatic PathOverrides win over environment variables and cascade to derived helpers", () => {
    const base = scratch();
    const repo = join(base, "repo");
    mkdirSync(repo);

    const overridden = layout({
      accountsDir: join(base, "custom-accounts"),
      artifacts: join(base, "opt-artifacts"),
      baseDir: join(base, "opt-base"),
      daemonLog: join(base, "custom.log"),
      database: join(base, "custom.db"),
      env: {
        FOUNDRY_ROOT: join(base, "env-base"),
        [MARBLES_DIR_ENV]: join(base, "env-marbles"),
        [WORKSPACES_DIR_ENV]: join(base, "env-workspaces"),
        [ARTIFACTS_DIR_ENV]: join(base, "env-artifacts"),
        [PROCESSES_DIR_ENV]: join(base, "env-processes"),
      },
      locksDir: join(base, "custom-locks"),
      marblesDir: join(base, "opt-marbles"),
      outputDir: join(base, "custom-output"),
      processFile: join(base, "custom-process.json"),
      settingsFile: join(base, "custom-settings.json"),
      socket: join(base, "custom.sock"),
      spawned: join(base, "opt-processes"),
      workspacesDir: join(base, "opt-workspaces"),
    });

    expect(overridden.baseDir).toBe(join(base, "opt-base"));
    expect(overridden.marblesDir).toBe(join(base, "opt-marbles"));
    expect(overridden.workspacesDir).toBe(join(base, "opt-workspaces"));
    expect(overridden.artifacts).toBe(join(base, "opt-artifacts"));
    expect(overridden.spawned).toBe(join(base, "opt-processes"));
    expect(overridden.database).toBe(join(base, "custom.db"));
    expect(overridden.socket).toBe(join(base, "custom.sock"));
    expect(overridden.processFile).toBe(join(base, "custom-process.json"));
    expect(overridden.daemonLog).toBe(join(base, "custom.log"));
    expect(overridden.settingsFile).toBe(join(base, "custom-settings.json"));
    expect(overridden.locksDir).toBe(join(base, "custom-locks"));
    expect(overridden.lockFile("db-init")).toBe(
      join(base, "custom-locks", "db-init")
    );
    expect(overridden.outputDir).toBe(join(base, "custom-output"));
    expect(overridden.outputFile("rn-9")).toBe(
      join(base, "custom-output", "rn-9.jsonl")
    );
    expect(overridden.accountsDir).toBe(join(base, "custom-accounts"));
    expect(overridden.artifactBlobs("ws-9")).toBe(
      join(base, "opt-artifacts", "ws-9", BLOBS_DIR)
    );
    expect(overridden.workspace(repo).dir).toBe(
      join(base, "opt-workspaces", overridden.workspace(repo).id)
    );
  });
});

describe("defaultWorkspacesDir", () => {
  it("uses sibling workspaces/ for a marbles/ directory and nested workspaces/ for a scratch directory", () => {
    expect(defaultWorkspacesDir("/tmp/foundry/marbles")).toBe(
      resolve("/tmp/foundry/workspaces")
    );
    expect(defaultWorkspacesDir("/tmp/scratch-state")).toBe(
      resolve("/tmp/scratch-state/workspaces")
    );
  });
});

describe("resolveMarblesDir", () => {
  it("maps standard <base>/workspaces/<id> to sibling <base>/marbles", () => {
    const base = scratch();
    const repo = join(base, "repo");
    mkdirSync(repo);
    const workspacesDir = join(base, "workspaces");
    const ws = workspaceStorage(workspacesDir, repo);

    expect(resolveMarblesDir(ws.dir, repo, ws.id)).toBe(join(base, "marbles"));
  });

  it("maps <state>/workspaces/<id> to <state> when only <state>/marbles.db exists, and prefers sibling marbles/ when its database exists", () => {
    const base = scratch();
    const repo = join(base, "repo");
    mkdirSync(repo);
    const workspacesDir = join(base, "workspaces");
    const ws = workspaceStorage(workspacesDir, repo);

    writeFileSync(databasePath(base), "");
    expect(resolveMarblesDir(ws.dir, repo, ws.id)).toBe(base);

    mkdirSync(join(base, "marbles"), { recursive: true });
    writeFileSync(databasePath(join(base, "marbles")), "");
    expect(resolveMarblesDir(ws.dir, repo, ws.id)).toBe(join(base, "marbles"));
  });

  it("maps a scratch layout <state>/<id> to its parent <state>", () => {
    const base = scratch();
    const repo = join(base, "repo");
    const state = join(base, "custom-state");
    mkdirSync(repo);
    const ws = workspaceStorage(state, repo);

    expect(resolveMarblesDir(ws.dir, repo, ws.id)).toBe(state);
  });

  it("keeps a standalone dataDir when workspaceId does not match or root cannot be resolved", () => {
    const base = scratch();
    const repo = join(base, "repo");
    mkdirSync(repo);
    const standalone = join(base, "app-data");

    expect(resolveMarblesDir(standalone, repo, "my-app")).toBe(standalone);
    expect(
      resolveMarblesDir(standalone, join(base, "does-not-exist"), "my-app")
    ).toBe(standalone);
  });
});
