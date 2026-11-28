import { spawn as nodeSpawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  recordChild,
  spawnRecordEnvironment,
} from "@foundry/lib/node/spawn-record";

import {
  type AdminKeySource,
  billingEndpointUrl,
  billingSignal,
  markBillingAccount,
  readPaginatedCosts,
  resolveAdminKey,
  utcMonthWindow,
  validateAdminKey,
  validateBillingBaseUrl,
  validateBillingCap,
} from "../billing-account";
import { consumptionOf, listPrices } from "../consumption";
import { spendCap } from "../limit";
import type { ModelsDevCatalogSource } from "../pricing";
import { defineProvider } from "../provider";
import type { Account, AccountCallOptions } from "../usage";
import { childEnv, type Env, exists, expandHome } from "./machine";
import { readCodexHistory } from "./openai/history";
import {
  detectOpenAIEnvBilling,
  type OpenAIEnvBillingDetection,
  readCodexLimits,
  type SpawnCodex,
} from "./openai/limits";

export type {
  OpenAIDetails,
  OpenAIEnvBillingDetection,
} from "./openai/limits";
// biome-ignore lint/performance/noBarrelFile: Provider subpath exposes its pure env billing detector.
export { detectOpenAIEnvBilling } from "./openai/limits";

export interface OpenAIOptions {
  readonly auth?: "login" | "env";
  readonly binPath?: string;
  readonly catalog?: ModelsDevCatalogSource;
  readonly configDir?: string;
  readonly env?: Env;
}

export interface OpenAIMachine {
  readonly auth?: "login" | "env";
  readonly binPath?: string;
  readonly catalog?: ModelsDevCatalogSource;
  readonly env?: Env;
  readonly home?: string;
  readonly spawn?: SpawnCodex;
  readonly timeoutMs?: number;
}

export interface OpenAIBillingOptions {
  readonly adminKey: AdminKeySource;
  readonly baseUrl?: string;
  readonly cap: number;
  readonly name?: string;
  readonly projectId?: string;
}

interface OpenAICredential {
  readonly auth: "login" | "env";
  readonly binPath?: string;
  readonly catalog?: ModelsDevCatalogSource;
  readonly configDir: string;
  readonly detected?: OpenAIEnvBillingDetection;
  readonly env?: Env;
  readonly home: string;
}

interface Amount {
  readonly currency: string;
  readonly value: number;
}

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com";
const FOREIGN_AUTH = ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_HOME"];
const ENV_AUTH_STRIP = ["CODEX_HOME"];

const spawnCodex: SpawnCodex = (command, args, options) => {
  const child = nodeSpawn(command, args, {
    ...options,
    env: { ...spawnRecordEnvironment(), ...options.env },
    stdio: "pipe",
  });
  recordChild(child);
  return child;
};

export const createOpenAI = (machine: OpenAIMachine = {}) => {
  const envOf = (override?: Env): Env => override ?? machine.env ?? process.env;
  const homeOf = (override?: Env): string =>
    machine.home ?? (override?.HOME?.trim() || homedir());
  const codexDirOf = (configDir: string | undefined, env: Env, home: string) =>
    expandHome(
      configDir ?? (env.CODEX_HOME?.trim() || join(home, ".codex")),
      home
    );

  return defineProvider({
    billing: (credential) => credential.detected?.billing,
    credential: (options: OpenAIOptions): OpenAICredential => {
      const env = envOf(options.env);
      const home = homeOf(options.env);
      const auth = options.auth ?? machine.auth ?? "login";
      const catalog = options.catalog ?? machine.catalog;
      const detected = auth === "env" ? detectOpenAIEnvBilling(env) : undefined;
      return {
        auth,
        binPath: options.binPath ?? machine.binPath,
        ...(catalog === undefined ? {} : { catalog }),
        configDir: codexDirOf(options.configDir, env, home),
        ...(detected === undefined ? {} : { detected }),
        ...(options.env ? { env: options.env } : {}),
        home,
      };
    },
    detect: async () => {
      const env = envOf();
      const home = homeOf();
      const codexDir = codexDirOf(undefined, env, home);
      return (await exists(join(codexDir, "auth.json"))) ||
        (await exists(join(codexDir, "sessions")))
        ? {}
        : undefined;
    },
    history: async (credential, since, callOptions) => {
      callOptions?.signal?.throwIfAborted();
      const works = await readCodexHistory(
        credential.configDir,
        since,
        callOptions?.signal
      );
      callOptions?.signal?.throwIfAborted();
      const catalog = credential.catalog ?? callOptions?.catalog;
      const basis =
        credential.detected?.billing === "metered" ? "priced" : "notional";
      return consumptionOf(
        works,
        since,
        catalog ? listPrices("openai", catalog) : undefined,
        basis
      );
    },
    id: "openai",
    limits: async (credential, callOptions) => {
      callOptions?.signal?.throwIfAborted();
      if (credential.detected?.billing === "metered") {
        return {
          billing: "metered",
          limits: [],
          unsupported: credential.detected.reason,
        };
      }
      return readCodexLimits({
        ...(credential.binPath ? { binPath: credential.binPath } : {}),
        cwd: credential.home,
        env: childEnv(
          envOf(credential.env),
          credential.auth === "env" ? ENV_AUTH_STRIP : FOREIGN_AUTH,
          { CODEX_HOME: credential.configDir }
        ),
        ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        spawn: machine.spawn ?? spawnCodex,
        timeoutMs: machine.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      });
    },
  });
};

export type OpenAIProvider = ReturnType<typeof createOpenAI>;

export const openai: OpenAIProvider = createOpenAI();

export const openaiBilling = (options: OpenAIBillingOptions): Account => {
  const name = options.name ?? openai.id;
  validateBillingCap(name, options.cap);
  validateAdminKey(name, options.adminKey, options.projectId);
  if (options.baseUrl !== undefined) {
    validateBillingBaseUrl(options.baseUrl);
  }
  return markBillingAccount({
    billing: "metered",
    history: async () => undefined,
    limits: async (callOptions: AccountCallOptions = {}) => {
      const at = callOptions.clock ? callOptions.clock() : new Date();
      const { resetsAt, startsAt } = utcMonthWindow(at);
      const signal = billingSignal(callOptions);
      const resolvedKey = await resolveAdminKey(options.adminKey, signal);
      const url = billingEndpointUrl(
        options.baseUrl,
        DEFAULT_OPENAI_BASE_URL,
        "/v1/organization/costs"
      );
      url.searchParams.set("start_time", String(startsAt.getTime() / 1000));
      url.searchParams.set("end_time", String(Math.floor(at.getTime() / 1000)));
      url.searchParams.set("limit", "31");
      if (options.projectId !== undefined) {
        url.searchParams.set("project_ids[]", options.projectId);
      }
      const { reportedThrough, total } = await readPaginatedCosts<{
        results: readonly { amount: Amount }[];
      }>(
        url,
        { Authorization: `Bearer ${resolvedKey}` },
        ({ results }) =>
          results.reduce(
            (sum, { amount }) =>
              amount.currency === "usd" && typeof amount.value === "number"
                ? sum + amount.value
                : Number.NaN,
            0
          ),
        callOptions,
        signal
      );
      return {
        limits: [
          spendCap({
            cap: options.cap,
            reportedThrough,
            resetsAt,
            startsAt,
            used: total,
          }),
        ],
      };
    },
    name,
    provider: openai,
  });
};
