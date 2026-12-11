import type { Models } from "@foundry/models";
import type {
  Balance,
  Consumption,
  CreditBalance,
  Snapshot,
  SpendCap,
  Usage,
  Window,
} from "@foundry/usage";
import {
  type CatalogPriceLookup,
  createCatalogPricing,
  type PriceFeed,
} from "@foundry/usage/pricing";
import type {
  AccountBalanceSnapshot,
  AccountConsumptionSnapshot,
  AccountCreditBalanceSnapshot,
  AccountSpendCapSnapshot,
  AccountUsageSnapshot,
  AccountWindowSnapshot,
  ModelListPrice,
  ProviderUsageReport,
} from "~/model/provider-usage";

const DEFAULT_TTL_MS = 60_000;
const USAGE_ACCESS_DISABLED_REASON =
  "Local provider usage access is disabled in settings.";

export interface ProviderUsageReader {
  read(options?: { readonly force?: boolean }): Promise<ProviderUsageReport>;
}

export interface ProviderUsageCacheOptions {
  readonly clock?: () => number;
  readonly models: Models;
  readonly priceFeed?: PriceFeed;
  readonly ttlMs?: number;
  readonly usage: Usage;
  readonly usageAccess?: boolean | (() => boolean);
}

function serializeWindow(limit: Window): AccountWindowSnapshot {
  return {
    durationMs: limit.duration,
    exhausted: limit.exhausted,
    ...(limit.model === undefined ? {} : { model: limit.model }),
    remainingPercent: limit.headroom.remaining,
    ...(limit.resetsAt === undefined
      ? {}
      : { resetsAt: limit.resetsAt.toISOString() }),
    ...(limit.resetsIn === undefined ? {} : { resetsInMs: limit.resetsIn }),
    span: limit.span,
    usedPercent: limit.usedPercent,
  };
}

function serializeSpendCap(limit: SpendCap): AccountSpendCapSnapshot {
  return {
    capUsd: limit.cap.amount,
    exhausted: limit.exhausted,
    remainingUsd: limit.headroom.remaining,
    ...(limit.reportedThrough === undefined
      ? {}
      : { reportedThrough: limit.reportedThrough.toISOString() }),
    ...(limit.resetsAt === undefined
      ? {}
      : { resetsAt: limit.resetsAt.toISOString() }),
    ...(limit.resetsIn === undefined ? {} : { resetsInMs: limit.resetsIn }),
    share: limit.headroom.share,
    ...(limit.startsAt === undefined
      ? {}
      : { startsAt: limit.startsAt.toISOString() }),
    usedUsd: limit.used.amount,
  };
}

function serializeBalance(limit: Balance): AccountBalanceSnapshot {
  return {
    exhausted: limit.exhausted,
    remainingUsd: limit.remaining.amount,
  };
}

function serializeCredits(limit: CreditBalance): AccountCreditBalanceSnapshot {
  return {
    exhausted: limit.exhausted,
    ...(limit.expiresAt === undefined
      ? {}
      : { expiresAt: limit.expiresAt.toISOString() }),
    remaining: limit.remaining,
  };
}

function serializeConsumption(
  consumption: Consumption
): AccountConsumptionSnapshot {
  const inputTokens = consumption.total.inputTokens ?? 0;
  const cachedInputTokens = consumption.total.cachedInputTokens ?? 0;
  const cacheWriteTokens = consumption.total.cacheWriteTokens ?? 0;
  const outputTokens = consumption.total.outputTokens ?? 0;
  const reasoningTokens = consumption.total.reasoningTokens ?? 0;
  const { charge } = consumption;
  return {
    cachedInputTokens,
    cacheWriteTokens,
    ...(charge === undefined
      ? {}
      : {
          chargeBasis: charge.basis,
          ...(charge.amount.unit === "usd"
            ? { chargeUsd: charge.amount.amount }
            : { chargeCredits: charge.amount.amount }),
        }),
    inputTokens,
    outputTokens,
    reasoningTokens,
    since: consumption.since.toISOString(),
    totalTokens:
      inputTokens + cachedInputTokens + cacheWriteTokens + outputTokens,
  };
}

function modelWindowsOf(snapshot: Snapshot): readonly AccountWindowSnapshot[] {
  return snapshot.limits
    .filter(
      (limit): limit is Window =>
        limit.kind === "window" && limit.model !== undefined
    )
    .map(serializeWindow);
}

function customWindowsOf(snapshot: Snapshot): readonly AccountWindowSnapshot[] {
  return snapshot.limits
    .filter(
      (limit): limit is Window =>
        limit.kind === "window" &&
        limit.span === "custom" &&
        limit.model === undefined
    )
    .map(serializeWindow);
}

function serializeAccountSnapshot(snapshot: Snapshot): AccountUsageSnapshot {
  const customWindows = customWindowsOf(snapshot);
  return {
    at: snapshot.at.toISOString(),
    ...(snapshot.balance === undefined
      ? {}
      : { balance: serializeBalance(snapshot.balance) }),
    ...(snapshot.billing === undefined ? {} : { billing: snapshot.billing }),
    ...(snapshot.consumption === undefined
      ? {}
      : { consumption: serializeConsumption(snapshot.consumption) }),
    ...(snapshot.consumptionFailed === undefined
      ? {}
      : { consumptionFailed: snapshot.consumptionFailed }),
    ...(snapshot.credits === undefined
      ? {}
      : { credits: serializeCredits(snapshot.credits) }),
    ...(customWindows.length === 0 ? {} : { customWindows }),
    ...(snapshot.failed === undefined ? {} : { failed: snapshot.failed }),
    ...(snapshot.hourly === undefined
      ? {}
      : { hourly: serializeWindow(snapshot.hourly) }),
    ...(snapshot.identity === undefined ? {} : { identity: snapshot.identity }),
    modelWindows: modelWindowsOf(snapshot),
    ...(snapshot.monthly === undefined
      ? {}
      : { monthly: serializeWindow(snapshot.monthly) }),
    name: snapshot.name,
    ...(snapshot.provider === undefined ? {} : { provider: snapshot.provider }),
    ...(snapshot.spendCap === undefined
      ? {}
      : { spendCap: serializeSpendCap(snapshot.spendCap) }),
    ...(snapshot.unsupported === undefined
      ? {}
      : { unsupported: snapshot.unsupported }),
    ...(snapshot.weekly === undefined
      ? {}
      : { weekly: serializeWindow(snapshot.weekly) }),
  };
}

type ProviderModel = Models["providers"][number]["models"][number];

function listPriceFor(
  providerId: string,
  model: ProviderModel,
  pricing: CatalogPriceLookup | undefined
): ModelListPrice {
  const rates = model.costs ?? pricing?.rates(model);
  let source: string | undefined;
  if (model.costs) {
    source = "provider";
  } else if (rates) {
    source = "models.dev";
  }
  return {
    ...(rates?.cachedInput === undefined
      ? {}
      : { cachedInputPer1M: rates.cachedInput }),
    ...(rates?.cacheWrite === undefined
      ? {}
      : { cacheWritePer1M: rates.cacheWrite }),
    ...(rates?.input === undefined ? {} : { inputPer1M: rates.input }),
    label: model.label ?? model.modelId,
    ...(model.limits?.maxInputTokens === undefined
      ? {}
      : { maxInputTokens: model.limits.maxInputTokens }),
    ...(model.limits?.maxOutputTokens === undefined
      ? {}
      : { maxOutputTokens: model.limits.maxOutputTokens }),
    modelId: model.modelId,
    ...(rates?.output === undefined ? {} : { outputPer1M: rates.output }),
    provider: providerId,
    ...(source === undefined ? {} : { source }),
  };
}

function collectModelListPrices(
  models: Models,
  priceFeed?: PriceFeed
): readonly ModelListPrice[] {
  const pricing = priceFeed
    ? createCatalogPricing(priceFeed.current)
    : undefined;
  const rows: ModelListPrice[] = [];
  for (const provider of models.providers) {
    for (const model of provider.models) {
      rows.push(listPriceFor(provider.id, model, pricing));
    }
  }
  return rows;
}

function untrackedProviderSnapshots(
  models: Models,
  existing: readonly AccountUsageSnapshot[],
  atIso: string
): readonly AccountUsageSnapshot[] {
  const tracked = new Set<string>();
  for (const account of existing) {
    tracked.add(account.name);
    if (account.provider !== undefined) {
      tracked.add(account.provider);
    }
  }
  return models.providers
    .filter((provider) => !tracked.has(provider.id))
    .map((provider) => ({
      at: atIso,
      modelWindows: [],
      name: provider.id,
      unsupported: "This provider does not report account limits.",
    }));
}

function isUsageAccessAllowed(
  gate: ProviderUsageCacheOptions["usageAccess"]
): boolean {
  return typeof gate === "function" ? gate() : (gate ?? true);
}

function disabledAccountSnapshots(
  usage: Usage,
  models: Models,
  atIso: string
): readonly AccountUsageSnapshot[] {
  const accounts: AccountUsageSnapshot[] = usage.list().map((account) => ({
    at: atIso,
    modelWindows: [],
    name: account.name,
    ...(account.provider === undefined
      ? {}
      : { provider: account.provider.id }),
    unsupported: USAGE_ACCESS_DISABLED_REASON,
  }));
  const seen = new Set<string>();
  for (const account of accounts) {
    seen.add(account.name);
    if (account.provider !== undefined) {
      seen.add(account.provider);
    }
  }
  for (const provider of models.providers) {
    if (!seen.has(provider.id)) {
      accounts.push({
        at: atIso,
        modelWindows: [],
        name: provider.id,
        unsupported: USAGE_ACCESS_DISABLED_REASON,
      });
    }
  }
  return accounts;
}

export function createProviderUsageCache(
  options: ProviderUsageCacheOptions
): ProviderUsageReader {
  const clock = options.clock ?? Date.now;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  let cached: ProviderUsageReport | undefined;
  let inFlight: Promise<ProviderUsageReport> | undefined;

  async function queryFresh(): Promise<ProviderUsageReport> {
    const snapshots = await options.usage.query();
    const fetchedAt = clock();
    const serialized = snapshots.map(serializeAccountSnapshot);
    const untracked = untrackedProviderSnapshots(
      options.models,
      serialized,
      new Date(fetchedAt).toISOString()
    );
    const report: ProviderUsageReport = {
      accounts: [...serialized, ...untracked],
      fetchedAt,
      prices: collectModelListPrices(options.models, options.priceFeed),
    };
    if (isUsageAccessAllowed(options.usageAccess)) {
      cached = report;
    }
    return report;
  }

  return {
    read(request): Promise<ProviderUsageReport> {
      if (!isUsageAccessAllowed(options.usageAccess)) {
        cached = undefined;
        const fetchedAt = clock();
        return Promise.resolve({
          accounts: disabledAccountSnapshots(
            options.usage,
            options.models,
            new Date(fetchedAt).toISOString()
          ),
          fetchedAt,
          prices: collectModelListPrices(options.models, options.priceFeed),
        });
      }
      const force = request?.force === true;
      if (
        !force &&
        cached !== undefined &&
        clock() - cached.fetchedAt < ttlMs
      ) {
        return Promise.resolve({
          ...cached,
          prices: collectModelListPrices(options.models, options.priceFeed),
        });
      }
      if (inFlight !== undefined) {
        return inFlight;
      }
      const pending = queryFresh().finally(() => {
        if (inFlight === pending) {
          inFlight = undefined;
        }
      });
      inFlight = pending;
      return pending;
    },
  };
}
