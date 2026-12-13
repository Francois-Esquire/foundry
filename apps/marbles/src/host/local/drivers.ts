import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  FOUNDRY_ROOT_DIR,
  FOUNDRY_ROOT_ENV,
  resolveFoundryPaths,
} from "@foundry/core/paths";
import {
  ensureOwnedDirectory,
  ensurePrivateDirectory,
  writePrivateFileAtomic,
} from "@foundry/lib/node/atomic-file";
import type { CliSpawn } from "@foundry/models";
import { nodeCliSpawn } from "@foundry/models/node";
import type { LocalDriver } from "~/lib/providers/plugins";

const LOCAL_PI_NATIVE_TOOLS = [
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
] as const;

const ACCOUNT_NAMESPACE_PATTERN = /^[a-z0-9-]+$/;

export function localSpawn(
  baseEnv: Readonly<Record<string, string>>
): CliSpawn {
  return nodeCliSpawn({ baseEnv });
}

function claudeEnvOverlay(
  target: Readonly<Record<string, string>>
): Record<string, string | undefined> {
  const overlay: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !Object.hasOwn(target, name)) {
      overlay[name] = undefined;
    }
  }
  for (const [name, value] of Object.entries(target)) {
    overlay[name] = value;
  }
  return overlay;
}

const CLAUDE_DRIVER_ENV_KEYS = new Set([
  "CLAUDE_CODE_PROMPT_CACHE_TTL",
  "MCP_CONNECTION_NONBLOCKING",
]);

function scopedClaudeProcessEnv(
  requested: Readonly<Record<string, string | undefined>>,
  target: Readonly<Record<string, string>>
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(requested)) {
    if (value === undefined) {
      continue;
    }
    if (
      Object.hasOwn(target, name) ||
      CLAUDE_DRIVER_ENV_KEYS.has(name) ||
      process.env[name] !== value
    ) {
      env[name] = value;
    }
  }
  for (const [name, value] of Object.entries(target)) {
    env[name] = value;
  }
  return env;
}

export function createLocalClaudeCodeDriver(options: {
  readonly binPath: string | null;
  readonly effort?: "low" | "medium" | "high" | "xhigh" | "max";
  readonly promptCacheTtl?: "5m" | "1h";
}): LocalDriver {
  return async (input) => {
    const { createClaudeCodeDriver, spawnRecordedCli } = await import(
      "@foundry/models/providers/claude-code"
    );
    return createClaudeCodeDriver({
      agentId: input.agentId,
      cwd: input.cwd,
      modelId: input.modelId,
      ...(options.promptCacheTtl === undefined
        ? {}
        : { promptCacheTtl: options.promptCacheTtl }),
      settings: {
        ...(options.effort === undefined ? {} : { effort: options.effort }),
        env: claudeEnvOverlay(input.env),
        ...(options.binPath === null
          ? {}
          : { pathToClaudeCodeExecutable: options.binPath }),
        systemPrompt: input.instructions
          ? {
              append: input.instructions,
              preset: "claude_code" as const,
              snapshot: true,
              type: "preset" as const,
            }
          : {
              preset: "claude_code" as const,
              snapshot: true,
              type: "preset" as const,
            },
      },
      spawnClaudeCodeProcess: (request) =>
        spawnRecordedCli({
          ...request,
          env: scopedClaudeProcessEnv(request.env, input.env),
        }),
    });
  };
}

export function isolatedAccountDir(
  namespace: string,
  secret: string,
  env: Readonly<Record<string, string>>
): string {
  if (!ACCOUNT_NAMESPACE_PATTERN.test(namespace)) {
    throw new Error(`Invalid account namespace: "${namespace}".`);
  }
  const foundryRoot = env[FOUNDRY_ROOT_ENV];
  const home = env.HOME ? resolve(env.HOME) : homedir();
  const base = foundryRoot
    ? resolve(foundryRoot)
    : join(home, FOUNDRY_ROOT_DIR);
  ensureOwnedDirectory(base, { recursive: true });
  const { marbles: state } = resolveFoundryPaths(base, sep);
  ensureOwnedDirectory(state);
  const accountsRoot = join(state, "accounts");
  ensurePrivateDirectory(accountsRoot);
  const namespaceDir = join(accountsRoot, namespace);
  ensurePrivateDirectory(namespaceDir);
  const digest = createHash("sha256")
    .update(`${namespace}:${secret}`)
    .digest("hex")
    .slice(0, 24);
  const accountDir = join(namespaceDir, digest);
  ensurePrivateDirectory(accountDir);
  return accountDir;
}

function isolatedCodexHome(
  apiKey: string,
  env: Readonly<Record<string, string>>
): string {
  const dir = isolatedAccountDir("codex", apiKey, env);
  writePrivateFileAtomic(
    dir,
    "config.toml",
    'cli_auth_credentials_store = "ephemeral"\n'
  );
  return dir;
}

export function createLocalCodexDriver(options: {
  readonly binPath: string | null;
  readonly subscription?: boolean;
}): LocalDriver {
  return async (input) => {
    const [{ createCodexDriver }, { codexApiKey }] = await Promise.all([
      import("@foundry/models/drivers/codex"),
      import("@foundry/models/providers/codex"),
    ]);
    const apiKey = codexApiKey(input.env);
    const codexEnv = apiKey
      ? { ...input.env, CODEX_HOME: isolatedCodexHome(apiKey, input.env) }
      : input.env;
    return createCodexDriver({
      agentId: input.agentId,
      ...(apiKey ? { apiKey } : {}),
      binPath: options.binPath ?? "codex",
      cwd: input.cwd,
      env: codexEnv,
      instructions: input.instructions,
      modelId: input.modelId,
      ...(!apiKey && options.subscription ? { requireSubscription: true } : {}),
      spawn: localSpawn(codexEnv),
    });
  };
}

function localPiEnvironment(
  env: Readonly<Record<string, string>>,
  apiKey?: string
): Record<string, string> {
  const scoped: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (name !== "FOUNDRY_PI_API_KEY") {
      scoped[name] = value;
    }
  }
  scoped.PI_SKIP_VERSION_CHECK ??= "1";
  scoped.PI_TELEMETRY ??= "0";
  if (apiKey !== undefined) {
    scoped.FOUNDRY_PI_API_KEY = apiKey;
    scoped.PI_CODING_AGENT_DIR = isolatedAccountDir("pi", apiKey, env);
  }
  return scoped;
}

function localPiSessionDirectory(
  env: Readonly<Record<string, string>>
): string | undefined {
  if (env.PI_CODING_AGENT_DIR) {
    return join(env.PI_CODING_AGENT_DIR, "sessions");
  }
  if (env.HOME) {
    return join(env.HOME, ".pi", "agent", "sessions");
  }
  return undefined;
}

export function createLocalPiDriver(options: {
  readonly apiKey?: string;
  readonly binPath: string | null;
}): LocalDriver {
  return async (input) => {
    const { createLocalPiExtensionWriter, createPiDriver } = await import(
      "@foundry/models/providers/pi"
    );
    const piEnv = localPiEnvironment(input.env, options.apiKey);
    const sessionDirectory = localPiSessionDirectory(piEnv);
    return createPiDriver({
      agentId: input.agentId,
      binPath: options.binPath ?? "pi",
      cwd: input.cwd,
      env: piEnv,
      instructions: input.instructions,
      modelId: input.modelId,
      nativeTools: LOCAL_PI_NATIVE_TOOLS,
      ...(sessionDirectory === undefined ? {} : { sessionDirectory }),
      spawn: localSpawn(piEnv),
      writeExtension: createLocalPiExtensionWriter(),
    });
  };
}
