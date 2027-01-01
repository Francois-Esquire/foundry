import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { execFileRecorded } from "@foundry/lib/node/spawn-record";
import { PI_DEFAULT_MODEL } from "@foundry/models/drivers/pi";
import { codexApiKey } from "@foundry/models/providers/codex";
import { z } from "zod";
import { loadTrustedClaudeHostSettings } from "~/host/claude-settings";
import {
  CLI_HARNESSES,
  type CliHarness,
  type CliHarnessDescriptor,
  type SandboxAuth,
  type SandboxAuthenticator,
  type SandboxAuthOptions,
} from "~/lib/managers/cli-harnesses";

const execute = execFileRecorded;

const codexLogin = z.object({
  auth_mode: z.enum(["chatgpt", "chatgptAuthTokens"]).optional(),
  OPENAI_API_KEY: z.null().optional(),
  tokens: z.object({
    access_token: z.string().min(1),
    account_id: z.string().min(1),
  }),
});

export async function codexSubscriptionTokens(
  env?: Readonly<Record<string, string>>
): Promise<{ accessToken: string; chatgptAccountId: string }> {
  const dir = env?.CODEX_HOME ?? join(env?.HOME ?? homedir(), ".codex");
  const authPath = join(dir, "auth.json");
  let raw: string;
  try {
    raw = await readFile(authPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      throw new Error(
        "Codex subscription login is unavailable. Sign in with Codex on the host before starting a sandbox session.",
        { cause: error }
      );
    }
    throw new Error(`Failed to read Codex credentials from ${authPath}.`, {
      cause: error,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Failed to parse Codex credentials in ${authPath}.`, {
      cause: error,
    });
  }
  const login = codexLogin.safeParse(parsed);
  if (login.success) {
    return {
      accessToken: login.data.tokens.access_token,
      chatgptAccountId: login.data.tokens.account_id,
    };
  }
  throw new Error(
    "Codex subscription login is unavailable. Sign in with Codex on the host before starting a sandbox session."
  );
}

export interface HostCliHarnessDescriptor<H extends CliHarness>
  extends CliHarnessDescriptor<H> {
  authenticate(options: SandboxAuthOptions): Promise<SandboxAuth<H>>;
}

type HarnessAuthenticators = {
  readonly [H in CliHarness]: SandboxAuthenticator<H>;
};

const CLOUD_ROUTES = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

function isEnabled(value?: string): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

function endpoint(name: string, value?: string): URL | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  const url = URL.parse(value.trim());
  const allowedProtocol =
    url?.protocol === "https:" ||
    (url?.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname));
  if (!allowedProtocol || url.username || url.password) {
    throw new Error(
      `Invalid ${name} for sandbox sessions. Use an HTTPS URL without embedded credentials (HTTP is permitted only for localhost).`
    );
  }
  return url;
}

const CLAUDE_MODEL_ENV_KEYS = [
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
] as const;

function pickDefined(
  env: Readonly<Record<string, string | undefined>>,
  keys: readonly string[]
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) {
      out[key] = value;
    }
  }
  return out;
}

function claudeApiKey(
  apiKey: string,
  env?: Readonly<Record<string, string | undefined>>,
  options?: { readonly inheritCustomHeaders?: boolean }
) {
  const baseURL = env?.ANTHROPIC_BASE_URL?.trim();
  endpoint("ANTHROPIC_BASE_URL", baseURL);
  const customHeaders =
    options?.inheritCustomHeaders === false
      ? undefined
      : env?.ANTHROPIC_CUSTOM_HEADERS?.trim();
  const modelEnv = env ? pickDefined(env, CLAUDE_MODEL_ENV_KEYS) : {};
  return {
    apiKey,
    ...(baseURL ? { baseURL } : {}),
    ...(customHeaders ? { customHeaders } : {}),
    ...(Object.keys(modelEnv).length > 0 ? { modelEnv } : {}),
    kind: "apiKey" as const,
  };
}

function claudeBearerToken(
  token: string,
  env: Readonly<Record<string, string | undefined>>
): SandboxAuth<"claude-code"> {
  const baseURL = env.ANTHROPIC_BASE_URL?.trim();
  endpoint("ANTHROPIC_BASE_URL", baseURL);
  const customHeaders = env.ANTHROPIC_CUSTOM_HEADERS?.trim();
  const modelEnv = pickDefined(env, CLAUDE_MODEL_ENV_KEYS);
  return {
    ...(baseURL ? { baseURL } : {}),
    ...(customHeaders ? { customHeaders } : {}),
    ...(Object.keys(modelEnv).length > 0 ? { modelEnv } : {}),
    kind: "bearer",
    token,
  };
}

function resolveBedrockAuth(
  env: Readonly<Record<string, string | undefined>>
): SandboxAuth<"claude-code"> {
  endpoint("ANTHROPIC_BEDROCK_BASE_URL", env.ANTHROPIC_BEDROCK_BASE_URL);
  const skipAuth = isEnabled(env.CLAUDE_CODE_SKIP_BEDROCK_AUTH);
  const hasBearer = Boolean(env.AWS_BEARER_TOKEN_BEDROCK?.trim());
  const hasStaticKeys = Boolean(
    env.AWS_ACCESS_KEY_ID?.trim() && env.AWS_SECRET_ACCESS_KEY?.trim()
  );
  if (!(skipAuth || hasBearer || hasStaticKeys)) {
    throw new Error(
      "Claude Code Bedrock sandbox sessions require AWS_BEARER_TOKEN_BEDROCK, AWS_ACCESS_KEY_ID with AWS_SECRET_ACCESS_KEY, or CLAUDE_CODE_SKIP_BEDROCK_AUTH=1."
    );
  }
  let authKeys: readonly string[];
  if (skipAuth) {
    authKeys = ["CLAUDE_CODE_SKIP_BEDROCK_AUTH"];
  } else if (hasBearer) {
    authKeys = ["AWS_BEARER_TOKEN_BEDROCK"];
  } else {
    authKeys = [
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
    ];
  }
  return {
    env: {
      CLAUDE_CODE_USE_BEDROCK: "1",
      ...pickDefined(env, [
        "AWS_REGION",
        "AWS_DEFAULT_REGION",
        "ANTHROPIC_BEDROCK_BASE_URL",
        "ANTHROPIC_CUSTOM_HEADERS",
        ...authKeys,
        ...CLAUDE_MODEL_ENV_KEYS,
      ]),
    },
    kind: "cloud",
    provider: "bedrock",
  };
}

function resolveFoundryAuth(
  env: Readonly<Record<string, string | undefined>>
): SandboxAuth<"claude-code"> {
  endpoint("ANTHROPIC_FOUNDRY_BASE_URL", env.ANTHROPIC_FOUNDRY_BASE_URL);
  const skipAuth = isEnabled(env.CLAUDE_CODE_SKIP_FOUNDRY_AUTH);
  const hasKey = Boolean(env.ANTHROPIC_FOUNDRY_API_KEY?.trim());
  const hasTarget = Boolean(
    env.ANTHROPIC_FOUNDRY_RESOURCE?.trim() ||
      env.ANTHROPIC_FOUNDRY_BASE_URL?.trim()
  );
  if (!(hasTarget && (hasKey || skipAuth))) {
    throw new Error(
      "Claude Code Microsoft Foundry sandbox sessions require ANTHROPIC_FOUNDRY_RESOURCE (or ANTHROPIC_FOUNDRY_BASE_URL) and ANTHROPIC_FOUNDRY_API_KEY (or CLAUDE_CODE_SKIP_FOUNDRY_AUTH=1)."
    );
  }
  const authKeys = skipAuth
    ? (["CLAUDE_CODE_SKIP_FOUNDRY_AUTH"] as const)
    : (["ANTHROPIC_FOUNDRY_API_KEY"] as const);
  return {
    env: {
      CLAUDE_CODE_USE_FOUNDRY: "1",
      ...pickDefined(env, [
        "ANTHROPIC_FOUNDRY_RESOURCE",
        "ANTHROPIC_FOUNDRY_BASE_URL",
        "ANTHROPIC_CUSTOM_HEADERS",
        ...authKeys,
        ...CLAUDE_MODEL_ENV_KEYS,
      ]),
    },
    kind: "cloud",
    provider: "foundry",
  };
}

function resolveClaudeCloudAuth(
  env: Readonly<Record<string, string | undefined>>
): SandboxAuth<"claude-code"> | undefined {
  const enabled = CLOUD_ROUTES.filter((name) => isEnabled(env[name]));
  if (enabled.length === 0) {
    return undefined;
  }
  if (enabled.length > 1) {
    throw new Error(
      "Multiple Claude Code cloud providers are enabled simultaneously; enable only one of Bedrock or Foundry."
    );
  }
  const [route] = enabled;
  if (route === "CLAUDE_CODE_USE_BEDROCK") {
    return resolveBedrockAuth(env);
  }
  if (route === "CLAUDE_CODE_USE_FOUNDRY") {
    return resolveFoundryAuth(env);
  }
  throw new Error(
    "Claude Code Vertex AI is unsupported in sandboxes because Marbles does not copy host GCP application-default credentials into sandboxes."
  );
}

function checkCodexRoute(
  env: Readonly<Record<string, string | undefined>> = {}
) {
  const baseURL = env.OPENAI_BASE_URL?.trim();
  const url = baseURL ? endpoint("OPENAI_BASE_URL", baseURL) : undefined;
  if (
    (url &&
      ![
        "https://api.openai.com/",
        "https://api.openai.com/v1",
        "https://api.openai.com/v1/",
      ].includes(url.href)) ||
    env.AZURE_OPENAI_ENDPOINT?.trim() ||
    env.AZURE_OPENAI_API_KEY?.trim()
  ) {
    throw new Error(
      "This Codex provider's custom endpoint is unsupported in a sandbox."
    );
  }
}

function verifiedAuth<H extends CliHarness>(
  harness: H,
  authenticate: SandboxAuthenticator<H>
): SandboxAuthenticator<H> {
  return async (options) => {
    if (harness === "codex") {
      checkCodexRoute(options.env);
    }
    let auth: SandboxAuth<H>;
    if (options.apiKey) {
      auth = (
        harness === "claude-code"
          ? claudeApiKey(options.apiKey, options.env, {
              inheritCustomHeaders: false,
            })
          : { apiKey: options.apiKey, kind: "apiKey" }
      ) as SandboxAuth<H>;
    } else {
      auth = await authenticate(options);
    }
    if (isBlank(auth)) {
      throw new Error(
        `${harness} requires explicit per-session authentication.`
      );
    }
    return auth;
  };
}

function hasCustomAnthropicBaseURL(
  env: Readonly<Record<string, string | undefined>>
): boolean {
  const baseURL = env.ANTHROPIC_BASE_URL?.trim();
  if (!baseURL) {
    return false;
  }
  return (
    endpoint("ANTHROPIC_BASE_URL", baseURL)?.origin !==
    "https://api.anthropic.com"
  );
}

async function authenticateClaudeCode(
  options: SandboxAuthOptions
): Promise<SandboxAuth<"claude-code">> {
  if (options.oauthToken) {
    return { kind: "oauth", token: options.oauthToken };
  }
  const hostEnv: Readonly<Record<string, string | undefined>> =
    options.env ?? {};
  const trusted = options.ignoreHostSettings
    ? { env: {} }
    : await loadTrustedClaudeHostSettings(hostEnv);
  const mergedLookup: Readonly<Record<string, string | undefined>> = {
    ...trusted.env,
    ...hostEnv,
  };

  if (CLOUD_ROUTES.some((name) => isEnabled(hostEnv[name]))) {
    const cloud = resolveClaudeCloudAuth(mergedLookup);
    if (cloud) {
      return cloud;
    }
  }
  const explicitApiKey = hostEnv.ANTHROPIC_API_KEY?.trim();
  if (explicitApiKey) {
    return claudeApiKey(explicitApiKey, mergedLookup);
  }
  const explicitBearer = hostEnv.ANTHROPIC_AUTH_TOKEN?.trim();
  if (explicitBearer) {
    return claudeBearerToken(explicitBearer, mergedLookup);
  }
  const explicitOauthToken = hostEnv.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  if (explicitOauthToken) {
    if (hasCustomAnthropicBaseURL(mergedLookup)) {
      throw new Error(
        "A custom Claude Code endpoint requires its API key or auth token for sandbox sessions."
      );
    }
    return {
      kind: "oauth",
      token: explicitOauthToken,
    };
  }
  const sandboxAuthDir = options.sandboxAuthDir?.trim();
  if (sandboxAuthDir) {
    if (hasCustomAnthropicBaseURL(hostEnv)) {
      throw new Error(
        "A custom Claude Code endpoint requires its API key or auth token for sandbox sessions."
      );
    }
    return {
      configDir: sandboxAuthDir,
      kind: "sandbox-login",
    };
  }

  const cloudAuth = resolveClaudeCloudAuth(mergedLookup);
  if (cloudAuth) {
    return cloudAuth;
  }
  const settingsApiKey = mergedLookup.ANTHROPIC_API_KEY?.trim();
  if (settingsApiKey) {
    return claudeApiKey(settingsApiKey, mergedLookup);
  }
  const bearerToken = mergedLookup.ANTHROPIC_AUTH_TOKEN?.trim();
  if (bearerToken) {
    return claudeBearerToken(bearerToken, mergedLookup);
  }
  if (hasCustomAnthropicBaseURL(mergedLookup)) {
    throw new Error(
      "A custom Claude Code endpoint requires its API key or auth token for sandbox sessions."
    );
  }
  throw new Error(
    'Claude Code sandbox is not signed in. Run "marbles providers login claude-code" and pass auth: "claude-code" on the sandbox, set an API key / corporate settings.json, or supply oauthToken / CLAUDE_CODE_OAUTH_TOKEN from "claude setup-token".'
  );
}

async function authenticateCodex(
  options: SandboxAuthOptions
): Promise<SandboxAuth<"codex">> {
  const apiKey = codexApiKey(options.env);
  return apiKey
    ? { apiKey, kind: "apiKey" }
    : {
        kind: "chatgpt",
        tokens: await codexSubscriptionTokens(options.env),
      };
}

async function assertPiSandboxNotOauth(
  modelId: string | undefined,
  env?: Readonly<Record<string, string>>
): Promise<void> {
  const vendor = (modelId ?? PI_DEFAULT_MODEL).split("/")[0]?.trim();
  if (!vendor) {
    return;
  }
  const agentDir =
    env?.PI_CODING_AGENT_DIR?.trim() ||
    join(env?.HOME ?? homedir(), ".pi", "agent");
  let raw: string;
  try {
    raw = await readFile(join(agentDir, "auth.json"), "utf8");
  } catch {
    return;
  }
  try {
    const parsed = JSON.parse(raw) as Record<
      string,
      { type?: string } | undefined
    > | null;
    if (
      parsed &&
      typeof parsed === "object" &&
      parsed[vendor]?.type === "oauth"
    ) {
      throw new Error(
        `Pi sandbox sessions require an API key for "${vendor}" and do not forward saved OAuth logins.`
      );
    }
  } catch (error) {
    if (
      error instanceof Error &&
      error.message.includes("do not forward saved OAuth logins")
    ) {
      throw error;
    }
  }
}

async function authenticatePi(
  options: SandboxAuthOptions
): Promise<SandboxAuth<"pi">> {
  await assertPiSandboxNotOauth(options.modelId, options.env);
  const sanitizedEnv = options.env
    ? Object.fromEntries(
        Object.entries(options.env).filter(
          ([key]) => key !== "ANTHROPIC_OAUTH_TOKEN"
        )
      )
    : undefined;
  return {
    apiKey: await piCredential(options.modelId, (model) =>
      execute(
        options.bin ?? "pi",
        ["auth", "print-api-key", "--model", model],
        {
          ...(sanitizedEnv ? { env: sanitizedEnv } : {}),
          maxBuffer: 64 * 1024,
          timeout: 30_000,
        }
      ).then(({ stdout }) => stdout)
    ),
    kind: "apiKey",
  };
}

export const SANDBOX_HARNESSES: {
  readonly [H in CliHarness]: HostCliHarnessDescriptor<H>;
} = {
  "claude-code": {
    ...CLI_HARNESSES["claude-code"],
    authenticate: verifiedAuth("claude-code", authenticateClaudeCode),
  },
  codex: {
    ...CLI_HARNESSES.codex,
    authenticate: verifiedAuth("codex", authenticateCodex),
  },
  pi: {
    ...CLI_HARNESSES.pi,
    authenticate: verifiedAuth("pi", authenticatePi),
  },
};

export async function piCredential(
  modelId = PI_DEFAULT_MODEL,
  readKey: (model: string) => Promise<string> = async (model) =>
    (
      await execute("pi", ["auth", "print-api-key", "--model", model], {
        maxBuffer: 64 * 1024,
        timeout: 30_000,
      })
    ).stdout
): Promise<string> {
  let key: string;
  try {
    key = (await readKey(modelId)).trim();
  } catch {
    key = "";
  }
  if (key) {
    return key;
  }
  throw new Error(
    "Pi login is unavailable. Sign in with Pi on the host or supply a per-session API key."
  );
}

export async function sandboxAuth<H extends CliHarness>(
  harness: H,
  options: SandboxAuthOptions,
  authenticators?: Partial<HarnessAuthenticators>
): Promise<SandboxAuth<H>> {
  const override = authenticators?.[harness];
  if (override) {
    return await verifiedAuth(harness, override)(options);
  }
  return await SANDBOX_HARNESSES[harness].authenticate(options);
}

function isBlank(auth: SandboxAuth): boolean {
  switch (auth.kind) {
    case "apiKey":
      return !auth.apiKey.trim();
    case "bearer":
    case "oauth":
      return !auth.token.trim();
    case "sandbox-login":
      return !auth.configDir.trim();
    default:
      return false;
  }
}
