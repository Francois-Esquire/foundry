import { fileURLToPath } from "node:url";
import { distUrl } from "~/dist-layout";
import { isolatedAccountDir, localSpawn } from "~/host/local/drivers";
import type { LocalDriver } from "~/lib/providers/plugins";

function cursorWorkerEntry(): string {
  if (import.meta.url.endsWith(".ts")) {
    return fileURLToPath(new URL("./cursor-worker.ts", import.meta.url));
  }
  return fileURLToPath(distUrl(import.meta.url, "workers/cursor.js"));
}

export function cursorWorkerCommand(
  workerPath?: string
):
  | { readonly executable: string }
  | { readonly argv: readonly string[]; readonly executable: string } {
  return workerPath === undefined
    ? { argv: [cursorWorkerEntry()], executable: process.execPath }
    : { executable: workerPath };
}

const SCRUBBED_WORKER_ENV = new Set([
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
  "GROK_BUILD_API_KEY",
]);

function scopedWorkerEnv(
  env: Readonly<Record<string, string>>,
  stateRoot: string,
  boundBackendUrl?: string
): Record<string, string> {
  const scoped: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!SCRUBBED_WORKER_ENV.has(key)) {
      scoped[key] = value;
    }
  }
  if (boundBackendUrl !== undefined) {
    scoped.CURSOR_BACKEND_URL = boundBackendUrl;
  }
  scoped.CURSOR_STATE_DIR = stateRoot;
  return scoped;
}

export interface LocalCursorDriverOptions {
  readonly apiKey?: string;
  readonly credentialsPath?: string;
  readonly workerPath?: string;
}

export function createLocalCursorDriver(
  options: LocalCursorDriverOptions = {}
): LocalDriver {
  return async (input) => {
    const {
      createNodeCursorDriver,
      resolveBoundCursorBackendUrl,
      resolveCursorApiKey,
    } = await import("@foundry/models/providers/cursor");
    const explicitApiKey = options.apiKey?.trim();
    let apiKey: string | undefined = explicitApiKey || undefined;
    let boundBackendUrl: string | undefined;
    if (apiKey === undefined) {
      const resolved = await resolveCursorApiKey({
        ...(options.credentialsPath === undefined
          ? {}
          : { credentialsPath: options.credentialsPath }),
        env: input.env,
      });
      if (resolved !== undefined) {
        ({ apiKey } = resolved);
        boundBackendUrl = resolveBoundCursorBackendUrl(resolved, input.env);
      }
    }
    if (!apiKey) {
      throw new Error("Grok Build requires CURSOR_API_KEY or a stored login.");
    }
    const stateRoot = isolatedAccountDir("cursor", apiKey, input.env);
    const workerEnv = scopedWorkerEnv(input.env, stateRoot, boundBackendUrl);
    return createNodeCursorDriver({
      agentId: input.agentId,
      apiKey,
      cwd: input.cwd,
      env: workerEnv,
      ...cursorWorkerCommand(options.workerPath),
      instructions: input.instructions,
      modelId: input.modelId,
      spawn: localSpawn(workerEnv),
      stateRoot,
    });
  };
}
