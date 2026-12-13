import { writePrivateFileAtomic } from "@foundry/lib/node/atomic-file";
import {
  buildHermesNeutralizationDotenv,
  HERMES_STRIPPED_ACCOUNT_ENV_KEYS,
  type HermesUpstreamEnvKey,
  type HermesUpstreamProvider,
} from "@foundry/models/providers/hermes";
import { isolatedAccountDir, localSpawn } from "~/host/local/drivers";
import type { LocalDriver } from "~/lib/providers/plugins";

const HERMES_STRIPPED_ACCOUNT_ENV_SET: ReadonlySet<string> = new Set(
  HERMES_STRIPPED_ACCOUNT_ENV_KEYS
);

export function localHermesEnvironment(
  env: Readonly<Record<string, string>>,
  options: {
    readonly apiKey?: string;
    readonly apiKeyEnvVar?: HermesUpstreamEnvKey;
    readonly hermesHome?: string;
  } = {}
): Record<string, string> {
  if (options.apiKey !== undefined) {
    const envKey = options.apiKeyEnvVar ?? "OPENROUTER_API_KEY";
    const scoped: Record<string, string> = {};
    for (const [name, value] of Object.entries(env)) {
      if (!HERMES_STRIPPED_ACCOUNT_ENV_SET.has(name)) {
        scoped[name] = value;
      }
    }
    const isolatedHome = isolatedAccountDir(
      "hermes",
      `${envKey}:${options.apiKey}`,
      env
    );
    writePrivateFileAtomic(
      isolatedHome,
      ".env",
      buildHermesNeutralizationDotenv(envKey)
    );
    scoped[envKey] = options.apiKey;
    scoped.HERMES_HOME = isolatedHome;
    return scoped;
  }
  if (options.hermesHome !== undefined) {
    const scoped: Record<string, string> = {};
    for (const [name, value] of Object.entries(env)) {
      if (!HERMES_STRIPPED_ACCOUNT_ENV_SET.has(name)) {
        scoped[name] = value;
      }
    }
    scoped.HERMES_HOME = options.hermesHome;
    return scoped;
  }
  const scoped: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (name !== "HERMES_YOLO_MODE") {
      scoped[name] = value;
    }
  }
  return scoped;
}

export function createLocalHermesDriver(options: {
  readonly apiKey?: string;
  readonly apiKeyEnvVar?: HermesUpstreamEnvKey;
  readonly binPath: string | null;
  readonly hermesHome?: string;
  readonly mcpTransport?: "http" | "stdio";
  readonly upstreamProvider?: HermesUpstreamProvider;
}): LocalDriver {
  return async (input) => {
    const { createHermesDriver } = await import(
      "@foundry/models/providers/hermes"
    );
    const hermesEnv = localHermesEnvironment(input.env, {
      ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
      ...(options.apiKeyEnvVar === undefined
        ? {}
        : { apiKeyEnvVar: options.apiKeyEnvVar }),
      ...(options.hermesHome === undefined
        ? {}
        : { hermesHome: options.hermesHome }),
    });
    return createHermesDriver({
      agentId: input.agentId,
      binPath: options.binPath ?? "hermes-acp",
      cwd: input.cwd,
      env: hermesEnv,
      instructions: input.instructions,
      mcpTransport: options.mcpTransport ?? "http",
      modelId: input.modelId,
      spawn: localSpawn(hermesEnv),
      ...(options.upstreamProvider === undefined
        ? {}
        : { upstreamProvider: options.upstreamProvider }),
    });
  };
}
