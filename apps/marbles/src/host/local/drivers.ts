import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  FOUNDRY_ROOT_DIR,
  FOUNDRY_ROOT_ENV,
  resolveFoundryPaths,
} from "@foundry/core/paths";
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

const ACCOUNT_NAMESPACE_PATTERN = /^[a-z0-9-]+$/;

export function localSpawn(
  baseEnv: Readonly<Record<string, string>>
): CliSpawn {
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

function assertOwnedDirectory(dir: string): void {
  const stats = lstatSync(dir);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(
      `Refusing to use unsafe account directory "${dir}": expected a real directory.`
    );
  }
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    throw new Error(
      `Refusing to use account directory "${dir}": owned by another user.`
    );
  }
  const unsafeWritable =
    // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode bit check for group- or world-writable directory.
    (stats.mode & 0o022) !== 0;
  if (unsafeWritable) {
    throw new Error(
      `Refusing to use group- or world-writable account directory "${dir}".`
    );
  }
}

function ensureParentDirectory(dir: string, recursive = false): void {
  try {
    assertOwnedDirectory(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
    mkdirSync(dir, { mode: 0o700, recursive });
    assertOwnedDirectory(dir);
  }
}

function ensurePrivateDirectory(dir: string): void {
  ensureParentDirectory(dir);
  chmodSync(dir, 0o700);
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
  ensureParentDirectory(base, true);
  const { marbles: state } = resolveFoundryPaths(base, sep);
  ensureParentDirectory(state);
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

function assertSafeTargetFile(filePath: string): void {
  try {
    const stats = lstatSync(filePath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(
        `Refusing to overwrite unsafe account file "${filePath}".`
      );
    }
    if (
      typeof process.getuid === "function" &&
      stats.uid !== process.getuid()
    ) {
      throw new Error(
        `Refusing to overwrite account file "${filePath}": owned by another user.`
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
  }
}

export function writePrivateFileAtomic(
  dir: string,
  fileName: string,
  content: string
): void {
  if (
    fileName.length === 0 ||
    fileName === "." ||
    fileName === ".." ||
    fileName.includes("/") ||
    fileName.includes("\\") ||
    fileName.includes("\0")
  ) {
    throw new Error(`Invalid private file name: "${fileName}".`);
  }
  const targetPath = join(dir, fileName);
  assertSafeTargetFile(targetPath);
  const tmpPath = join(
    dir,
    `.${fileName}.${randomBytes(8).toString("hex")}.tmp`
  );
  const noFollow = constants.O_NOFOLLOW ?? 0;
  const createFlags =
    // biome-ignore lint/suspicious/noBitwiseOperators: POSIX openSync flags require bitwise OR.
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow;
  let created = false;
  try {
    const fd = openSync(tmpPath, createFlags, 0o600);
    created = true;
    try {
      writeFileSync(fd, content, { encoding: "utf8" });
    } finally {
      closeSync(fd);
    }
    chmodSync(tmpPath, 0o600);
    assertSafeTargetFile(targetPath);
    renameSync(tmpPath, targetPath);
    created = false;
  } finally {
    if (created) {
      rmSync(tmpPath, { force: true });
    }
  }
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
