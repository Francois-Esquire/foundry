import {
  type Account,
  type QueryAllOptions,
  type QueryOptions,
  type Snapshot,
  type Usage,
  UsageAccountNotFoundError,
} from "@foundry/usage";

export const USAGE_ACCESS_DISABLED_REASON =
  "Local provider usage access is disabled in settings.";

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

interface GateRuntime {
  readonly checkAllowed: () => boolean;
  readonly runWithSignal: <T>(
    signal: AbortSignal | undefined,
    work: (signal: AbortSignal) => Promise<T>,
    onBlocked: () => NoInfer<T>
  ) => Promise<T>;
}

function gateAccount(account: Account, runtime: GateRuntime): Account {
  return {
    ...(account.billing === undefined ? {} : { billing: account.billing }),
    history(since, options) {
      if (!runtime.checkAllowed()) {
        return Promise.resolve(undefined);
      }
      return runtime.runWithSignal(
        options?.signal,
        (signal) => account.history(since, { ...options, signal }),
        () => undefined
      );
    },
    limits(options) {
      if (!runtime.checkAllowed()) {
        return Promise.resolve({
          limits: [],
          unsupported: USAGE_ACCESS_DISABLED_REASON,
        });
      }
      return runtime.runWithSignal(
        options?.signal,
        (signal) => account.limits({ ...options, signal }),
        () => ({ limits: [], unsupported: USAGE_ACCESS_DISABLED_REASON })
      );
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
  const activeControllers = new Set<AbortController>();
  const abortInFlight = (): void => {
    for (const controller of activeControllers) {
      controller.abort();
    }
    activeControllers.clear();
  };
  const checkAllowed = (): boolean => {
    if (isAllowed()) {
      return true;
    }
    abortInFlight();
    return false;
  };
  const runWithSignal = async <T>(
    callerSignal: AbortSignal | undefined,
    work: (signal: AbortSignal) => Promise<T>,
    onBlocked: () => NoInfer<T>
  ): Promise<T> => {
    const controller = new AbortController();
    activeControllers.add(controller);
    const signal =
      callerSignal === undefined
        ? controller.signal
        : AbortSignal.any([callerSignal, controller.signal]);
    try {
      const value = await work(signal);
      if (controller.signal.aborted || !checkAllowed()) {
        return onBlocked();
      }
      return value;
    } catch (error) {
      if (controller.signal.aborted || !checkAllowed()) {
        return onBlocked();
      }
      throw error;
    } finally {
      activeControllers.delete(controller);
    }
  };
  const runtime: GateRuntime = { checkAllowed, runWithSignal };

  const gatedCache = new WeakMap<Account, Account>();
  const wrapAccount = (account: Account): Account => {
    const existing = gatedCache.get(account);
    if (existing !== undefined) {
      return existing;
    }
    const wrapped = gateAccount(account, runtime);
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
      if (!checkAllowed()) {
        return disabledSnapshotOf(requireAccount(nameOrOptions), clock());
      }
      return await runWithSignal(
        options?.signal,
        (signal) => usage.query(nameOrOptions, { ...options, signal }),
        () => disabledSnapshotOf(requireAccount(nameOrOptions), clock())
      );
    }
    if (!checkAllowed()) {
      return disabledAll(nameOrOptions?.provider);
    }
    return await runWithSignal(
      nameOrOptions?.signal,
      (signal) => usage.query({ ...nameOrOptions, signal }),
      () => disabledAll(nameOrOptions?.provider)
    );
  }) as Usage["query"];

  return {
    add: (account) => usage.add(wrapInput(account)),
    budget: async (name, options) => {
      if (!checkAllowed()) {
        requireAccount(name);
        return;
      }
      return await runWithSignal(
        options?.signal,
        (signal) => usage.budget(name, { ...options, signal }),
        (): undefined => {
          requireAccount(name);
        }
      );
    },
    has: (name) => usage.has(name),
    initialize: async () => {
      if (!checkAllowed()) {
        return [];
      }
      const accounts = await usage.initialize();
      return checkAllowed() ? accounts.map(wrapAccount) : [];
    },
    list: () => usage.list().map(wrapAccount),
    query,
    remove: (name) => usage.remove(name),
    setAccounts: (accounts) => usage.setAccounts(accounts.map(wrapInput)),
    share: async (name, span, options) => {
      if (!checkAllowed()) {
        requireAccount(name);
        return;
      }
      return await runWithSignal(
        options?.signal,
        (signal) => usage.share(name, span, { ...options, signal }),
        (): undefined => {
          requireAccount(name);
        }
      );
    },
    use: (provider) => usage.use(provider),
  };
}
