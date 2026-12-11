import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordGroup } from "@foundry/lib/node/spawn-record";
import type { CliSpawn } from "@foundry/models";
import { nodeCliProcess } from "@foundry/models/node";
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

function localSpawn(baseEnv: Readonly<Record<string, string>>): CliSpawn {
  return async (argv, { cwd, env, signal }) => {
    signal.throwIfAborted();
    const [command, ...args] = argv;
    if (!command) {
      throw new Error("CLI command argv must be non-empty.");
    }
    const child = spawn(command, args, {
      cwd,
      detached: true,
      env: { ...env, ...baseEnv },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stop = recordGroup(child, { signal });
    const handle = nodeCliProcess(child);
    return {
      ...handle,
      kill: async () => {
        await stop();
      },
    };
  };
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

function scopedClaudeProcessEnv(
  requested: Readonly<Record<string, string | undefined>>,
  target: Readonly<Record<string, string>>
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(requested)) {
    if (value === undefined) {
      continue;
    }
    if (Object.hasOwn(target, name) || process.env[name] !== value) {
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
}): LocalDriver {
  return async (input) => {
    const { createClaudeCodeDriver, spawnRecordedCli } = await import(
      "@foundry/models/providers/claude-code"
    );
    return createClaudeCodeDriver({
      agentId: input.agentId,
      cwd: input.cwd,
      modelId: input.modelId,
      settings: {
        env: claudeEnvOverlay(input.env),
        ...(options.binPath === null
          ? {}
          : { pathToClaudeCodeExecutable: options.binPath }),
        ...(input.instructions ? { systemPrompt: input.instructions } : {}),
      },
      spawnClaudeCodeProcess: (request) =>
        spawnRecordedCli({
          ...request,
          env: scopedClaudeProcessEnv(request.env, input.env),
        }),
    });
  };
}

function isolatedAccountDir(namespace: "codex" | "pi", secret: string): string {
  const digest = createHash("sha256")
    .update(`${namespace}:${secret}`)
    .digest("hex")
    .slice(0, 24);
  const dir = join(tmpdir(), `foundry-${namespace}-accounts`, digest);
  mkdirSync(dir, { mode: 0o700, recursive: true });
  return dir;
}

function isolatedCodexHome(apiKey: string): string {
  const dir = isolatedAccountDir("codex", apiKey);
  writeFileSync(
    join(dir, "config.toml"),
    'cli_auth_credentials_store = "ephemeral"\n',
    { mode: 0o600 }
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
      ? { ...input.env, CODEX_HOME: isolatedCodexHome(apiKey) }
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
    scoped.PI_CODING_AGENT_DIR = isolatedAccountDir("pi", apiKey);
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
