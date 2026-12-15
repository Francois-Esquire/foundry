import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rm,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { hasErrorCode, writeFileAtomic } from "@foundry/lib/node/atomic-file";

import { defineProvider } from "../provider";
import type { Reading } from "../snapshot";
import {
  type AntigravityEnvBillingDetection,
  detectAntigravityEnvBilling,
  readAntigravityLimits,
  type SpawnAntigravity,
} from "./antigravity/limits";
import { type Env, exists, expandHome } from "./machine";
import { spawnManagedProcess } from "./process";

export type {
  AntigravityEnvBillingDetection,
  SpawnAntigravity,
} from "./antigravity/limits";
// biome-ignore lint/performance/noBarrelFile: Provider subpath exposes its pure usage decoder and env billing detector.
export {
  decodeAntigravityUsageOutput,
  detectAntigravityEnvBilling,
} from "./antigravity/limits";

export type AntigravityAuthMethod =
  | "oauth-personal"
  | "oauth-business"
  | "gemini-api-key"
  | "agent-platform";

export interface AntigravityOptions {
  readonly auth?: "login" | "env";
  readonly authMethod?: AntigravityAuthMethod;
  readonly binPath?: string;
  readonly configDir?: string;
  readonly env?: Env;
}

export interface AntigravityMachine {
  readonly auth?: "login" | "env";
  readonly binPath?: string;
  readonly env?: Env;
  readonly home?: string;
  readonly spawn?: SpawnAntigravity;
  readonly timeoutMs?: number;
}

interface AntigravityCredential {
  readonly auth: "login" | "env";
  readonly authMethod?: AntigravityAuthMethod;
  readonly binPath?: string;
  readonly configDir: string;
  readonly detected?: AntigravityEnvBillingDetection;
  readonly env?: Env;
  readonly home: string;
  readonly scoped: boolean;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const SIGN_IN_REQUIRED_MESSAGE =
  "Sign in with Google to see Antigravity limits.";
const OAUTH_STRIPPED_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
]);

const spawnAntigravity: SpawnAntigravity = (command, args, options) =>
  spawnManagedProcess(command, args, {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
  });

const shouldStripUsageEnvKey = (key: string): boolean => {
  const upper = key.toUpperCase();
  return (
    OAUTH_STRIPPED_ENV_KEYS.has(upper) || upper.startsWith("GOOGLE_CLOUD_")
  );
};

const usageEnvOf = (
  env: Env,
  geminiHome: string,
  home: string,
  isolated = false
): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !shouldStripUsageEnvKey(key)) {
      result[key] = value;
    }
  }
  result.HOME = home;
  if (isolated || env.USERPROFILE !== undefined) {
    result.USERPROFILE = home;
  }
  if (isolated) {
    result.SSH_CONNECTION = env.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0";
  }
  result.GEMINI_HOME = geminiHome;
  result.AGY_ACP_FORCE_FILE_STORAGE = "1";
  result.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return result;
};

const TEMP_DIR_PREFIX = "foundry-agy-usage-";
const STALE_TEMP_DIR_MS = 15 * 60 * 1000;

const OPEN_READ_NOFOLLOW_FLAGS =
  // biome-ignore lint/suspicious/noBitwiseOperators: POSIX open flags require bitwise OR.
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

const MAX_CREDENTIAL_FILE_BYTES = 1024 * 1024;
const CREDENTIAL_READ_CHUNK_BYTES = 64 * 1024;

const readHandleBounded = async (
  handle: Awaited<ReturnType<typeof open>>,
  source: string
): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  let total = 0;
  let reading = true;
  while (reading) {
    const chunk = Buffer.allocUnsafe(CREDENTIAL_READ_CHUNK_BYTES);
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, null);
    if (bytesRead === 0) {
      reading = false;
    } else {
      total += bytesRead;
      if (total > MAX_CREDENTIAL_FILE_BYTES) {
        throw new Error(
          `Antigravity credential file exceeds size limit: ${source}`
        );
      }
      chunks.push(chunk.subarray(0, bytesRead));
    }
  }
  return Buffer.concat(chunks, total);
};

const copyPrivateFile = async (
  source: string,
  destination: string
): Promise<void> => {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(source, OPEN_READ_NOFOLLOW_FLAGS);
  } catch (error) {
    if (hasErrorCode(error, "ELOOP")) {
      throw new Error(
        `Refusing to copy non-regular Antigravity credential file: ${source}`,
        { cause: error }
      );
    }
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(
        `Refusing to copy non-regular Antigravity credential file: ${source}`
      );
    }
    if (info.size > MAX_CREDENTIAL_FILE_BYTES) {
      throw new Error(
        `Antigravity credential file exceeds size limit: ${source}`
      );
    }
    const content = await readHandleBounded(handle, source);
    await writeFileAtomic(destination, content, { mode: 0o600 });
  } finally {
    await handle.close();
  }
};

const sweepStaleTempDirs = async (): Promise<void> => {
  const root = tmpdir();
  const entries = await readdir(root).catch(() => []);
  const cutoff = Date.now() - STALE_TEMP_DIR_MS;
  await Promise.all(
    entries
      .filter((name) => name.startsWith(TEMP_DIR_PREFIX))
      .map(async (name) => {
        const candidate = join(root, name);
        const info = await lstat(candidate).catch(() => undefined);
        if (
          info?.isDirectory() &&
          !info.isSymbolicLink() &&
          info.mtimeMs <= cutoff
        ) {
          await rm(candidate, { force: true, recursive: true }).catch(
            () => undefined
          );
        }
      })
  );
};

const readScopedAntigravityLimits = async (params: {
  readonly binPath?: string;
  readonly configDir: string;
  readonly env: Env;
  readonly signal?: AbortSignal;
  readonly spawn: SpawnAntigravity;
  readonly timeoutMs: number;
}): Promise<Reading> => {
  await sweepStaleTempDirs();
  const acpOAuthToken = join(
    params.configDir,
    "antigravity-acp",
    "antigravity-oauth-token"
  );
  const cliOAuthToken = join(
    params.configDir,
    "antigravity-cli",
    "antigravity-oauth-token"
  );
  const acpTokenJson = join(
    params.configDir,
    "antigravity-acp",
    "acp_token.json"
  );
  const [hasAcpOAuth, hasCliOAuth, hasAcpJson] = await Promise.all([
    exists(acpOAuthToken),
    exists(cliOAuthToken),
    exists(acpTokenJson),
  ]);
  params.signal?.throwIfAborted();
  if (!(hasAcpOAuth || hasCliOAuth || hasAcpJson)) {
    return { limits: [], unsupported: SIGN_IN_REQUIRED_MESSAGE };
  }

  const tempHome = await mkdtemp(join(tmpdir(), TEMP_DIR_PREFIX));
  try {
    await chmod(tempHome, 0o700);
    const isolatedGemini = join(tempHome, ".gemini");
    const cliDir = join(isolatedGemini, "antigravity-cli");
    const acpDir = join(isolatedGemini, "antigravity-acp");
    await mkdir(cliDir, { mode: 0o700, recursive: true });
    await mkdir(acpDir, { mode: 0o700, recursive: true });
    if (hasAcpOAuth) {
      await copyPrivateFile(
        acpOAuthToken,
        join(cliDir, "antigravity-oauth-token")
      );
      await copyPrivateFile(
        acpOAuthToken,
        join(acpDir, "antigravity-oauth-token")
      );
    } else if (hasCliOAuth) {
      await copyPrivateFile(
        cliOAuthToken,
        join(cliDir, "antigravity-oauth-token")
      );
    }
    if (hasAcpJson) {
      await copyPrivateFile(acpTokenJson, join(acpDir, "acp_token.json"));
    }
    return await readAntigravityLimits({
      ...(params.binPath ? { binPath: params.binPath } : {}),
      cwd: tempHome,
      env: usageEnvOf(params.env, isolatedGemini, tempHome, true),
      ...(params.signal ? { signal: params.signal } : {}),
      spawn: params.spawn,
      timeoutMs: params.timeoutMs,
    });
  } finally {
    await rm(tempHome, { force: true, recursive: true }).catch(() => undefined);
  }
};

export const createAntigravity = (machine: AntigravityMachine = {}) => {
  const envOf = (override?: Env): Env => override ?? machine.env ?? process.env;
  const homeOf = (env: Env): string =>
    machine.home ?? (env.HOME?.trim() || homedir());
  const defaultGeminiDirOf = (home: string) =>
    expandHome(join(home, ".gemini"), home);
  const geminiDirOf = (configDir: string | undefined, env: Env, home: string) =>
    expandHome(
      configDir ?? (env.GEMINI_HOME?.trim() || join(home, ".gemini")),
      home
    );

  return defineProvider({
    billing: (credential) => credential.detected?.billing,
    credential: (options: AntigravityOptions): AntigravityCredential => {
      const env = envOf(options.env);
      const home = homeOf(env);
      const auth = options.auth ?? machine.auth ?? "login";
      const detected =
        options.authMethod !== undefined || auth === "env"
          ? detectAntigravityEnvBilling(env, options.authMethod)
          : undefined;
      const configDir = geminiDirOf(options.configDir, env, home);
      return {
        auth,
        ...(options.authMethod === undefined
          ? {}
          : { authMethod: options.authMethod }),
        ...(options.binPath !== undefined || machine.binPath !== undefined
          ? { binPath: options.binPath ?? machine.binPath }
          : {}),
        configDir,
        ...(detected === undefined ? {} : { detected }),
        ...(options.env ? { env: options.env } : {}),
        home,
        scoped: configDir !== defaultGeminiDirOf(home),
      };
    },
    detect: async () => {
      const env = envOf();
      const home = homeOf(env);
      const geminiDir = geminiDirOf(undefined, env, home);
      return (await exists(join(geminiDir, "antigravity-acp"))) ||
        (await exists(join(geminiDir, "antigravity-cli")))
        ? {}
        : undefined;
    },
    id: "antigravity",
    limits: async (credential, callOptions) => {
      callOptions?.signal?.throwIfAborted();
      if (credential.detected?.billing === "metered") {
        return {
          billing: "metered",
          limits: [],
          unsupported: credential.detected.reason,
        };
      }
      const env = envOf(credential.env);
      const spawn = machine.spawn ?? spawnAntigravity;
      const timeoutMs = machine.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      if (credential.scoped) {
        return await readScopedAntigravityLimits({
          ...(credential.binPath ? { binPath: credential.binPath } : {}),
          configDir: credential.configDir,
          env,
          ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
          spawn,
          timeoutMs,
        });
      }
      return await readAntigravityLimits({
        ...(credential.binPath ? { binPath: credential.binPath } : {}),
        cwd: credential.home,
        env: usageEnvOf(env, credential.configDir, credential.home),
        ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        spawn,
        timeoutMs,
      });
    },
  });
};

export type AntigravityProvider = ReturnType<typeof createAntigravity>;

export const antigravity: AntigravityProvider = createAntigravity();
