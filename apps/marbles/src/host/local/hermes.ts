import {
  isolatedAccountDir,
  localSpawn,
  writePrivateFileAtomic,
} from "~/host/local/drivers";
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

export const HERMES_CREDENTIAL_ENV_KEYS = [
  ...HERMES_UPSTREAM_ENV_KEY_LIST,
  "GOOGLE_API_KEY",
  "ANTHROPIC_TOKEN",
  "AZURE_ANTHROPIC_KEY",
  "AZURE_FOUNDRY_API_KEY",
  "GLM_API_KEY",
  "ZAI_API_KEY",
  "Z_AI_API_KEY",
  "DEEPSEEK_API_KEY",
  "NOUS_API_KEY",
  "NVIDIA_API_KEY",
  "LM_API_KEY",
  "KIMI_API_KEY",
  "KIMI_CN_API_KEY",
  "STEPFUN_API_KEY",
  "ARCEEAI_API_KEY",
  "GMI_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CN_API_KEY",
  "OLLAMA_API_KEY",
  "DASHSCOPE_API_KEY",
  "HF_TOKEN",
  "AI_GATEWAY_API_KEY",
  "OPENCODE_API_KEY",
  "KILOCODE_API_KEY",
  "XIAOMI_API_KEY",
  "TENCENT_API_KEY",
] as const;

export const HERMES_ENDPOINT_ENV_KEYS = [
  "OPENAI_BASE_URL",
  "OPENROUTER_BASE_URL",
  "CUSTOM_BASE_URL",
  "ANTHROPIC_BASE_URL",
  "GEMINI_BASE_URL",
  "XAI_BASE_URL",
  "LM_BASE_URL",
  "OLLAMA_BASE_URL",
  "NOUS_BASE_URL",
  "NOUS_INFERENCE_BASE_URL",
  "HERMES_BASE_URL",
  "HERMES_INFERENCE_BASE_URL",
  "AZURE_FOUNDRY_BASE_URL",
  "GLM_BASE_URL",
  "KIMI_BASE_URL",
  "STEPFUN_BASE_URL",
  "ARCEE_BASE_URL",
  "GMI_BASE_URL",
  "NVIDIA_BASE_URL",
  "DEEPSEEK_BASE_URL",
] as const;

const HERMES_CONTROL_ENV_KEYS = [
  "HERMES_HOME",
  "HERMES_ACCEPT_HOOKS",
  "HERMES_YOLO_MODE",
  "HERMES_INFERENCE_PROVIDER",
  "HERMES_INFERENCE_MODEL",
  "HERMES_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  "SSL_CERT_FILE",
] as const;

export const HERMES_STRIPPED_ACCOUNT_ENV_KEYS: readonly string[] = [
  ...new Set([
    ...HERMES_CONTROL_ENV_KEYS,
    ...HERMES_CREDENTIAL_ENV_KEYS,
    ...HERMES_ENDPOINT_ENV_KEYS,
  ]),
];

const HERMES_HOME_STRIPPED_ENV_KEYS: ReadonlySet<string> = new Set([
  "HERMES_YOLO_MODE",
  "HERMES_INFERENCE_PROVIDER",
  "HERMES_INFERENCE_MODEL",
  "HERMES_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
  ...HERMES_CREDENTIAL_ENV_KEYS,
  ...HERMES_ENDPOINT_ENV_KEYS,
]);

const HERMES_DOTENV_NEUTRALIZED_KEYS: readonly string[] = [
  ...new Set([
    ...HERMES_CREDENTIAL_ENV_KEYS,
    ...HERMES_ENDPOINT_ENV_KEYS,
    "HERMES_YOLO_MODE",
    "HERMES_INFERENCE_PROVIDER",
    "HERMES_INFERENCE_MODEL",
    "HERMES_CA_BUNDLE",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "SSL_CERT_FILE",
  ]),
];

const HERMES_STRIPPED_ACCOUNT_ENV_SET: ReadonlySet<string> = new Set(
  HERMES_STRIPPED_ACCOUNT_ENV_KEYS
);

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

export function buildHermesNeutralizationDotenv(allowedKey?: string): string {
  const lines = HERMES_DOTENV_NEUTRALIZED_KEYS.filter(
    (key) => key !== allowedKey
  ).map((key) => `${key}=`);
  return `${lines.join("\n")}\n`;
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
      if (!HERMES_HOME_STRIPPED_ENV_KEYS.has(name)) {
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
