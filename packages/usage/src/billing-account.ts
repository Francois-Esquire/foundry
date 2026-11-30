import { spendCap } from "./limit";
import type { Reading } from "./snapshot";
import type { Account, AccountCallOptions, Provider } from "./usage";

const BILLING_ACCOUNT: unique symbol = Symbol.for(
  "@foundry/usage/billing-account"
);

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
  readonly signal?: AbortSignal;
}

const READ_TIMEOUT_MS = 10_000;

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
