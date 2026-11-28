import { spawn as nodeSpawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  recordChild,
  spawnRecordEnvironment,
} from "@foundry/lib/node/spawn-record";
import { loadedModelsDev } from "@foundry/models/catalog/models-dev-source";
import type { ModelsDevCatalogSource } from "@foundry/models/cost";

import {
  type AdminKeySource,
  billingSignal,
  markBillingAccount,
  readPaginatedCosts,
  resolveAdminKey,
  utcMonthWindow,
  validateAdminKey,
  validateBillingCap,
} from "../billing-account";
import { consumptionOf, listPrices } from "../consumption";
import { spendCap } from "../limit";
import { defineUsageProvider } from "../provider";
import type { Account, AccountCallOptions } from "../usage";
import { childEnv, type Env, exists, expandHome } from "./machine";
import { readCodexHistory } from "./openai/history";
import { readCodexLimits, type SpawnCodex } from "./openai/limits";

export type { OpenAIDetails } from "./openai/limits";

export interface OpenAIAccountOptions {
  readonly binPath?: string;
  readonly catalog?: ModelsDevCatalogSource;
  readonly configDir?: string;
  readonly env?: Env;
}

export interface OpenAIMachine {
  readonly binPath?: string;
  readonly catalog?: ModelsDevCatalogSource;
  readonly env?: Env;
  readonly home?: string;
  readonly spawn?: SpawnCodex;
  readonly timeoutMs?: number;
}

export interface OpenAIBillingOptions {
  readonly adminKey: AdminKeySource;
  readonly cap: number;
  readonly name?: string;
  readonly projectId?: string;
}

interface OpenAICredential {
  readonly binPath?: string;
  readonly catalog: ModelsDevCatalogSource;
  readonly configDir: string;
  readonly env?: Env;
  readonly home: string;
}

interface Amount {
  readonly currency: string;
  readonly value: number;
}

const DEFAULT_TIMEOUT_MS = 5000;
const FOREIGN_AUTH = ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_HOME"];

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

  return defineUsageProvider({
    credential: (options: OpenAIAccountOptions): OpenAICredential => {
      const env = envOf(options.env);
      const home = homeOf(options.env);
      return {
        binPath: options.binPath ?? machine.binPath,
        catalog: options.catalog ?? machine.catalog ?? loadedModelsDev,
        configDir: codexDirOf(options.configDir, env, home),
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
      return consumptionOf(
        works,
        since,
        listPrices("openai", credential.catalog),
        "notional"
      );
    },
    id: "openai",
    limits: async (credential, callOptions) => {
      callOptions?.signal?.throwIfAborted();
      return readCodexLimits({
        ...(credential.binPath ? { binPath: credential.binPath } : {}),
        cwd: credential.home,
        env: childEnv(envOf(credential.env), FOREIGN_AUTH, {
          CODEX_HOME: credential.configDir,
        }),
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
  return markBillingAccount({
    history: async () => undefined,
    limits: async (callOptions: AccountCallOptions = {}) => {
      const at = callOptions.clock ? callOptions.clock() : new Date();
      const { resetsAt, startsAt } = utcMonthWindow(at);
      const signal = billingSignal(callOptions);
      const resolvedKey = await resolveAdminKey(options.adminKey, signal);
      const url = new URL("https://api.openai.com/v1/organization/costs");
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
