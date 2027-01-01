import { lstatSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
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

export function workspaceStorage(
  workspacesDir: string,
  root: string
): Workspace {
  const canonical = realpathSync(root);
  const id = sha256HexSync(canonical).slice(0, 12);
  return workspaceAt(workspacesDir, id, canonical);
}

export function workspaceAt(
  workspacesDir: string,
  id: string,
  root: string
): Workspace {
  return { dir: join(workspacesDir, id), id, root };
}

export function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function isInsideDir(parentDir: string, id: string): boolean {
  if (
    !id ||
    id === "." ||
    id === ".." ||
    id.includes("\u0000") ||
    basename(id) !== id
  ) {
    return false;
  }
  const dir = join(parentDir, id);
  try {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    return (
      stat === undefined ||
      (stat.isDirectory() &&
        realpathSync(dir) === join(realpathSync(parentDir), id))
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") {
      return false;
    }
    throw error;
  }
}
