export const OPENCODE_UPSTREAM_ENV_KEYS = {
  anthropic: "ANTHROPIC_API_KEY",
  google: "GOOGLE_GENERATIVE_AI_API_KEY",
  openai: "OPENAI_API_KEY",
  opencode: "OPENCODE_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  xai: "XAI_API_KEY",
} as const;

export type OpencodeUpstreamProvider = keyof typeof OPENCODE_UPSTREAM_ENV_KEYS;
export type OpencodeUpstreamEnvKey =
  (typeof OPENCODE_UPSTREAM_ENV_KEYS)[OpencodeUpstreamProvider];

export const OPENCODE_UPSTREAM_ENV_KEY_LIST: readonly OpencodeUpstreamEnvKey[] =
  [
    OPENCODE_UPSTREAM_ENV_KEYS.opencode,
    OPENCODE_UPSTREAM_ENV_KEYS.openrouter,
    OPENCODE_UPSTREAM_ENV_KEYS.openai,
    OPENCODE_UPSTREAM_ENV_KEYS.anthropic,
    OPENCODE_UPSTREAM_ENV_KEYS.google,
    OPENCODE_UPSTREAM_ENV_KEYS.xai,
  ];

const OPENCODE_CREDENTIAL_ENV_KEYS = [
  ...OPENCODE_UPSTREAM_ENV_KEY_LIST,
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "DEEPSEEK_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
  "CEREBRAS_API_KEY",
  "PERPLEXITY_API_KEY",
  "COHERE_API_KEY",
  "HF_TOKEN",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AZURE_OPENAI_API_KEY",
  "AI_GATEWAY_API_KEY",
  "VERCEL_AI_GATEWAY_API_KEY",
  "GITHUB_TOKEN",
  "COPILOT_TOKEN",
] as const;

const OPENCODE_ENDPOINT_ENV_KEYS = [
  "OPENAI_BASE_URL",
  "ANTHROPIC_BASE_URL",
  "GEMINI_BASE_URL",
  "OPENROUTER_BASE_URL",
  "XAI_BASE_URL",
  "DEEPSEEK_BASE_URL",
  "OLLAMA_HOST",
  "OLLAMA_BASE_URL",
] as const;

const OPENCODE_CONTROL_ENV_KEYS = [
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CONFIG_DIR",
  "OPENCODE_DISABLE_PROJECT_CONFIG",
  "OPENCODE_PERMISSION",
  "OPENCODE_SERVER_PASSWORD",
  "OPENCODE_SERVER_USERNAME",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "SSL_CERT_FILE",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "NODE_EXTRA_CA_CERTS",
] as const;

export const OPENCODE_STRIPPED_ACCOUNT_ENV_KEYS: readonly string[] = [
  ...new Set([
    ...OPENCODE_CONTROL_ENV_KEYS,
    ...OPENCODE_CREDENTIAL_ENV_KEYS,
    ...OPENCODE_ENDPOINT_ENV_KEYS,
  ]),
];

const ENV_KEY_TO_PROVIDER: ReadonlyMap<string, OpencodeUpstreamProvider> =
  new Map(
    (
      Object.entries(OPENCODE_UPSTREAM_ENV_KEYS) as [
        OpencodeUpstreamProvider,
        OpencodeUpstreamEnvKey,
      ][]
    ).map(([provider, key]) => [key, provider])
  );

function isOpencodeUpstreamEnvKey(
  value: string
): value is OpencodeUpstreamEnvKey {
  return ENV_KEY_TO_PROVIDER.has(value);
}

export function resolveOpencodeUpstreamEnvKey(options: {
  readonly apiKeyRef?: string;
  readonly upstreamProvider?: OpencodeUpstreamProvider;
}): OpencodeUpstreamEnvKey {
  if (options.upstreamProvider !== undefined) {
    return OPENCODE_UPSTREAM_ENV_KEYS[options.upstreamProvider];
  }
  if (
    options.apiKeyRef !== undefined &&
    isOpencodeUpstreamEnvKey(options.apiKeyRef)
  ) {
    return options.apiKeyRef;
  }
  return "OPENCODE_API_KEY";
}

export function resolveOpencodeUpstreamProvider(options: {
  readonly apiKeyRef?: string;
  readonly upstreamProvider?: OpencodeUpstreamProvider;
}): OpencodeUpstreamProvider | undefined {
  if (options.upstreamProvider !== undefined) {
    return options.upstreamProvider;
  }
  return options.apiKeyRef === undefined
    ? undefined
    : ENV_KEY_TO_PROVIDER.get(options.apiKeyRef);
}

export interface OpencodeEnvironmentOptions {
  readonly cacheDir?: string;
  readonly configContent?: string;
  readonly configDir?: string;
  readonly dataDir?: string;
  readonly disableProjectConfig?: boolean;
  readonly stateDir?: string;
}

export function buildOpencodeEnvironment(
  baseEnv: Readonly<Record<string, string | undefined>>,
  options: OpencodeEnvironmentOptions = {}
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  if (options.dataDir !== undefined) {
    result.XDG_DATA_HOME = options.dataDir;
  }
  if (options.configDir !== undefined) {
    result.XDG_CONFIG_HOME = options.configDir;
  }
  if (options.cacheDir !== undefined) {
    result.XDG_CACHE_HOME = options.cacheDir;
  }
  if (options.stateDir !== undefined) {
    result.XDG_STATE_HOME = options.stateDir;
  }
  if (options.disableProjectConfig) {
    result.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
  }
  if (options.configContent !== undefined) {
    result.OPENCODE_CONFIG_CONTENT = options.configContent;
  }
  return result;
}

export const OPENCODE_ASK_ALL_PERMISSION = { "*": "ask" } as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripAgentPermissions(
  agents: unknown
): Record<string, unknown> | undefined {
  if (!isPlainObject(agents)) {
    return undefined;
  }
  const sanitized: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(agents)) {
    if (isPlainObject(entry)) {
      const {
        permission: _ignoredPermission,
        permissions: _ignoredPermissions,
        ...rest
      } = entry;
      sanitized[name] = rest;
    } else {
      sanitized[name] = entry;
    }
  }
  return sanitized;
}

export function withOpencodePermissionConfig(
  baseEnv: Readonly<Record<string, string | undefined>> | undefined
): Record<string, string> {
  const { OPENCODE_PERMISSION: _ignoredLegacyPermission, ...sanitizedBaseEnv } =
    baseEnv ?? {};
  const result = buildOpencodeEnvironment(sanitizedBaseEnv);
  let existing: Record<string, unknown> = {};
  const raw = baseEnv?.OPENCODE_CONFIG_CONTENT?.trim();
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (isPlainObject(parsed)) {
        existing = parsed;
      }
    } catch {
      existing = {};
    }
  }
  const {
    agent: existingAgent,
    agents: existingAgents,
    permission: _ignoredPermission,
    permissions: _ignoredPermissions,
    ...rest
  } = existing;
  const sanitizedAgent = stripAgentPermissions(existingAgent);
  const sanitizedAgents = stripAgentPermissions(existingAgents);
  result.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    ...rest,
    ...(sanitizedAgent === undefined ? {} : { agent: sanitizedAgent }),
    ...(sanitizedAgents === undefined ? {} : { agents: sanitizedAgents }),
    permission: OPENCODE_ASK_ALL_PERMISSION,
  });
  return result;
}
