import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  FOUNDRY_ROOT_DIR,
  FOUNDRY_ROOT_ENV,
  resolveFoundryPaths,
} from "@foundry/core/paths";
import {
  isMissingPath,
  writeFileAtomicSync,
} from "@foundry/lib/node/atomic-file";
import type { FileLockHolder } from "@foundry/lib/node/file-lock";
import { tryFileLock } from "@foundry/lib/node/file-lock";
import { processAlive } from "@foundry/lib/node/process-identity";
import { version } from "../../package.json" with { type: "json" };

export interface WorkspaceState {
  cache: string;
  directory: string;
  id: string;
  output: string;
  root: string;
}

interface WorkspaceRecord {
  id: string;
  lastScannedAt?: string;
  root: string;
  schemaVersion: 1;
  spyglassVersion?: string;
}

const LEGACY_STATE_ROOT = join(homedir(), FOUNDRY_ROOT_DIR, "atlas");
const WORKSPACE_ID_LENGTH = 12;

function defaultStateRoot(): string {
  const root =
    process.env[FOUNDRY_ROOT_ENV] || join(homedir(), FOUNDRY_ROOT_DIR);
  return resolveFoundryPaths(resolve(root), sep).spyglass;
}

export async function resolveRoot(target: string): Promise<string> {
  const path = resolve(target);
  let root: string;
  try {
    root = await realpath(path);
  } catch (error) {
    if (isMissingPath(error)) {
      throw new Error(`Workspace path does not exist: ${path}`, {
        cause: error,
      });
    }
    throw error;
  }
  if (!(await stat(root)).isDirectory()) {
    throw new Error(`Workspace is not a directory: ${root}`);
  }
  return root;
}

export async function workspaceState(
  root: string,
  state?: string
): Promise<WorkspaceState> {
  const resolved = await resolveRoot(root);
  const id = createHash("sha256")
    .update(resolved)
    .digest("hex")
    .slice(0, WORKSPACE_ID_LENGTH);
  const current = join(resolve(state ?? defaultStateRoot()), id);
  const previous = join(LEGACY_STATE_ROOT, id);
  const directory =
    state === undefined && !existsSync(current) && existsSync(previous)
      ? previous
      : current;
  return {
    cache: join(directory, "cache"),
    directory,
    id,
    output: join(directory, "output"),
    root: resolved,
  };
}

export function lockState(state: WorkspaceState): () => void {
  mkdirSync(state.directory, { recursive: true });
  const path = join(state.directory, "lock");
  const attempt = tryFileLock(path, { breakStale: true });
  if ("release" in attempt) {
    return attempt.release;
  }
  throw new Error(heldMessage(state.root, path, attempt));
}

function heldMessage(
  root: string,
  path: string,
  { empty, holder }: FileLockHolder
): string {
  const workspace = `Workspace ${root}`;
  if (empty) {
    return `${workspace} is being scanned or exported by a process that is starting. Retry.`;
  }
  if (holder === undefined) {
    return `${workspace} is locked by an unknown process. If no scan or export is running, remove ${path}.`;
  }
  if (holder === process.pid) {
    return `${workspace} is being scanned or exported by this process.`;
  }
  if (processAlive(holder)) {
    return `${workspace} is being scanned or exported by process ${holder}. Wait for it to finish, then retry.`;
  }
  return `${workspace} is locked by process ${holder}, which has exited; another scan or export is taking the lock over. Retry.`;
}

export function recordWorkspace(state: WorkspaceState): void {
  if (!existsSync(recordPath(state))) {
    writeRecord(state, { id: state.id, root: state.root, schemaVersion: 1 });
  }
}

export function recordSavedDataset(state: WorkspaceState): void {
  writeRecord(state, {
    id: state.id,
    lastScannedAt: new Date().toISOString(),
    root: state.root,
    schemaVersion: 1,
    spyglassVersion: version,
  });
}

function recordPath(state: WorkspaceState): string {
  return join(state.directory, "workspace.json");
}

function writeRecord(state: WorkspaceState, record: WorkspaceRecord): void {
  writeFileAtomicSync(
    recordPath(state),
    `${JSON.stringify(record, null, 2)}\n`,
    { createDirectory: true }
  );
}
