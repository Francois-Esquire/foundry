import { withAbort } from "@foundry/lib/abort";
import {
  type BillingReadRuntime,
  billingSignal,
  markBillingAccount,
  validateBillingCap,
} from "./billing-account";
import { balance, compact, type ReportedLimit, spendCap } from "./limit";
import { DEFAULT_MAX_RESPONSE_BYTES, readBoundedJson } from "./providers/http";
import type { BillingModel, Identity, Reading } from "./snapshot";
import type { Account, AccountCallOptions, Provider } from "./usage";

const BUDGET_ACCOUNT: unique symbol = Symbol.for(
  "@foundry/usage/budget-account"
);
const DEFAULT_TIMEOUT_MS = 10_000;
const EPOCH_SECONDS_THRESHOLD = 1e12;

const CAP_KEYS = [
  "max_budget",
  "maxBudget",
  "budget",
  "cap",
  "limit",
  "hard_limit_usd",
  "hardLimitUsd",
] as const;

const SPENT_KEYS = [
  "spend",
  "spent",
  "used",
  "total_spend",
  "totalSpend",
  "usage",
] as const;

const REMAINING_KEYS = [
  "remaining",
  "remaining_budget",
  "remainingBudget",
  "balance",
] as const;

const ENVELOPE_KEYS = [
  "info",
  "user_info",
  "team_info",
  "data",
  "budget",
] as const;

export interface BudgetReading {
  readonly cap?: number;
  readonly identity?: Identity;
  readonly limits?: readonly ReportedLimit[];
  readonly remaining?: number;
  readonly reportedThrough?: Date;
  readonly resetsAt?: Date;
  readonly spent?: number;
  readonly startsAt?: Date;
  readonly unsupported?: string;
}

export type BudgetReadFn = (options: {
  readonly signal: AbortSignal;
}) => BudgetReading | undefined | Promise<BudgetReading | undefined>;

export type BudgetFetch = (
  input: string | URL,
  init?: RequestInit
) => Promise<Response>;

export type BudgetHeaders =
  | Headers
  | readonly (readonly [string, string])[]
  | Readonly<Record<string, string>>;

export interface BudgetEndpoint {
  readonly body?:
    | NonNullable<RequestInit["body"]>
    | Readonly<Record<string, unknown>>;
  readonly fetch?: BudgetFetch;
  readonly headers?:
    | BudgetHeaders
    | (() => BudgetHeaders | Promise<BudgetHeaders>);
  readonly maxBytes?: number;
  readonly method?: "GET" | "POST";
  readonly parse?: (
    payload: unknown,
    context: { readonly response: Response }
  ) => BudgetReading | undefined;
  readonly url: string | URL;
}

export interface BudgetAccountOptions {
  readonly cap?: number;
  readonly endpoint?: BudgetEndpoint;
  readonly identity?: Identity;
  readonly label?: string;
  readonly name: string;
  readonly provider?: Provider;
  readonly read?: BudgetReadFn;
  readonly targets?: readonly string[];
  readonly timeoutMs?: number;
}

export interface BudgetAccount extends Account {
  bind(account: Account): Account;
  readonly targets: readonly string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) &&
  (Object.getPrototypeOf(value) === Object.prototype ||
    Object.getPrototypeOf(value) === null);

const finiteNumberFrom = (
  source: Record<string, unknown>,
  keys: readonly string[]
): number | undefined => {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
};

const firstNonEmptyString = (
  sources: readonly Record<string, unknown>[],
  keys: readonly string[]
): string | undefined => {
  for (const source of sources) {
    for (const key of keys) {
      const value = source[key];
      if (typeof value === "string" && value.trim() !== "") {
        return value.trim();
      }
    }
  }
  return undefined;
};

const parseDateValue = (value: unknown): Date | undefined => {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = Math.abs(value) < EPOCH_SECONDS_THRESHOLD ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date;
  }
  return undefined;
};

const dateFrom = (
  source: Record<string, unknown>,
  keys: readonly string[]
): Date | undefined => {
  for (const key of keys) {
    const parsed = parseDateValue(source[key]);
    if (parsed !== undefined) {
      return parsed;
    }
  }
  return undefined;
};

const hasBudgetMetric = (source: Record<string, unknown>): boolean =>
  finiteNumberFrom(source, CAP_KEYS) !== undefined ||
  finiteNumberFrom(source, SPENT_KEYS) !== undefined ||
  finiteNumberFrom(source, REMAINING_KEYS) !== undefined;

type EnvelopeKind = (typeof ENVELOPE_KEYS)[number] | "root";

const primaryBudgetScope = (
  payload: Record<string, unknown>
):
  | { readonly kind: EnvelopeKind; readonly scope: Record<string, unknown> }
  | undefined => {
  for (const key of ENVELOPE_KEYS) {
    const nested = payload[key];
    if (isRecord(nested) && hasBudgetMetric(nested)) {
      return { kind: key, scope: nested };
    }
  }
  return hasBudgetMetric(payload)
    ? { kind: "root", scope: payload }
    : undefined;
};

const identityKeysFor = (kind: EnvelopeKind): readonly string[] => {
  switch (kind) {
    case "info":
      return ["key_alias"];
    case "team_info":
      return ["team_alias", "team_id"];
    case "user_info":
      return ["user_id"];
    default:
      return [
        "key_alias",
        "team_alias",
        "team_id",
        "user_id",
        "organization_id",
        "account_id",
        "id",
      ];
  }
};

const identityFromSources = (
  kind: EnvelopeKind,
  sources: readonly Record<string, unknown>[]
): Identity | undefined => {
  const id = firstNonEmptyString(sources, identityKeysFor(kind));
  if (id === undefined) {
    return undefined;
  }
  const email = firstNonEmptyString(sources, ["user_email", "email"]);
  const plan = firstNonEmptyString(sources, [
    "plan",
    "tier",
    "budget_duration",
  ]);
  return compact<Identity>({ email, id, plan });
};

export const parseGatewayBudget = (
  payload: unknown
): BudgetReading | undefined => {
  if (!isRecord(payload)) {
    return undefined;
  }
  const found = primaryBudgetScope(payload);
  if (found === undefined) {
    return undefined;
  }
  const { kind, scope } = found;
  const cap = finiteNumberFrom(scope, CAP_KEYS);
  const spent = finiteNumberFrom(scope, SPENT_KEYS);
  const remaining = finiteNumberFrom(scope, REMAINING_KEYS);
  const identitySources = scope === payload ? [scope] : [scope, payload];
  return compact<BudgetReading>({
    cap,
    identity: identityFromSources(kind, identitySources),
    remaining,
    reportedThrough: dateFrom(scope, [
      "reported_through",
      "reportedThrough",
      "updated_at",
      "updatedAt",
    ]),
    resetsAt: dateFrom(scope, [
      "budget_reset_at",
      "budgetResetAt",
      "resets_at",
      "resetsAt",
      "period_end",
    ]),
    spent,
    startsAt: dateFrom(scope, [
      "starts_at",
      "startsAt",
      "budget_start_at",
      "period_start",
    ]),
  });
};

const isLoopbackHost = (hostname: string): boolean => {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
};

const assertSafeEndpointUrl = (name: string, url: string | URL): URL => {
  const parsed = url instanceof URL ? url : new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(
      `Budget "${name}" endpoint must use https:// or http:// (got "${parsed.protocol}").`
    );
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
    throw new Error(
      `Budget "${name}" refuses plaintext HTTP to "${parsed.hostname}"; use https:// or a loopback address.`
    );
  }
  return parsed;
};

const validateOptions = (options: BudgetAccountOptions): void => {
  if (typeof options.name !== "string" || options.name.trim() === "") {
    throw new Error("Budget account requires a non-empty name.");
  }
  if (options.cap !== undefined) {
    validateBillingCap(options.name, options.cap);
  }
  if (
    options.timeoutMs !== undefined &&
    (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
  ) {
    throw new RangeError(
      `Budget "${options.name}" option \`timeoutMs\` must be a finite number > 0.`
    );
  }
  const hasEndpoint = options.endpoint !== undefined;
  const hasRead = options.read !== undefined;
  if (hasEndpoint === hasRead) {
    throw new Error(
      `Budget "${options.name}" requires exactly one of \`endpoint\` or \`read\`.`
    );
  }
  if (hasRead && typeof options.read !== "function") {
    throw new Error(`Budget "${options.name}" requires a read function.`);
  }
  if (
    options.endpoint?.maxBytes !== undefined &&
    (!Number.isInteger(options.endpoint.maxBytes) ||
      options.endpoint.maxBytes < 1)
  ) {
    throw new RangeError(
      `Budget "${options.name}" option \`endpoint.maxBytes\` must be a positive integer.`
    );
  }
};

const toHeaders = (input: BudgetHeaders | undefined): Headers => {
  if (input === undefined) {
    return new Headers();
  }
  if (input instanceof Headers) {
    return new Headers(input);
  }
  if (Array.isArray(input)) {
    const headers = new Headers();
    for (const [key, value] of input) {
      headers.append(key, value);
    }
    return headers;
  }
  return new Headers(input as Record<string, string>);
};

const resolveRequest = async (
  name: string,
  endpoint: BudgetEndpoint,
  signal: AbortSignal
): Promise<{ readonly init: RequestInit; readonly url: URL }> => {
  const {
    body: rawBody,
    headers: endpointHeaders,
    method: explicitMethod,
  } = endpoint;
  const rawHeaders =
    typeof endpointHeaders === "function"
      ? await endpointHeaders()
      : endpointHeaders;
  const headers = toHeaders(rawHeaders);
  const url = assertSafeEndpointUrl(name, endpoint.url);
  if (!headers.has("accept")) {
    headers.set("accept", "application/json");
  }
  let body: RequestInit["body"];
  if (isPlainObject(rawBody)) {
    body = JSON.stringify(rawBody);
    if (!headers.has("content-type")) {
      headers.set("content-type", "application/json");
    }
  } else {
    body = rawBody;
  }
  const method = explicitMethod ?? (body === undefined ? "GET" : "POST");
  return {
    init: {
      ...(body === undefined ? {} : { body }),
      headers,
      method,
      redirect: "error",
      signal,
    },
    url,
  };
};

const createEndpointReader = (
  name: string,
  endpoint: BudgetEndpoint
): BudgetReadFn => {
  const fetcher: BudgetFetch =
    endpoint.fetch ?? ((input, init) => globalThis.fetch(input, init));
  if (typeof fetcher !== "function") {
    throw new Error(
      `Budget "${name}" requires a fetch implementation to query its endpoint.`
    );
  }
  const parse = endpoint.parse ?? parseGatewayBudget;
  const maxBytes = endpoint.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  return async ({ signal }) => {
    const { init, url } = await resolveRequest(name, endpoint, signal);
    signal.throwIfAborted();
    const response = await fetcher(url, init);
    if (!response.ok) {
      response.body?.cancel().catch(() => undefined);
      throw new Error(
        `Budget "${name}" endpoint responded with HTTP ${String(response.status)}.`
      );
    }
    const payload = await readBoundedJson(
      response,
      signal,
      maxBytes,
      `Budget "${name}" response exceeded maximum allowed size (${String(maxBytes)} bytes).`
    );
    return parse(payload, { response });
  };
};

const isWithinPeriod = (reading: BudgetReading, at: Date): boolean => {
  if (reading.startsAt && !(reading.startsAt <= at)) {
    return false;
  }
  if (reading.resetsAt && !(at < reading.resetsAt)) {
    return false;
  }
  if (
    reading.reportedThrough &&
    reading.startsAt &&
    !(reading.reportedThrough >= reading.startsAt)
  ) {
    return false;
  }
  return true;
};

const resolveBudgetLimits = (
  reading: BudgetReading | undefined,
  configuredCap: number | undefined,
  at: Date
): {
  readonly billing: BillingModel;
  readonly limits: readonly ReportedLimit[];
  readonly unsupported?: string;
} => {
  const extraLimits = reading?.limits ?? [];
  if (reading === undefined || !isWithinPeriod(reading, at)) {
    return { billing: "metered", limits: extraLimits };
  }
  const cap = reading.cap ?? configuredCap;
  const spent =
    reading.spent ??
    (cap !== undefined && reading.remaining !== undefined
      ? Math.max(0, cap - reading.remaining)
      : undefined);

  if (
    cap !== undefined &&
    spent !== undefined &&
    Number.isFinite(cap) &&
    cap >= 0 &&
    Number.isFinite(spent)
  ) {
    return {
      billing: "metered",
      limits: [
        spendCap({
          cap,
          reportedThrough: reading.reportedThrough,
          resetsAt: reading.resetsAt,
          startsAt: reading.startsAt,
          used: spent,
        }),
        ...extraLimits,
      ],
    };
  }
  if (
    cap === undefined &&
    reading.remaining !== undefined &&
    Number.isFinite(reading.remaining)
  ) {
    return {
      billing: "prepaid",
      limits: [balance({ remaining: reading.remaining }), ...extraLimits],
    };
  }
  return compact({
    billing: "metered" as const,
    limits: extraLimits,
    unsupported: reading.unsupported,
  });
};

const toReading = (
  reading: BudgetReading | undefined,
  at: Date,
  options: BudgetAccountOptions
): Reading => {
  const identity: Identity =
    reading?.identity ??
    options.identity ??
    compact<Identity>({
      id: options.name,
      plan: options.label,
    });
  const resolved = resolveBudgetLimits(reading, options.cap, at);
  return compact<Reading>({
    billing: resolved.billing,
    identity,
    limits: resolved.limits,
    unsupported: resolved.unsupported,
  });
};

const mergeBoundReading = (
  targetReading: Reading,
  budgetReading: Reading,
  targetBilling: BillingModel | undefined
): Reading => {
  const budgetHasSpendCap = budgetReading.limits.some(
    (limit) => limit.kind === "spend-cap"
  );
  const preservedTargetLimits = budgetHasSpendCap
    ? targetReading.limits.filter((limit) => limit.kind !== "spend-cap")
    : targetReading.limits;
  const limits = [...preservedTargetLimits, ...budgetReading.limits];
  const billing =
    targetReading.billing ??
    targetBilling ??
    (preservedTargetLimits.length > 0 ? undefined : budgetReading.billing);
  const identity = targetReading.identity ?? budgetReading.identity;
  const unsupported =
    limits.length > 0
      ? undefined
      : (targetReading.unsupported ?? budgetReading.unsupported);
  return compact<Reading>({
    billing,
    details: targetReading.details,
    identity,
    limits,
    unsupported,
  });
};

interface InFlightRead {
  readonly controller: AbortController;
  promise: Promise<BudgetReading | undefined>;
  waiters: number;
}

export const isBudgetAccount = (value: unknown): value is BudgetAccount =>
  typeof value === "object" && value !== null && BUDGET_ACCOUNT in value;

export const budgetAccount = (
  options: BudgetAccountOptions,
  defaults: BillingReadRuntime = {}
): BudgetAccount => {
  validateOptions(options);
  const { name, provider } = options;
  const targets = Object.freeze(
    [...new Set((options.targets ?? []).map((target) => target.trim()))].filter(
      (target) => target.length > 0
    )
  );
  const readFn: BudgetReadFn =
    options.read ??
    createEndpointReader(name, options.endpoint as BudgetEndpoint);

  let inFlight: InFlightRead | undefined;

  const readLimits = async (
    callOptions?: AccountCallOptions
  ): Promise<Reading> => {
    const runtime: BillingReadRuntime = {
      billingTimeoutMs:
        callOptions?.billingTimeoutMs ??
        options.timeoutMs ??
        defaults.billingTimeoutMs ??
        DEFAULT_TIMEOUT_MS,
      clock: callOptions?.clock ?? defaults.clock,
      signal: callOptions?.signal ?? defaults.signal,
    };
    const callerSignal = billingSignal(runtime);

    if (inFlight === undefined) {
      const controller = new AbortController();
      const current: InFlightRead = {
        controller,
        promise: Promise.resolve(undefined),
        waiters: 0,
      };
      const promise = (async () => {
        try {
          const result = await withAbort(
            Promise.resolve().then(() => {
              controller.signal.throwIfAborted();
              return readFn({ signal: controller.signal });
            }),
            controller.signal
          );
          controller.signal.throwIfAborted();
          return result;
        } finally {
          if (inFlight === current) {
            inFlight = undefined;
          }
        }
      })();
      promise.catch(() => undefined);
      current.promise = promise;
      inFlight = current;
    }

    const active = inFlight;
    active.waiters += 1;
    let waiting = true;
    const onCallerAbort = (): void => {
      if (!waiting) {
        return;
      }
      waiting = false;
      active.waiters -= 1;
      if (active.waiters <= 0) {
        if (inFlight === active) {
          inFlight = undefined;
        }
        active.controller.abort(callerSignal.reason);
      }
    };
    callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    try {
      const raw = await withAbort(active.promise, callerSignal);
      callerSignal.throwIfAborted();
      const at = runtime.clock ? runtime.clock() : new Date();
      return toReading(raw, at, options);
    } finally {
      if (waiting) {
        waiting = false;
        active.waiters -= 1;
      }
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
  };

  const bind = (target: Account): Account => ({
    ...(target.billing === undefined ? {} : { billing: target.billing }),
    history: (since, callOptions) => target.history(since, callOptions),
    limits: async (callOptions) => {
      const [targetResult, budgetResult] = await Promise.allSettled([
        target.limits(callOptions),
        readLimits(callOptions),
      ]);
      if (budgetResult.status === "rejected") {
        throw budgetResult.reason;
      }
      if (targetResult.status === "rejected") {
        if (budgetResult.value.limits.length > 0) {
          return budgetResult.value;
        }
        throw targetResult.reason;
      }
      return mergeBoundReading(
        targetResult.value,
        budgetResult.value,
        target.billing
      );
    },
    name: target.name,
    ...(target.provider ? { provider: target.provider } : {}),
  });

  const account: BudgetAccount = {
    billing: "metered",
    bind,
    history: async () => undefined,
    limits: readLimits,
    name,
    ...(provider ? { provider } : {}),
    targets,
  };

  Object.defineProperty(account, BUDGET_ACCOUNT, {
    enumerable: false,
    value: true,
  });
  markBillingAccount(account);
  return account;
};
