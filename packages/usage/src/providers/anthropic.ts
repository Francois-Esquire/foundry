import { homedir } from "node:os";
import { join } from "node:path";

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
import { readClaudeHistory } from "./anthropic/history";
import {
  type ClaudeQuery,
  detectAnthropicEnvBilling,
  type EnvBillingDetection,
  readClaudeLimits,
} from "./anthropic/limits";
import { childEnv, type Env, exists, expandHome, which } from "./machine";

export type {
  AnthropicDetails,
  EnvBillingDetection,
} from "./anthropic/limits";
// biome-ignore lint/performance/noBarrelFile: Provider subpath exposes its pure env billing detector.
export { detectAnthropicEnvBilling } from "./anthropic/limits";

export interface AnthropicOptions {
  readonly auth?: "login" | "env";
  readonly binPath?: string;
  readonly catalog?: ModelsDevCatalogSource;
  readonly configDir?: string;
  readonly env?: Env;
}

export interface AnthropicMachine {
  readonly auth?: "login" | "env";
  readonly binPath?: string;
  readonly catalog?: ModelsDevCatalogSource;
  readonly env?: Env;
  readonly home?: string;
  readonly initTimeoutMs?: number;
  readonly query?: ClaudeQuery;
  readonly usageTimeoutMs?: number;
}

export interface AnthropicBillingOptions {
  readonly adminKey: AdminKeySource;
  readonly baseUrl?: string;
  readonly cap: number;
  readonly name?: string;
  readonly workspaceId?: string;
}

interface AnthropicCredential {
  readonly auth: "login" | "env";
  readonly binPath?: string;
  readonly catalog?: ModelsDevCatalogSource;
  readonly configDir: string;
  readonly detected?: EnvBillingDetection;
  readonly env?: Env;
  readonly home: string;
}

const DEFAULT_INIT_TIMEOUT_MS = 10_000;
const DEFAULT_USAGE_TIMEOUT_MS = 5000;
const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const ANTHROPIC_AMOUNT = /^-?\d+(?:\.\d+)?$/;
const FOREIGN_AUTH = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
];
const ENV_AUTH_STRIP = ["CLAUDE_CONFIG_DIR"];

export const createAnthropic = (machine: AnthropicMachine = {}) => {
  const envOf = (override?: Env): Env => override ?? machine.env ?? process.env;
  const homeOf = (override?: Env): string =>
    machine.home ?? (override?.HOME?.trim() || homedir());
  const claudeDirOf = (home: string) => join(home, ".claude");

  const routedEnv = (credential: AnthropicCredential) => {
    const env = envOf(credential.env);
    return childEnv(
      env,
      credential.auth === "env" ? ENV_AUTH_STRIP : FOREIGN_AUTH,
      credential.configDir === claudeDirOf(credential.home)
        ? {}
        : { CLAUDE_CONFIG_DIR: credential.configDir }
    );
  };

  const looksUsed = async (configDir: string, home: string) =>
    (await exists(join(configDir, ".credentials.json"))) ||
    (await exists(
      configDir === claudeDirOf(home)
        ? join(home, ".claude.json")
        : join(configDir, ".claude.json")
    )) ||
    exists(join(configDir, "projects"));

  const configDirOf = (configDir: string | undefined, env: Env, home: string) =>
    expandHome(
      configDir ?? (env.CLAUDE_CONFIG_DIR?.trim() || claudeDirOf(home)),
      home
    );

  return defineProvider({
    billing: (credential) => credential.detected?.billing,
    credential: (options: AnthropicOptions): AnthropicCredential => {
      const env = envOf(options.env);
      const home = homeOf(options.env);
      const auth = options.auth ?? machine.auth ?? "login";
      const catalog = options.catalog ?? machine.catalog;
      const detected =
        auth === "env" ? detectAnthropicEnvBilling(env) : undefined;
      return {
        auth,
        binPath: options.binPath ?? machine.binPath,
        ...(catalog === undefined ? {} : { catalog }),
        configDir: configDirOf(options.configDir, env, home),
        ...(detected === undefined ? {} : { detected }),
        ...(options.env ? { env: options.env } : {}),
        home,
      };
    },
    detect: async () => {
      const env = envOf();
      const home = homeOf();
      return (await looksUsed(configDirOf(undefined, env, home), home))
        ? {}
        : undefined;
    },
    history: async (credential, since, callOptions) => {
      callOptions?.signal?.throwIfAborted();
      const works = await readClaudeHistory(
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
        catalog ? listPrices("anthropic", catalog) : undefined,
        basis
      );
    },
    id: "anthropic",
    limits: async (credential, callOptions) => {
      callOptions?.signal?.throwIfAborted();
      if (credential.detected?.billing === "metered") {
        return {
          billing: "metered",
          limits: [],
          unsupported: credential.detected.reason,
        };
      }
      const childEnvironment = routedEnv(credential);
      const executable =
        credential.binPath ?? (await which("claude", childEnvironment));
      callOptions?.signal?.throwIfAborted();
      return readClaudeLimits({
        cwd: credential.home,
        env: childEnvironment,
        executable,
        initTimeoutMs: machine.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS,
        ...(machine.query ? { query: machine.query } : {}),
        ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
        usageTimeoutMs: machine.usageTimeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS,
      });
    },
  });
};

export type AnthropicProvider = ReturnType<typeof createAnthropic>;

export const anthropic: AnthropicProvider = createAnthropic();

export const anthropicBilling = (options: AnthropicBillingOptions): Account => {
  const name = options.name ?? anthropic.id;
  validateBillingCap(name, options.cap);
  validateAdminKey(name, options.adminKey, options.workspaceId);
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
        DEFAULT_ANTHROPIC_BASE_URL,
        "/v1/organizations/analytics/cost"
      );
      url.searchParams.set("starting_at", startsAt.toISOString());
      url.searchParams.set("ending_at", at.toISOString());
      if (options.workspaceId !== undefined) {
        url.searchParams.set("workspace_ids[]", options.workspaceId);
      }
      const { reportedThrough, total } = await readPaginatedCosts<{
        cost: { amount: string; currency: string };
      }>(
        url,
        {
          "anthropic-beta": "analytics-usage-cost-2026-08-24",
          "anthropic-version": "2023-06-01",
          "x-api-key": resolvedKey,
        },
        ({ cost }) =>
          cost.currency === "USD" &&
          typeof cost.amount === "string" &&
          ANTHROPIC_AMOUNT.test(cost.amount)
            ? Number(cost.amount) / 100
            : Number.NaN,
        callOptions,
        signal
      );
      if (!(reportedThrough && reportedThrough > startsAt)) {
        return {
          limits: [],
          unsupported: "Billing data for this month is unavailable.",
        };
      }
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
    provider: anthropic,
  });
};
