import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { HarnessTurnDriver } from "@foundry/core/agents";
import {
  type CursorDriverOptions,
  createCursorDriver,
} from "../../drivers/cursor";
import type { CliSpawn } from "../harness/cli-process";
import { nodeCliSpawn } from "../harness/node-cli-process";

export interface NodeCursorDriverOptions
  extends Omit<CursorDriverOptions, "executable" | "spawn"> {
  readonly executable?: string;
  readonly spawn?: CliSpawn;
}

const WORKER_SCRIPT_CANDIDATES = ["./worker.ts", "./worker.js"] as const;

function tryResolveFilePath(
  relativePath: string,
  baseUrl: string | URL
): string | undefined {
  try {
    const candidate = fileURLToPath(new URL(relativePath, baseUrl));
    return existsSync(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

export function resolveCursorWorkerScriptPath(
  baseUrl: string | URL = import.meta.url
): string | undefined {
  for (const relativePath of WORKER_SCRIPT_CANDIDATES) {
    const candidate = tryResolveFilePath(relativePath, baseUrl);
    if (candidate !== undefined) {
      return candidate;
    }
  }
  return undefined;
}

export function defaultCursorWorkerSpawn(): CliSpawn {
  return nodeCliSpawn({ label: "Cursor worker" });
}

export function defaultCursorWorkerCommand(
  baseUrl: string | URL = import.meta.url
): {
  readonly argv: readonly string[];
  readonly executable: string;
} {
  const scriptPath = resolveCursorWorkerScriptPath(baseUrl);
  if (scriptPath === undefined) {
    throw new Error(
      "Cursor worker entrypoint could not be located. Build the bundled cursor-worker or pass an explicit executable."
    );
  }
  return {
    argv: [scriptPath],
    executable: process.execPath,
  };
}

export function createNodeCursorDriver(
  options: NodeCursorDriverOptions
): HarnessTurnDriver {
  const fallback =
    options.executable === undefined ? defaultCursorWorkerCommand() : undefined;
  const executable =
    options.executable ?? fallback?.executable ?? process.execPath;
  const env =
    executable === process.execPath
      ? { ELECTRON_RUN_AS_NODE: "1", ...options.env }
      : options.env;
  return createCursorDriver({
    ...options,
    argv: options.argv ?? fallback?.argv ?? [],
    ...(env === undefined ? {} : { env }),
    executable,
    spawn: options.spawn ?? defaultCursorWorkerSpawn(),
  });
}
