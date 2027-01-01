import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  FOUNDRY_ROOT_DIR,
  FOUNDRY_ROOT_ENV,
  resolveFoundryPaths,
} from "@foundry/core/paths";

import type { Workspace } from "~/storage/workspace";
import { workspaceStorage } from "~/storage/workspace";

export interface LayoutOptions {
  readonly baseDir?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface Layout {
  readonly artifacts: string;
  readonly baseDir: string;
  readonly database: string;
  readonly rootDir: string;
  readonly socket: string;
  readonly spawned: string;
  workspace(root: string): Workspace;
}

const DATABASE_FILE = "marbles.db";
export const SOCKET_FILE = "marbles.sock";

export function layout(options: LayoutOptions = {}): Layout {
  const env = options.env ?? process.env;
  const baseDir = resolve(
    options.baseDir ??
      (env[FOUNDRY_ROOT_ENV] || join(homedir(), FOUNDRY_ROOT_DIR))
  );
  const {
    artifacts,
    marbles: rootDir,
    processes,
  } = resolveFoundryPaths(baseDir, sep);
  return {
    artifacts,
    baseDir,
    database: databasePath(rootDir),
    rootDir,
    socket: join(rootDir, SOCKET_FILE),
    spawned: processes,
    workspace: (root) => workspaceStorage(rootDir, root),
  };
}

export function databasePath(rootDir: string): string {
  return join(resolve(rootDir), DATABASE_FILE);
}
