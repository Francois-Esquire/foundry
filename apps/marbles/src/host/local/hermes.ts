import { isolatedAccountDir, localSpawn } from "~/host/local/drivers";
import type { LocalDriver } from "~/lib/providers/plugins";

export const HERMES_UPSTREAM_ENV_KEYS = {
  anthropic: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_API_KEY",
  openai: "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  xai: "XAI_API_KEY",
} as const;

export type HermesUpstreamProvider = keyof typeof HERMES_UPSTREAM_ENV_KEYS;
export type HermesUpstreamEnvKey =
  (typeof HERMES_UPSTREAM_ENV_KEYS)[HermesUpstreamProvider];

export const HERMES_UPSTREAM_ENV_KEY_LIST: readonly HermesUpstreamEnvKey[] = [
  "OPENROUTER_API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "XAI_API_KEY",
];

const HERMES_UPSTREAM_ENV_KEY_SET: ReadonlySet<string> = new Set(
  HERMES_UPSTREAM_ENV_KEY_LIST
);

const ENV_KEY_TO_PROVIDER: Readonly<
  Record<HermesUpstreamEnvKey, HermesUpstreamProvider>
> = {
  ANTHROPIC_API_KEY: "anthropic",
  GEMINI_API_KEY: "gemini",
  OPENAI_API_KEY: "openai",
  OPENROUTER_API_KEY: "openrouter",
  XAI_API_KEY: "xai",
};

function isHermesUpstreamEnvKey(value: string): value is HermesUpstreamEnvKey {
  return HERMES_UPSTREAM_ENV_KEY_SET.has(value);
}

export function resolveHermesUpstreamEnvKey(options: {
  readonly apiKeyRef?: string;
  readonly upstreamProvider?: HermesUpstreamProvider;
}): HermesUpstreamEnvKey {
  if (options.upstreamProvider !== undefined) {
    return HERMES_UPSTREAM_ENV_KEYS[options.upstreamProvider];
  }
  if (
    options.apiKeyRef !== undefined &&
    isHermesUpstreamEnvKey(options.apiKeyRef)
  ) {
    return options.apiKeyRef;
  }
  return "OPENROUTER_API_KEY";
}

export function resolveHermesUpstreamProvider(options: {
  readonly apiKeyRef?: string;
  readonly upstreamProvider?: HermesUpstreamProvider;
}): HermesUpstreamProvider | undefined {
  if (options.upstreamProvider !== undefined) {
    return options.upstreamProvider;
  }
  if (
    options.apiKeyRef !== undefined &&
    isHermesUpstreamEnvKey(options.apiKeyRef)
  ) {
    return ENV_KEY_TO_PROVIDER[options.apiKeyRef];
  }
  return undefined;
}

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
      if (name !== "HERMES_HOME" && !HERMES_UPSTREAM_ENV_KEY_SET.has(name)) {
        scoped[name] = value;
      }
    }
    scoped[envKey] = options.apiKey;
    scoped.HERMES_HOME = isolatedAccountDir(
      "hermes",
      `${envKey}:${options.apiKey}`,
      env
    );
    return scoped;
  }
  if (options.hermesHome !== undefined) {
    const scoped: Record<string, string> = {};
    for (const [name, value] of Object.entries(env)) {
      if (!HERMES_UPSTREAM_ENV_KEY_SET.has(name)) {
        scoped[name] = value;
      }
    }
    scoped.HERMES_HOME = options.hermesHome;
    return scoped;
  }
  return { ...env };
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
