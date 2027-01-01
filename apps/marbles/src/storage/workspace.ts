import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { sha256HexSync } from "~/lib/shared/hash";

export interface Workspace {
  readonly dir: string;
  readonly id: string;
  readonly root: string;
}

export interface WorkspaceRecord {
  readonly config: string | null;
  readonly cwd: string;
  readonly firstSeen: string;
  readonly hosted: boolean;
  readonly id: string;
  readonly lastSeen: string;
  readonly root: string;
  readonly triggers: boolean;
}

export function workspaceStorage(rootDir: string, root: string): Workspace {
  const canonical = realpathSync(root);
  const id = sha256HexSync(canonical).slice(0, 12);
  return workspaceAt(rootDir, id, canonical);
}

export function workspaceAt(
  rootDir: string,
  id: string,
  root: string
): Workspace {
  return { dir: join(rootDir, id), id, root };
}

export function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function isInsideRootDir(rootDir: string, id: string): boolean {
  if (
    !id ||
    id === "." ||
    id === ".." ||
    id.includes("\u0000") ||
    basename(id) !== id
  ) {
    return false;
  }
  const dir = join(rootDir, id);
  try {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    return (
      stat === undefined ||
      (stat.isDirectory() &&
        realpathSync(dir) === join(realpathSync(rootDir), id))
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") {
      return false;
    }
    throw error;
  }
}

export function resolveRootDir(
  dataDir: string,
  root: string,
  workspaceId: string
): string {
  const dir = resolve(dataDir);
  const parent = dirname(dir);
  try {
    const placed = workspaceStorage(parent, root);
    return placed.id === workspaceId && placed.dir === dir ? parent : dir;
  } catch {
    return dir;
  }
}
