import { DomainError, type DomainErrorOptions } from "@foundry/core/errors";
import {
  type BillingAccountOptions,
  billingAccount,
  isBillingAccount,
} from "./billing-account";
import type { Consumption } from "./consumption";
import {
  compact,
  type Duration,
  resolve,
  type Span,
  spendHeadroom,
} from "./limit";
import type { ModelsDevCatalogSource } from "./pricing";
import {
  accountWide,
  type BillingModel,
  type Reading,
  type Snapshot,
  snapshotOf,
} from "./snapshot";

export interface AccountCallOptions {
  readonly billingTimeoutMs?: number;
  readonly catalog?: ModelsDevCatalogSource;
  readonly clock?: () => Date;
  readonly signal?: AbortSignal;
}

export interface Account {
  readonly billing?: BillingModel;
  history(
    since: Date,
    options?: AccountCallOptions
  ): Promise<Consumption | undefined>;
  limits(options?: AccountCallOptions): Promise<Reading>;
  readonly name: string;
  readonly provider?: Provider;
}

export interface Provider {
  defaultAccount(): Promise<Account | undefined>;
  readonly id: string;
}

export type DurationText = `${number}${"m" | "h" | "d" | "w"}`;

export interface QueryOptions {
  readonly history?: boolean;
  readonly signal?: AbortSignal;
  readonly since?: Date | DurationText;
}

export interface QueryAllOptions extends QueryOptions {
  readonly provider?: string;
}

export type UsageErrorCode = "account_not_found";

export class UsageError extends DomainError<UsageErrorCode> {}

export interface UsageAccountNotFoundErrorOptions extends DomainErrorOptions {
  readonly message?: string;
}

export class UsageAccountNotFoundError extends UsageError {
  readonly account: string;
  readonly registeredAccounts: readonly string[];

  constructor(
    account: string,
    registeredAccounts: readonly string[] = [],
    options?: UsageAccountNotFoundErrorOptions
  ) {
    const registered = [...registeredAccounts];
    const message =
      options?.message ??
      (registered.length === 0
        ? `No usage account named "${account}" is added (no usage accounts are currently registered).`
        : `No usage account named "${account}" is added. Registered accounts: ${registered.join(", ")}.`);
    super("account_not_found", message, {
      ...(options?.cause === undefined ? {} : { cause: options.cause }),
      details: {
        ...options?.details,
        account,
        registeredAccounts: registered,
      },
    });
    this.account = account;
    this.registeredAccounts = registered;
  }
}

export interface UsageOptions {
  readonly billingTimeoutMs?: number;
  readonly catalog?: ModelsDevCatalogSource;
  readonly clock?: () => Date;
  readonly concurrency?: number;
}

export interface Budget {
  readonly asOf: Date;
  readonly cap: number;
  readonly currency: "USD";
  readonly remaining: number;
  readonly reportedThrough?: Date;
  readonly resetsAt?: Date;
  readonly share: number;
  readonly spent: number;
  readonly startsAt?: Date;
}

export interface Usage {
  add(account: Account | BillingAccountOptions): string;
  budget(
    name: string,
    options?: AccountCallOptions
  ): Promise<Budget | undefined>;
  has(name: string): boolean;
  initialize(): Promise<readonly Account[]>;
  list(): readonly Account[];
  query(name: string, options?: QueryOptions): Promise<Snapshot>;
  query(options?: QueryAllOptions): Promise<readonly Snapshot[]>;
  remove(name: string): boolean;
  setAccounts(accounts: readonly (Account | BillingAccountOptions)[]): void;
  share(
    name: string,
    span?: Span,
    options?: AccountCallOptions
  ): Promise<number | undefined>;
  use(provider: Provider): void;
}

const MINUTE: Duration = 60_000;
const WEEK: Duration = 10_080 * MINUTE;
const DEFAULT_CONCURRENCY = 8;
const UNIT_DURATIONS = new Map<string, Duration>([
  ["m", MINUTE],
  ["h", 60 * MINUTE],
  ["d", 1440 * MINUTE],
  ["w", WEEK],
]);
const DURATION_TEXT = /^(\d+(?:\.\d+)?)([mhdw])$/;

const sinceDate = (
  since: QueryOptions["since"],
  clock: () => Date
): Date | undefined => {
  if (since === undefined || since instanceof Date) {
    return since;
  }
  const match = DURATION_TEXT.exec(since);
  const unit = UNIT_DURATIONS.get(match?.[2] ?? "");
  if (!(match && unit)) {
    throw new Error(`Cannot read "${since}" as a duration, such as "7d".`);
  }
  return new Date(clock().getTime() - Number(match[1]) * unit);
};

const weekStart = (reading: Reading | undefined, at: Date): Date => {
  const weekly = accountWide(reading?.limits ?? [], "weekly");
  return weekly?.resetsAt
    ? new Date(weekly.resetsAt.getTime() - weekly.duration)
    : new Date(at.getTime() - WEEK);
};

export const mapWithConcurrency = async <T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T) => Promise<R>
): Promise<R[]> => {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError("Concurrency limit must be a positive integer.");
  }
  if (items.length === 0) {
    return [];
  }
  const workers = Math.min(items.length, limit);
  const results = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const run = async () => {
    while (!failed && next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await mapper(items[index] as T);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, run));
  return results;
};

const read = async (
  account: Account,
  options: {
    readonly callOptions: AccountCallOptions;
    readonly clock: () => Date;
    readonly history: boolean;
    readonly since?: Date;
  }
): Promise<Snapshot> => {
  const { callOptions, clock, history: includeHistory, since } = options;
  const { signal } = callOptions;
  signal?.throwIfAborted();
  const at = clock();
  const reading = new Promise<Reading>((resolveReading) => {
    resolveReading(account.limits(callOptions));
  });
  let historyPromise: Promise<Consumption | undefined>;
  if (!includeHistory) {
    historyPromise = Promise.resolve(undefined);
  } else if (since) {
    historyPromise = new Promise<Consumption | undefined>((resolveHistory) => {
      resolveHistory(account.history(since, callOptions));
    });
  } else {
    historyPromise = reading
      .catch(() => undefined)
      .then((found) => {
        signal?.throwIfAborted();
        return account.history(weekStart(found, at), callOptions);
      });
  }
  const [limits, history] = await Promise.allSettled([reading, historyPromise]);
  signal?.throwIfAborted();
  return snapshotOf(
    {
      ...(account.billing === undefined ? {} : { billing: account.billing }),
      name: account.name,
      provider: account.provider?.id,
    },
    at,
    limits,
    history
  );
};

const readBudget = async (
  account: Account,
  clock: () => Date,
  callOptions: AccountCallOptions
): Promise<Budget | undefined> => {
  callOptions.signal?.throwIfAborted();
  const reading = await account.limits(callOptions);
  callOptions.signal?.throwIfAborted();
  const limit = reading.limits.find((entry) => entry.kind === "spend-cap");
  const asOf = clock();
  if (
    !(
      limit &&
      Number.isFinite(limit.cap.amount) &&
      Number.isFinite(limit.used.amount)
    ) ||
    limit.cap.amount < 0 ||
    (limit.resetsAt && !(limit.resetsAt > asOf)) ||
    (limit.startsAt && !(limit.startsAt <= asOf))
  ) {
    return;
  }
  const { remaining, share } = spendHeadroom(limit);
  return compact<Budget>({
    asOf,
    cap: limit.cap.amount,
    currency: "USD",
    remaining,
    reportedThrough: limit.reportedThrough,
    resetsAt: limit.resetsAt,
    share: Math.min(1, share),
    spent: limit.used.amount,
    startsAt: limit.startsAt,
  });
};

const validateUsageOptions = (options: UsageOptions): void => {
  if (
    options.concurrency !== undefined &&
    (!Number.isInteger(options.concurrency) || options.concurrency < 1)
  ) {
    throw new RangeError(
      "Usage option `concurrency` must be a finite integer >= 1."
    );
  }
  if (
    options.billingTimeoutMs !== undefined &&
    (!Number.isFinite(options.billingTimeoutMs) ||
      options.billingTimeoutMs <= 0)
  ) {
    throw new RangeError(
      "Usage option `billingTimeoutMs` must be a finite number > 0."
    );
  }
};

export const createUsage = (options: UsageOptions = {}): Usage => {
  validateUsageOptions(options);
  const clock = options.clock ?? (() => new Date());
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const baseCallOptions: AccountCallOptions = {
    ...(options.billingTimeoutMs === undefined
      ? {}
      : { billingTimeoutMs: options.billingTimeoutMs }),
    ...(options.catalog === undefined ? {} : { catalog: options.catalog }),
    clock,
  };

  const providers = new Map<string, Provider>();
  const accounts = new Map<string, Account>();

  const callOptionsOf = (
    callOptions?: AccountCallOptions
  ): AccountCallOptions => ({
    ...baseCallOptions,
    ...callOptions,
    clock: callOptions?.clock ?? clock,
  });

  const normalize = (input: Account | BillingAccountOptions): Account =>
    "limits" in input ? input : billingAccount(input, baseCallOptions);

  const requireAccount = (name: string): Account => {
    const account = accounts.get(name);
    if (!account) {
      throw new UsageAccountNotFoundError(name, [...accounts.keys()]);
    }
    return account;
  };

  const add = (input: Account | BillingAccountOptions): string => {
    if (accounts.has(input.name)) {
      throw new Error(`A usage account named "${input.name}" is added.`);
    }
    const account = normalize(input);
    accounts.set(account.name, account);
    return account.name;
  };

  const setAccounts = (
    next: readonly (Account | BillingAccountOptions)[]
  ): void => {
    const staged = new Map<string, Account>();
    for (const input of next) {
      if (staged.has(input.name)) {
        throw new Error(`Duplicate usage account name "${input.name}".`);
      }
      staged.set(input.name, normalize(input));
    }
    accounts.clear();
    for (const [name, account] of staged) {
      accounts.set(name, account);
    }
  };

  const query = async (
    nameOrOptions?: string | QueryAllOptions,
    named: QueryOptions = {}
  ): Promise<Snapshot | readonly Snapshot[]> => {
    if (typeof nameOrOptions === "string") {
      named.signal?.throwIfAborted();
      const account = requireAccount(nameOrOptions);
      return read(account, {
        callOptions: callOptionsOf(
          named.signal ? { signal: named.signal } : undefined
        ),
        clock,
        history: named.history ?? true,
        since: sinceDate(named.since, clock),
      });
    }
    const { history = true, provider, signal, since } = nameOrOptions ?? {};
    signal?.throwIfAborted();
    const start = sinceDate(since, clock);
    const callOptions = callOptionsOf(signal ? { signal } : undefined);
    const selected = [...accounts.values()].filter(
      (account) => provider === undefined || provider === account.provider?.id
    );
    return mapWithConcurrency(selected, concurrency, (account) =>
      read(account, { callOptions, clock, history, since: start })
    );
  };

  return {
    add,
    budget: async (name, callOptions) => {
      callOptions?.signal?.throwIfAborted();
      const account = requireAccount(name);
      return readBudget(account, clock, callOptionsOf(callOptions));
    },
    has: (name) => accounts.has(name),
    initialize: async () => {
      const free = [...providers.values()].filter(
        ({ id }) => !accounts.has(id)
      );
      const found = await Promise.all(free.map((p) => p.defaultAccount()));
      for (const account of found) {
        if (account && !accounts.has(account.name)) {
          add(account);
        }
      }
      return [...accounts.values()].filter(
        (account) =>
          account.provider !== undefined &&
          providers.has(account.provider.id) &&
          account.name === account.provider.id &&
          !isBillingAccount(account)
      );
    },
    list: () => [...accounts.values()],
    query: query as Usage["query"],
    remove: (name) => accounts.delete(name),
    setAccounts,
    share: async (name, span?: Span, callOptions?: AccountCallOptions) => {
      callOptions?.signal?.throwIfAborted();
      const account = requireAccount(name);
      const reading = await account.limits(callOptionsOf(callOptions));
      callOptions?.signal?.throwIfAborted();
      const limit = accountWide(reading.limits, span ?? "weekly");
      return limit && resolve(limit, clock()).headroom.share;
    },
    use: (provider) => {
      if (providers.has(provider.id)) {
        throw new Error(`A usage provider "${provider.id}" is registered.`);
      }
      providers.set(provider.id, provider);
    },
  };
};
