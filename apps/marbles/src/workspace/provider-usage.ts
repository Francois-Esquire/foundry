import type { Models } from "@foundry/models";
import {
  type Account,
  type Balance,
  type Consumption,
  type CreditBalance,
  type QueryAllOptions,
  type QueryOptions,
  type Snapshot,
  type SpendCap,
  type Usage,
  UsageAccountNotFoundError,
  type Window,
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
  atIso: string,
  unsupported = "This provider does not report account limits."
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
      unsupported,
    }));
}

function isUsageAccessAllowed(
  gate: ProviderUsageCacheOptions["usageAccess"]
): boolean {
  return typeof gate === "function" ? gate() : (gate ?? true);
}

function disabledSnapshotOf(account: Account, at: Date): Snapshot {
  return {
    at,
    limits: [],
    name: account.name,
    ...(account.provider === undefined
      ? {}
      : { provider: account.provider.id }),
    unsupported: USAGE_ACCESS_DISABLED_REASON,
  };
}

function isAccountValue(value: unknown): value is Account {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Account).limits === "function" &&
    typeof (value as Account).history === "function"
  );
}

function gateAccount(account: Account, isAllowed: () => boolean): Account {
  return {
    ...(account.billing === undefined ? {} : { billing: account.billing }),
    async history(since, options) {
      if (!isAllowed()) {
        return;
      }
      const result = await account.history(since, options);
      return isAllowed() ? result : undefined;
    },
    async limits(options) {
      if (!isAllowed()) {
        return { limits: [], unsupported: USAGE_ACCESS_DISABLED_REASON };
      }
      const reading = await account.limits(options);
      return isAllowed()
        ? reading
        : { limits: [], unsupported: USAGE_ACCESS_DISABLED_REASON };
    },
    name: account.name,
    ...(account.provider === undefined ? {} : { provider: account.provider }),
  };
}

export function gateUsage(
  usage: Usage,
  isAllowed: () => boolean,
  clock: () => Date = () => new Date()
): Usage {
  const gatedCache = new WeakMap<Account, Account>();
  const wrapAccount = (account: Account): Account => {
    const existing = gatedCache.get(account);
    if (existing !== undefined) {
      return existing;
    }
    const wrapped = gateAccount(account, isAllowed);
    gatedCache.set(account, wrapped);
    gatedCache.set(wrapped, wrapped);
    return wrapped;
  };
  const wrapInput = <T>(entry: T): T =>
    isAccountValue(entry) ? (wrapAccount(entry) as T) : entry;
  const requireAccount = (name: string): Account => {
    const found = usage.list().find((account) => account.name === name);
    if (found === undefined) {
      throw new UsageAccountNotFoundError(
        name,
        usage.list().map((account) => account.name)
      );
    }
    return found;
  };
  const disabledAll = (providerFilter?: string): readonly Snapshot[] => {
    const at = clock();
    const accounts =
      providerFilter === undefined
        ? usage.list()
        : usage
            .list()
            .filter((account) => account.provider?.id === providerFilter);
    return accounts.map((account) => disabledSnapshotOf(account, at));
  };
  const query = (async (
    nameOrOptions?: string | QueryAllOptions,
    options?: QueryOptions
  ): Promise<Snapshot | readonly Snapshot[]> => {
    if (typeof nameOrOptions === "string") {
      if (!isAllowed()) {
        return disabledSnapshotOf(requireAccount(nameOrOptions), clock());
      }
      const snapshot = await usage.query(nameOrOptions, options);
      if (!isAllowed()) {
        return disabledSnapshotOf(requireAccount(nameOrOptions), clock());
      }
      return snapshot;
    }
    if (!isAllowed()) {
      return disabledAll(nameOrOptions?.provider);
    }
    const snapshots = await usage.query(nameOrOptions);
    if (!isAllowed()) {
      return disabledAll(nameOrOptions?.provider);
    }
    return snapshots;
  }) as Usage["query"];

  return {
    add: (account) => usage.add(wrapInput(account)),
    budget: async (name, options) => {
      if (!isAllowed()) {
        requireAccount(name);
        return;
      }
      const result = await usage.budget(name, options);
      return isAllowed() ? result : undefined;
    },
    has: (name) => usage.has(name),
    initialize: async () => {
      if (!isAllowed()) {
        return [];
      }
      const accounts = await usage.initialize();
      return isAllowed() ? accounts.map(wrapAccount) : [];
    },
    list: () => usage.list().map(wrapAccount),
    query,
    remove: (name) => usage.remove(name),
    setAccounts: (accounts) => usage.setAccounts(accounts.map(wrapInput)),
    share: async (name, span, options) => {
      if (!isAllowed()) {
        requireAccount(name);
        return;
      }
      const result = await usage.share(name, span, options);
      return isAllowed() ? result : undefined;
    },
    use: (provider) => usage.use(provider),
  };
}

function disabledAccountSnapshots(
  usage: Usage,
  models: Models,
  atIso: string
): readonly AccountUsageSnapshot[] {
  const listed: AccountUsageSnapshot[] = usage.list().map((account) => ({
    at: atIso,
    modelWindows: [],
    name: account.name,
    ...(account.provider === undefined
      ? {}
      : { provider: account.provider.id }),
    unsupported: USAGE_ACCESS_DISABLED_REASON,
  }));
  return [
    ...listed,
    ...untrackedProviderSnapshots(
      models,
      listed,
      atIso,
      USAGE_ACCESS_DISABLED_REASON
    ),
  ];
}

export function createProviderUsageCache(
  options: ProviderUsageCacheOptions
): ProviderUsageReader {
  const clock = options.clock ?? Date.now;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  let cached: ProviderUsageReport | undefined;
  let inFlight: Promise<ProviderUsageReport> | undefined;
  let inFlightController: AbortController | undefined;

  function disabledReport(): ProviderUsageReport {
    const fetchedAt = clock();
    return {
      accounts: disabledAccountSnapshots(
        options.usage,
        options.models,
        new Date(fetchedAt).toISOString()
      ),
      fetchedAt,
      prices: collectModelListPrices(options.models, options.priceFeed),
    };
  }

  async function queryFresh(
    controller: AbortController
  ): Promise<ProviderUsageReport> {
    try {
      const snapshots = await options.usage.query({
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        !isUsageAccessAllowed(options.usageAccess)
      ) {
        if (
          inFlightController === controller ||
          !isUsageAccessAllowed(options.usageAccess)
        ) {
          cached = undefined;
        }
        return disabledReport();
      }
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
      if (inFlightController === controller) {
        cached = report;
      }
      return report;
    } catch (error) {
      if (
        controller.signal.aborted ||
        !isUsageAccessAllowed(options.usageAccess)
      ) {
        if (
          inFlightController === controller ||
          !isUsageAccessAllowed(options.usageAccess)
        ) {
          cached = undefined;
        }
        return disabledReport();
      }
      throw error;
    }
  }

  return {
    read(request): Promise<ProviderUsageReport> {
      if (!isUsageAccessAllowed(options.usageAccess)) {
        cached = undefined;
        inFlightController?.abort();
        inFlightController = undefined;
        inFlight = undefined;
        return Promise.resolve(disabledReport());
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
      const controller = new AbortController();
      inFlightController = controller;
      const pending = queryFresh(controller).finally(() => {
        if (inFlight === pending) {
          inFlight = undefined;
          inFlightController = undefined;
        }
      });
      inFlight = pending;
      return pending;
    },
  };
}
