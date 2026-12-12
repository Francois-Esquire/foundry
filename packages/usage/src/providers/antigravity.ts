import { spawn as nodeSpawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  recordChild,
  spawnRecordEnvironment,
} from "@foundry/lib/node/spawn-record";

import { defineProvider } from "../provider";
import {
  type AntigravityEnvBillingDetection,
  detectAntigravityEnvBilling,
  readAntigravityLimits,
  type SpawnAntigravity,
} from "./antigravity/limits";
import { type Env, exists, expandHome } from "./machine";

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
}

const DEFAULT_TIMEOUT_MS = 30_000;
const OAUTH_STRIPPED_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
]);

const spawnAntigravity: SpawnAntigravity = (command, args, options) => {
  const child = nodeSpawn(command, args, {
    ...options,
    env: { ...spawnRecordEnvironment(), ...options.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  recordChild(child);
  return child;
};

const shouldStripUsageEnvKey = (key: string): boolean => {
  const upper = key.toUpperCase();
  return (
    OAUTH_STRIPPED_ENV_KEYS.has(upper) || upper.startsWith("GOOGLE_CLOUD_")
  );
};

const usageEnvOf = (env: Env, geminiHome: string): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !shouldStripUsageEnvKey(key)) {
      result[key] = value;
    }
  }
  result.GEMINI_HOME = geminiHome;
  result.AGY_ACP_FORCE_FILE_STORAGE = "1";
  result.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return result;
};

export const createAntigravity = (machine: AntigravityMachine = {}) => {
  const envOf = (override?: Env): Env => override ?? machine.env ?? process.env;
  const homeOf = (override?: Env): string =>
    machine.home ?? (override?.HOME?.trim() || homedir());
  const geminiDirOf = (configDir: string | undefined, env: Env, home: string) =>
    expandHome(
      configDir ?? (env.GEMINI_HOME?.trim() || join(home, ".gemini")),
      home
    );

  return defineProvider({
    billing: (credential) => credential.detected?.billing,
    credential: (options: AntigravityOptions): AntigravityCredential => {
      const env = envOf(options.env);
      const home = homeOf(options.env);
      const auth = options.auth ?? machine.auth ?? "login";
      const detected =
        options.authMethod !== undefined || auth === "env"
          ? detectAntigravityEnvBilling(env, options.authMethod)
          : undefined;
      return {
        auth,
        ...(options.authMethod === undefined
          ? {}
          : { authMethod: options.authMethod }),
        ...(options.binPath !== undefined || machine.binPath !== undefined
          ? { binPath: options.binPath ?? machine.binPath }
          : {}),
        configDir: geminiDirOf(options.configDir, env, home),
        ...(detected === undefined ? {} : { detected }),
        ...(options.env ? { env: options.env } : {}),
        home,
      };
    },
    detect: async () => {
      const env = envOf();
      const home = homeOf();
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
      return await readAntigravityLimits({
        ...(credential.binPath ? { binPath: credential.binPath } : {}),
        cwd: credential.home,
        env: usageEnvOf(envOf(credential.env), credential.configDir),
        ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        spawn: machine.spawn ?? spawnAntigravity,
        timeoutMs: machine.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
    },
  });
};

export type AntigravityProvider = ReturnType<typeof createAntigravity>;

export const antigravity: AntigravityProvider = createAntigravity();
