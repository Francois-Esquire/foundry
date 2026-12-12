import { isolatedAccountDir, localSpawn } from "~/host/local/drivers";
import type { LocalDriver } from "~/lib/providers/plugins";

const SCRUBBED_WORKER_ENV = new Set([
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
  "GROK_BUILD_API_KEY",
]);

function scopedWorkerEnv(
  env: Readonly<Record<string, string>>,
  stateRoot: string
): Record<string, string> {
  const scoped: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!SCRUBBED_WORKER_ENV.has(key)) {
      scoped[key] = value;
    }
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
    const { createNodeCursorDriver, resolveCursorApiKey } = await import(
      "@foundry/models/providers/cursor"
    );
    const resolved =
      options.apiKey?.trim() ||
      (
        await resolveCursorApiKey({
          ...(options.credentialsPath === undefined
            ? {}
            : { credentialsPath: options.credentialsPath }),
          env: input.env,
        })
      )?.apiKey;
    if (!resolved) {
      throw new Error("Grok Build requires CURSOR_API_KEY or a stored login.");
    }
    const stateRoot = isolatedAccountDir("cursor", resolved, input.env);
    const workerEnv = scopedWorkerEnv(input.env, stateRoot);
    return createNodeCursorDriver({
      agentId: input.agentId,
      apiKey: resolved,
      cwd: input.cwd,
      env: workerEnv,
      ...(options.workerPath === undefined
        ? {}
        : { executable: options.workerPath }),
      instructions: input.instructions,
      modelId: input.modelId,
      spawn: localSpawn(workerEnv),
      stateRoot,
    });
  };
}
