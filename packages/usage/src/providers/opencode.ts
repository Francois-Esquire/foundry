import { homedir } from "node:os";
import { join } from "node:path";

import { defineProvider } from "../provider";
import { childEnv, type Env, exists, expandHome } from "./machine";
import {
  detectOpencodeBilling,
  type OpencodeBillingDetection,
  readOpencodeStats,
  type SpawnOpencode,
} from "./opencode/stats";
import { spawnManagedProcess } from "./process";

export type {
  OpencodeBillingDetection,
  SpawnOpencode,
} from "./opencode/stats";
// biome-ignore lint/performance/noBarrelFile: Provider subpath exposes its pure stats decoder and billing detector.
export {
  decodeOpencodeStatsOutput,
  detectOpencodeBilling,
} from "./opencode/stats";

export interface OpencodeOptions {
  readonly auth?: "login" | "env";
  readonly binPath?: string;
  readonly configDir?: string;
  readonly dataDir?: string;
  readonly env?: Env;
}

export interface OpencodeMachine {
  readonly auth?: "login" | "env";
  readonly binPath?: string;
  readonly env?: Env;
  readonly home?: string;
  readonly spawn?: SpawnOpencode;
  readonly timeoutMs?: number;
}

interface OpencodeCredential {
  readonly auth?: "login" | "env";
  readonly binPath?: string;
  readonly configDir?: string;
  readonly dataDir: string;
  readonly detected: OpencodeBillingDetection;
  readonly env?: Env;
  readonly home: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;

const spawnOpencode: SpawnOpencode = (command, args, options) =>
  spawnManagedProcess(command, args, {
    ...options,
    stdio: ["ignore", "pipe", "pipe"],
  });

export const createOpencode = (machine: OpencodeMachine = {}) => {
  const envOf = (override?: Env): Env => override ?? machine.env ?? process.env;
  const homeOf = (override?: Env): string =>
    machine.home ?? (envOf(override).HOME?.trim() || homedir());
  const dataDirOf = (
    dataDir: string | undefined,
    env: Env,
    home: string
  ): string =>
    expandHome(
      dataDir ?? (env.XDG_DATA_HOME?.trim() || join(home, ".local", "share")),
      home
    );

  return defineProvider({
    billing: (credential) => credential.detected.billing,
    credential: (options: OpencodeOptions): OpencodeCredential => {
      const env = envOf(options.env);
      const home = homeOf(options.env);
      const auth = options.auth ?? machine.auth;
      const detected = detectOpencodeBilling(env, {
        ...(auth === undefined ? {} : { auth }),
      });
      return {
        ...(auth === undefined ? {} : { auth }),
        binPath: options.binPath ?? machine.binPath,
        ...(options.configDir === undefined
          ? {}
          : { configDir: expandHome(options.configDir, home) }),
        dataDir: dataDirOf(options.dataDir, env, home),
        detected,
        ...(options.env ? { env: options.env } : {}),
        home,
      };
    },
    detect: async () => {
      const env = envOf();
      const home = homeOf();
      const dataDir = dataDirOf(undefined, env, home);
      return (await exists(join(dataDir, "opencode", "auth.json"))) ||
        (await exists(join(dataDir, "opencode", "opencode.db")))
        ? {}
        : undefined;
    },
    history: async (credential, since, callOptions) => {
      callOptions?.signal?.throwIfAborted();
      const overrides: Record<string, string> = {
        XDG_DATA_HOME: credential.dataDir,
        ...(credential.configDir === undefined
          ? {}
          : { XDG_CONFIG_HOME: credential.configDir }),
      };
      return readOpencodeStats({
        basis:
          credential.detected.billing === "allowance" ? "notional" : "reported",
        ...(credential.binPath ? { binPath: credential.binPath } : {}),
        cwd: credential.home,
        env: childEnv(envOf(credential.env), [], overrides),
        ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        since,
        spawn: machine.spawn ?? spawnOpencode,
        timeoutMs: machine.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
    },
    id: "opencode",
    limits: async (credential, callOptions) => {
      callOptions?.signal?.throwIfAborted();
      return {
        billing: credential.detected.billing,
        limits: [],
        unsupported: credential.detected.reason,
      };
    },
  });
};

export type OpencodeProvider = ReturnType<typeof createOpencode>;
