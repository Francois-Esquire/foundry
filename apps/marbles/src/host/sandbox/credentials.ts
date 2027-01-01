import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { execFileRecorded } from "@foundry/lib/node/spawn-record";
import { PI_DEFAULT_MODEL } from "@foundry/models/drivers/pi";
import { codexApiKey } from "@foundry/models/providers/codex";
import { z } from "zod";
import {
  CLI_HARNESSES,
  type CliHarness,
  type CliHarnessDescriptor,
  type SandboxAuth,
  type SandboxAuthenticator,
  type SandboxAuthOptions,
} from "~/lib/managers/cli-harnesses";

const execute = execFileRecorded;
const claudeLogin = z.object({
  claudeAiOauth: z.object({
    accessToken: z.string().min(1),
    expiresAt: z.number(),
  }),
});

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

export interface ClaudeLoginLocation {
  readonly account: string;
  readonly file: string;
  readonly service: string;
}

const KEYCHAIN_ACCOUNT = /^[a-zA-Z0-9._-]+$/;

export function claudeLoginLocation(
  env: Readonly<Record<string, string | undefined>> = {},
  host: { readonly home: string; readonly user: string } = {
    home: homedir(),
    user: userInfo().username,
  }
): ClaudeLoginLocation {
  for (const name of ["HOME", "CLAUDE_CONFIG_DIR"] as const) {
    const value = env[name];
    if (value !== undefined && !isAbsolute(value)) {
      throw unlocatable(name);
    }
  }
  const secureDir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  if (secureDir && !isAbsolute(secureDir)) {
    throw unlocatable("CLAUDE_SECURESTORAGE_CONFIG_DIR");
  }
  const home = env.HOME ?? host.home;
  const config = (env.CLAUDE_CONFIG_DIR ?? join(home, ".claude")).normalize(
    "NFC"
  );
  const secure = env.CLAUDE_SECURESTORAGE_CONFIG_DIR;
  let hashed: string | undefined;
  if (secure === undefined) {
    hashed = env.CLAUDE_CONFIG_DIR ? config : undefined;
  } else {
    hashed = secure ? secure.normalize("NFC") : undefined;
  }
  const suffix = hashed
    ? `-${createHash("sha256").update(hashed).digest("hex").slice(0, 8)}`
    : "";
  const storage =
    secure === undefined
      ? config
      : (secure || join(home, ".claude")).normalize("NFC");
  const user = env.USER ?? host.user;
  return {
    account: KEYCHAIN_ACCOUNT.test(user) ? user : "claude-code-user",
    file: join(storage, ".credentials.json"),
    service: `Claude Code-credentials${suffix}`,
  };
}

function unlocatable(name: string): Error {
  return new Error(
    `This provider's Claude Code login cannot be located: its ${name} is empty or not an absolute path. Make it absolute, or supply CLAUDE_CODE_OAUTH_TOKEN from claude setup-token.`
  );
}

export async function claudeSubscriptionToken(
  options: {
    env?: Readonly<Record<string, string>>;
    platform?: string;
    readKeychain?: (location: ClaudeLoginLocation) => Promise<string>;
    readCredentials?: (path: string) => Promise<string>;
    oauthToken?: string;
  } = {}
): Promise<string> {
  const explicit = options.oauthToken;
  if (explicit) {
    return explicit;
  }
  const location = claudeLoginLocation(options.env);
  const sources: (() => Promise<string>)[] = [];
  if ((options.platform ?? process.platform) === "darwin") {
    const readKeychain =
      options.readKeychain ??
      (async ({ account, service }: ClaudeLoginLocation) =>
        (
          await execute(
            "/usr/bin/security",
            ["find-generic-password", "-a", account, "-w", "-s", service],
            options.env ? { env: { ...options.env } } : {}
          )
        ).stdout);
    sources.push(() => readKeychain(location));
  }
  const readCredentials =
    options.readCredentials ?? ((path: string) => readFile(path, "utf8"));
  sources.push(() => readCredentials(location.file));
  for (const read of sources) {
    let login: ReturnType<typeof claudeLogin.safeParse>;
    try {
      login = claudeLogin.safeParse(JSON.parse(await read()));
    } catch {
      continue;
    }
    if (
      login.success &&
      login.data.claudeAiOauth.expiresAt > Date.now() + 60_000
    ) {
      return login.data.claudeAiOauth.accessToken;
    }
  }
  throw new Error(
    "Claude Code subscription login is unavailable or expired. Sign in with Claude Code on the host, or supply CLAUDE_CODE_OAUTH_TOKEN from claude setup-token."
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

function endpoint(name: string, value?: string): URL | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  const url = URL.parse(value.trim());
  if (!(url && ["http:", "https:"].includes(url.protocol))) {
    throw new Error(
      `Invalid ${name} for sandbox sessions. Use an absolute HTTP or HTTPS URL.`
    );
  }
  return url;
}

function claudeApiKey(apiKey: string, env?: Readonly<Record<string, string>>) {
  const baseURL = env?.ANTHROPIC_BASE_URL?.trim();
  endpoint("ANTHROPIC_BASE_URL", baseURL);
  return { apiKey, kind: "apiKey" as const, ...(baseURL ? { baseURL } : {}) };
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
          ? claudeApiKey(options.apiKey, options.env)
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

async function authenticateClaudeCode(
  options: SandboxAuthOptions
): Promise<SandboxAuth<"claude-code">> {
  if (options.oauthToken) {
    return { kind: "oauth", token: options.oauthToken };
  }
  if (
    CLOUD_ROUTES.some((name) => isEnabled(options.env?.[name])) ||
    options.env?.ANTHROPIC_AUTH_TOKEN?.trim()
  ) {
    throw new Error(
      "This Claude Code provider's cloud or bearer-token authentication is unsupported in a sandbox."
    );
  }
  const apiKey = options.env?.ANTHROPIC_API_KEY?.trim();
  const baseURL = options.env?.ANTHROPIC_BASE_URL?.trim();
  if (apiKey) {
    return claudeApiKey(apiKey, options.env);
  }
  if (
    baseURL &&
    endpoint("ANTHROPIC_BASE_URL", baseURL)?.origin !==
      "https://api.anthropic.com"
  ) {
    throw new Error(
      "A custom Claude Code endpoint requires its API key for sandbox sessions."
    );
  }
  return {
    kind: "oauth",
    token: await claudeSubscriptionToken({
      env: options.env,
      oauthToken: options.env?.CLAUDE_CODE_OAUTH_TOKEN,
    }),
  };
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

async function authenticatePi(
  options: SandboxAuthOptions
): Promise<SandboxAuth<"pi">> {
  return {
    apiKey: await piCredential(options.modelId, (model) =>
      execute(
        options.bin ?? "pi",
        ["auth", "print-api-key", "--model", model],
        {
          ...(options.env ? { env: options.env } : {}),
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
    case "oauth":
      return !auth.token.trim();
    default:
      return false;
  }
}
