import { existsSync, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";

export interface StripBunNodeShimOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly execPath?: string;
  readonly isBun?: boolean;
}

/**
 * Removes the temporary `node -> bun` shim directory that `bun --bun` prepends
 * to `PATH` once the Bun-hosted Vitest process is already running, so child
 * processes spawning `node` resolve the real Node.js binary.
 */
export function stripBunNodeShim(options: StripBunNodeShimOptions = {}): void {
  const {
    env = process.env,
    execPath = process.execPath,
    isBun = "Bun" in globalThis,
  } = options;
  if (!isBun) {
    return;
  }
  const pathKey =
    Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = env[pathKey];
  if (!currentPath) {
    return;
  }
  let bunReal: string;
  try {
    bunReal = realpathSync(execPath);
  } catch {
    return;
  }
  const nodeName = process.platform === "win32" ? "node.exe" : "node";
  const entries = currentPath.split(delimiter);
  const filtered = entries.filter((dir) => {
    if (dir === "") {
      return true;
    }
    const candidate = join(dir, nodeName);
    if (!existsSync(candidate)) {
      return true;
    }
    try {
      return realpathSync(candidate) !== bunReal;
    } catch {
      return true;
    }
  });
  if (filtered.length !== entries.length) {
    env[pathKey] = filtered.join(delimiter);
  }
}
