import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { isStrictAncestorPath } from "~/lib/managers/sandbox-policy";

export function allowedMountRoots(roots: readonly string[]): string[] {
  return [...new Set(roots.map((root) => resolve(root)))].filter((dir) =>
    existsSync(dir)
  );
}

function canonicalPath(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isTrustedWorktreeMount(
  candidate: string,
  workspaceRoot: string
): boolean {
  return !isStrictAncestorPath(
    canonicalPath(candidate),
    canonicalPath(workspaceRoot)
  );
}
