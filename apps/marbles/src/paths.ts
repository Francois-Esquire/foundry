import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  FOUNDRY_PROCESSES_DIR_ENV,
  FOUNDRY_ROOT_DIR,
  FOUNDRY_ROOT_ENV,
  resolveFoundryPaths,
} from "@foundry/core/paths";
import type { Workspace } from "~/storage/workspace";
import { workspaceAt, workspaceStorage } from "~/storage/workspace";

const DATABASE_FILE = "marbles.db";
export const SOCKET_FILE = "marbles.sock";
const PROCESS_FILE = "process.json";
const DAEMON_LOG_FILE = "daemon.log";
const SETTINGS_FILE = "settings.json";
const LOCKS_DIR = "locks";
const OUTPUT_DIR = "output";
const ACCOUNTS_DIR = "accounts";
const WORKTREES_DIR = "worktrees";
const COW_MOUNTS_DIR = "cow-mounts";
const BLOBS_DIR = "blobs";

export const MARBLES_DIR_ENV = "MARBLES_DIR";
export const WORKSPACES_DIR_ENV = "FOUNDRY_WORKSPACES_DIR";
export const ARTIFACTS_DIR_ENV = "FOUNDRY_ARTIFACTS_DIR";
export const PROCESSES_DIR_ENV = FOUNDRY_PROCESSES_DIR_ENV;

interface PathOverrides {
  readonly accountsDir?: string;
  readonly artifacts?: string;
  readonly daemonLog?: string;
  readonly database?: string;
  readonly locksDir?: string;
  readonly marblesDir?: string;
  readonly outputDir?: string;
  readonly processFile?: string;
  readonly settingsFile?: string;
  readonly socket?: string;
  readonly spawned?: string;
  readonly workspacesDir?: string;
}

export interface LayoutOptions extends PathOverrides {
  readonly baseDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface Layout {
  readonly accountsDir: string;
  artifactBlobs(scope: string): string;
  readonly artifacts: string;
  readonly baseDir: string;
  readonly daemonLog: string;
  readonly database: string;
  lockFile(name: string): string;
  readonly locksDir: string;
  readonly marblesDir: string;
  readonly outputDir: string;
  outputFile(runId: string): string;
  readonly processFile: string;
  readonly settingsFile: string;
  readonly socket: string;
  readonly spawned: string;
  workspace(root: string): Workspace;
  workspaceAt(id: string, root: string): Workspace;
  workspaceDir(id: string): string;
  readonly workspacesDir: string;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value && value.length > 0 ? value : undefined;
}

function defaultBaseDir(
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  return resolve(
    nonEmpty(env[FOUNDRY_ROOT_ENV]) ?? join(homedir(), FOUNDRY_ROOT_DIR)
  );
}

export function databasePath(marblesDir: string): string {
  return join(resolve(marblesDir), DATABASE_FILE);
}

export function socketPath(marblesDir: string): string {
  return join(resolve(marblesDir), SOCKET_FILE);
}

export function processFilePath(marblesDir: string): string {
  return join(resolve(marblesDir), PROCESS_FILE);
}

function daemonLogPath(marblesDir: string): string {
  return join(resolve(marblesDir), DAEMON_LOG_FILE);
}

export function settingsPath(marblesDir: string): string {
  return join(resolve(marblesDir), SETTINGS_FILE);
}

export function locksDirPath(marblesDir: string): string {
  return join(resolve(marblesDir), LOCKS_DIR);
}

export function lockFilePath(marblesDir: string, name: string): string {
  return join(locksDirPath(marblesDir), name);
}

export function outputDirPath(marblesDir: string): string {
  return join(resolve(marblesDir), OUTPUT_DIR);
}

export function outputFilePath(marblesDir: string, runId: string): string {
  return join(outputDirPath(marblesDir), `${runId}.jsonl`);
}

function accountsDirPath(marblesDir: string): string {
  return join(resolve(marblesDir), ACCOUNTS_DIR);
}

export function artifactBlobsPath(artifactsDir: string, scope: string): string {
  return join(resolve(artifactsDir), scope, BLOBS_DIR);
}

function workspaceDirPath(workspacesDir: string, id: string): string {
  return join(resolve(workspacesDir), id);
}

export function worktreesDirPath(dataDir: string): string {
  return join(resolve(dataDir), WORKTREES_DIR);
}

export function cowMountsDirPath(dataDir: string): string {
  return join(resolve(dataDir), COW_MOUNTS_DIR);
}

export function defaultWorkspacesDir(marblesDir: string): string {
  const resolved = resolve(marblesDir);
  return basename(resolved) === "marbles"
    ? join(dirname(resolved), "workspaces")
    : join(resolved, "workspaces");
}

export function layoutEnvironment(resolved: Layout): Record<string, string> {
  return {
    [FOUNDRY_ROOT_ENV]: resolved.baseDir,
    [MARBLES_DIR_ENV]: resolved.marblesDir,
    [WORKSPACES_DIR_ENV]: resolved.workspacesDir,
    [ARTIFACTS_DIR_ENV]: resolved.artifacts,
    [PROCESSES_DIR_ENV]: resolved.spawned,
  };
}

export function resolveMarblesDir(
  dataDir: string,
  root: string,
  workspaceId: string,
  env?: Readonly<Record<string, string | undefined>>
): string {
  const dir = resolve(dataDir);
  const parent = dirname(dir);
  try {
    const placed = workspaceStorage(parent, root);
    if (placed.id !== workspaceId || placed.dir !== dir) {
      return dir;
    }
    const configured = layout(env === undefined ? {} : { env });
    if (parent === configured.workspacesDir) {
      return configured.marblesDir;
    }
    if (basename(parent) === "workspaces") {
      const base = dirname(parent);
      const siblingMarbles = join(base, "marbles");
      if (
        existsSync(databasePath(base)) &&
        !existsSync(databasePath(siblingMarbles))
      ) {
        return base;
      }
      return siblingMarbles;
    }
    return parent;
  } catch {
    return dir;
  }
}

function tryWorkspaceStorage(
  parent: string,
  root: string
): Workspace | undefined {
  try {
    return workspaceStorage(parent, root);
  } catch {
    return undefined;
  }
}

export function resolveWorkspacesDir(
  dataDir: string,
  root: string,
  workspaceId: string,
  marblesDir: string,
  env?: Readonly<Record<string, string | undefined>>
): string {
  const dir = resolve(dataDir);
  const parent = dirname(dir);
  const placed = tryWorkspaceStorage(parent, root);
  if (placed?.id === workspaceId && placed.dir === dir) {
    return parent;
  }
  const configured = layout(env === undefined ? {} : { env });
  if (resolve(marblesDir) === configured.marblesDir) {
    return configured.workspacesDir;
  }
  return defaultWorkspacesDir(marblesDir);
}

export function layout(options: LayoutOptions = {}): Layout {
  const env = options.env ?? process.env;
  const baseDir = resolve(options.baseDir ?? defaultBaseDir(env));
  const defaults = resolveFoundryPaths(baseDir, sep);

  const marblesDir = resolve(
    options.marblesDir ?? nonEmpty(env[MARBLES_DIR_ENV]) ?? defaults.marbles
  );
  const workspacesDir = resolve(
    options.workspacesDir ??
      nonEmpty(env[WORKSPACES_DIR_ENV]) ??
      defaults.workspaces
  );
  const artifacts = resolve(
    options.artifacts ?? nonEmpty(env[ARTIFACTS_DIR_ENV]) ?? defaults.artifacts
  );
  const spawned = resolve(
    options.spawned ?? nonEmpty(env[PROCESSES_DIR_ENV]) ?? defaults.processes
  );
  const database = resolve(options.database ?? databasePath(marblesDir));
  const socket = resolve(options.socket ?? socketPath(marblesDir));
  const processFile = resolve(
    options.processFile ?? processFilePath(marblesDir)
  );
  const daemonLog = resolve(options.daemonLog ?? daemonLogPath(marblesDir));
  const settingsFile = resolve(
    options.settingsFile ?? settingsPath(marblesDir)
  );
  const locksDir = resolve(options.locksDir ?? locksDirPath(marblesDir));
  const outputDir = resolve(options.outputDir ?? outputDirPath(marblesDir));
  const accountsDir = resolve(
    options.accountsDir ?? accountsDirPath(marblesDir)
  );

  return {
    accountsDir,
    artifactBlobs: (scope) => artifactBlobsPath(artifacts, scope),
    artifacts,
    baseDir,
    daemonLog,
    database,
    lockFile: (name) => join(locksDir, name),
    locksDir,
    marblesDir,
    outputDir,
    outputFile: (runId) => join(outputDir, `${runId}.jsonl`),
    processFile,
    settingsFile,
    socket,
    spawned,
    workspace: (root) => workspaceStorage(workspacesDir, root),
    workspaceAt: (id, root) => workspaceAt(workspacesDir, id, root),
    workspaceDir: (id) => workspaceDirPath(workspacesDir, id),
    workspacesDir,
  };
}
