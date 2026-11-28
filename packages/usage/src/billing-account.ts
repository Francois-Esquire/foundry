import { spendCap } from "./limit";
import type { Reading } from "./snapshot";
import type { Account, AccountCallOptions, Provider } from "./usage";

const BILLING_ACCOUNT: unique symbol = Symbol.for(
  "@foundry/usage/billing-account"
);

export type AdminKeySource =
  | string
  | ((options?: { readonly signal?: AbortSignal }) => string | Promise<string>);

export interface SpendReading {
  readonly reportedThrough?: Date;
  readonly resetsAt: Date;
  readonly spent: number;
  readonly startsAt: Date;
}

export interface ManagedBilling {
  readonly cap: number;
  readSpend(options?: {
    readonly signal?: AbortSignal;
  }): SpendReading | undefined | Promise<SpendReading | undefined>;
}

export interface BillingAccountOptions {
  readonly billing: ManagedBilling;
  readonly name: string;
  readonly provider?: Provider;
}

export interface BillingReadRuntime {
  readonly billingTimeoutMs?: number;
  readonly clock?: () => Date;
  readonly fetch?: typeof globalThis.fetch;
  readonly maxBillingPages?: number;
  readonly signal?: AbortSignal;
}

interface CostPage<T> {
  readonly data: readonly T[];
  readonly data_refreshed_at?: string | null;
  readonly has_more: boolean;
  readonly next_page: string | null;
}

const READ_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BILLING_PAGES = 50;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const TRAILING_SLASHES = /\/+$/;

export const validateBillingBaseUrl = (baseUrl: string): URL => {
  if (
    typeof baseUrl !== "string" ||
    !baseUrl.trim() ||
    baseUrl.includes("?") ||
    baseUrl.includes("#")
  ) {
    throw new Error(
      `Invalid billing baseUrl "${baseUrl}": must be a valid URL without a query string or fragment.`
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch (error) {
    throw new Error(`Invalid billing baseUrl "${baseUrl}": not a valid URL.`, {
      cause: error,
    });
  }
  if (parsed.username || parsed.password) {
    throw new Error(
      `Invalid billing baseUrl "${baseUrl}": embedded credentials are not allowed.`
    );
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      `Invalid billing baseUrl "${baseUrl}": query strings and fragments are not allowed.`
    );
  }
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname))
  ) {
    throw new Error(
      `Invalid billing baseUrl "${baseUrl}": must use https: (or http: for localhost, 127.0.0.1, or [::1]).`
    );
  }
  return parsed;
};

export const billingEndpointUrl = (
  baseUrl: string | undefined,
  defaultBase: string,
  path: string
): URL => {
  const parsed = validateBillingBaseUrl(baseUrl ?? defaultBase);
  const basePath = parsed.pathname.replace(TRAILING_SLASHES, "");
  const url = new URL(parsed.origin);
  url.pathname = `${basePath}${path}`;
  return url;
};

export const billingSignal = (runtime: BillingReadRuntime): AbortSignal => {
  runtime.signal?.throwIfAborted();
  const timeoutMs = runtime.billingTimeoutMs ?? READ_TIMEOUT_MS;
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return runtime.signal
    ? AbortSignal.any([runtime.signal, timeoutSignal])
    : timeoutSignal;
};

const raceAbort = async <T>(
  work: () => T | Promise<T>,
  signal: AbortSignal
): Promise<T> => {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () =>
      reject(signal.reason ?? new Error("The operation was aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const task = Promise.resolve().then(work);
  task.catch(() => undefined);
  try {
    return await Promise.race([task, aborted]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
};

export const resolveAdminKey = async (
  source: AdminKeySource,
  signal: AbortSignal
): Promise<string> => {
  signal.throwIfAborted();
  const raw =
    typeof source === "function"
      ? await raceAbort(() => source({ signal }), signal)
      : source;
  signal.throwIfAborted();
  const key = typeof raw === "string" ? raw.trim() : "";
  if (!key) {
    throw new Error("The billing admin key resolved to an empty value.");
  }
  return key;
};

export const utcMonthWindow = (
  at: Date
): { readonly resetsAt: Date; readonly startsAt: Date } => {
  const year = at.getUTCFullYear();
  const month = at.getUTCMonth();
  return {
    resetsAt: new Date(Date.UTC(year, month + 1, 1)),
    startsAt: new Date(Date.UTC(year, month, 1)),
  };
};

const readCostPage = async <T>(
  fetchImpl: typeof globalThis.fetch,
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal
): Promise<CostPage<T>> => {
  const response = await fetchImpl(url.href, {
    headers,
    redirect: "error",
    signal,
  });
  if (!response.ok) {
    throw new Error(`The billing report returned HTTP ${response.status}.`);
  }
  const page = (await response.json()) as CostPage<T>;
  if (!(Array.isArray(page.data) && typeof page.has_more === "boolean")) {
    throw new Error("The billing report did not contain cost data.");
  }
  return page;
};

const nextCursorOf = (
  page: CostPage<unknown>,
  cursors: Set<string>
): string => {
  const cursor = page.next_page;
  if (typeof cursor !== "string" || !cursor || cursors.has(cursor)) {
    throw new Error("The billing report did not include the next page.");
  }
  cursors.add(cursor);
  return cursor;
};

export const readPaginatedCosts = async <T>(
  url: URL,
  headers: Record<string, string>,
  amountOf: (row: T) => number,
  runtime: BillingReadRuntime,
  signal: AbortSignal
): Promise<{ readonly reportedThrough?: Date; readonly total: number }> => {
  const maxPages = runtime.maxBillingPages ?? DEFAULT_MAX_BILLING_PAGES;
  const fetchImpl = runtime.fetch ?? globalThis.fetch;
  const cursors = new Set<string>();
  let total = 0;
  let reportedThrough: Date | undefined;
  let pages = 0;
  let hasMore: boolean;
  do {
    pages += 1;
    if (pages > maxPages) {
      throw new Error(
        `The billing report exceeded the maximum page limit of ${maxPages}.`
      );
    }
    const page = await readCostPage<T>(fetchImpl, url, headers, signal);
    if (typeof page.data_refreshed_at === "string") {
      reportedThrough = new Date(page.data_refreshed_at);
    }
    for (const row of page.data) {
      total += amountOf(row);
    }
    if (!Number.isFinite(total)) {
      throw new Error("The billing report did not contain valid USD amounts.");
    }
    hasMore = page.has_more;
    if (hasMore) {
      url.searchParams.set("page", nextCursorOf(page, cursors));
    }
  } while (hasMore);
  return { reportedThrough, total };
};

export const markBillingAccount = (account: Account): Account => {
  Object.defineProperty(account, BILLING_ACCOUNT, {
    enumerable: false,
    value: true,
  });
  return account;
};

export const isBillingAccount = (account: Account): boolean =>
  BILLING_ACCOUNT in account;

export const validateBillingCap = (name: string, cap: number): void => {
  if (!Number.isFinite(cap) || cap < 0) {
    throw new Error(`Billing for "${name}" requires a nonnegative USD cap.`);
  }
};

export const validateAdminKey = (
  name: string,
  adminKey: AdminKeySource,
  scope?: string
): void => {
  const validKey =
    typeof adminKey === "function" ||
    (typeof adminKey === "string" && Boolean(adminKey.trim()));
  if (!validKey || scope?.trim() === "") {
    throw new Error(
      `Billing for "${name}" requires an admin key and a nonempty scope ID when scoped.`
    );
  }
};

export const billingAccount = (
  options: BillingAccountOptions,
  defaults: BillingReadRuntime = {}
): Account => {
  const { billing, name, provider } = options;
  validateBillingCap(name, billing.cap);
  if (typeof billing.readSpend !== "function") {
    throw new Error(`Billing for "${name}" requires a readSpend function.`);
  }
  const account: Account = {
    billing: "metered",
    history: async () => undefined,
    limits: async (callOptions?: AccountCallOptions): Promise<Reading> => {
      const runtime: BillingReadRuntime = {
        billingTimeoutMs:
          callOptions?.billingTimeoutMs ?? defaults.billingTimeoutMs,
        clock: callOptions?.clock ?? defaults.clock,
        fetch: callOptions?.fetch ?? defaults.fetch,
        maxBillingPages:
          callOptions?.maxBillingPages ?? defaults.maxBillingPages,
        signal: callOptions?.signal ?? defaults.signal,
      };
      const signal = billingSignal(runtime);
      const spend = await raceAbort(
        () => billing.readSpend({ signal }),
        signal
      );
      signal.throwIfAborted();
      const at = runtime.clock ? runtime.clock() : new Date();
      if (
        !(
          spend &&
          Number.isFinite(spend.spent) &&
          spend.startsAt <= at &&
          at < spend.resetsAt
        ) ||
        (spend.reportedThrough && !(spend.reportedThrough >= spend.startsAt))
      ) {
        return { billing: "metered", limits: [] };
      }
      return {
        billing: "metered",
        limits: [
          spendCap({
            cap: billing.cap,
            reportedThrough: spend.reportedThrough,
            resetsAt: spend.resetsAt,
            startsAt: spend.startsAt,
            used: spend.spent,
          }),
        ],
      };
    },
    name,
    ...(provider ? { provider } : {}),
  };
  return markBillingAccount(account);
};

export interface MeteredAccountOptions {
  readonly billing?: "metered" | "prepaid";
  readonly name: string;
  readonly provider?: Provider;
  readonly unsupported?: string;
}

export const meteredAccount = (options: MeteredAccountOptions): Account => {
  const billing = options.billing ?? "metered";
  return {
    billing,
    history: async () => undefined,
    limits: async () => ({
      billing,
      limits: [],
      ...(options.unsupported === undefined
        ? {}
        : { unsupported: options.unsupported }),
    }),
    name: options.name,
    ...(options.provider ? { provider: options.provider } : {}),
  };
};
