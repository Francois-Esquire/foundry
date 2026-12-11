import { type ReportedLimit, window } from "../../limit";
import type { Reading } from "../../snapshot";
import { dateFrom, finite, record, text } from "../payload";
import {
  type AnthropicDetails,
  type AnthropicEarlyResetKind,
  type AnthropicEarlyResetOption,
  type AnthropicEarlyResets,
  capOf,
  detailsOf,
  modelWindowsOf,
  windowOf,
} from "./limits";

const OAUTH_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const OAUTH_BETA_HEADER = "oauth-2025-04-20";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const TOKEN_PATTERN = /^[\x21-\x7e]+$/;
const USER_AGENT_PATTERN = /^[\x20-\x7e]+$/;
const GRANT_ID_PATTERN = /^[a-z0-9_-]{1,40}$/;
const COMPLETE_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const NAMED_WEEKLY_BUCKETS: readonly (readonly [string, string])[] = [
  ["seven_day_opus", "Opus"],
  ["seven_day_sonnet", "Sonnet"],
];

const EARLY_RESET_ORDER: readonly AnthropicEarlyResetKind[] = [
  "hourly",
  "weekly",
  "fable",
  "full",
];

export type AnthropicFetch = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export interface AnthropicOAuthUsageOptions {
  readonly accessToken: string;
  readonly clock?: () => Date;
  readonly fetch?: AnthropicFetch;
  readonly includeEarlyResets?: boolean;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly userAgent?: string;
}

interface ParsedGrant {
  readonly endsAt?: Date;
  readonly id: string;
  readonly kind: AnthropicEarlyResetKind;
  readonly resetsLeft: number;
}

const parseFutureTimestamp = (
  value: unknown,
  nowMs: number
): Date | undefined => {
  if (typeof value !== "string" || !COMPLETE_TIMESTAMP.test(value)) {
    return;
  }
  const [year, month, day] = value.slice(0, 10).split("-").map(Number);
  if (year === undefined || month === undefined || day === undefined) {
    return;
  }
  const parsed = Date.parse(value);
  if (
    Number.isNaN(parsed) ||
    parsed <= nowMs ||
    Date.UTC(year, month - 1, day) > Date.UTC(year, month, 0)
  ) {
    return;
  }
  return new Date(parsed);
};

const isWeeklyClearKey = (entry: unknown): boolean =>
  typeof entry === "string" &&
  (entry === "seven_day" || entry.startsWith("seven_day_"));

const kindOfGrant = (
  grant: Record<string, unknown>
): AnthropicEarlyResetKind | undefined => {
  if (grant.gives_back_weekly === true) {
    return "fable";
  }
  if (grant.type === "session") {
    return "hourly";
  }
  if (grant.type === "weekly" || grant.type === "full") {
    return grant.type;
  }
  const clears = Array.isArray(grant.clears) ? grant.clears : [];
  if (clears.length === 0) {
    return;
  }
  let clearsHourly = false;
  let clearsWeekly = false;
  for (const entry of clears) {
    if (entry === "five_hour") {
      clearsHourly = true;
    } else if (isWeeklyClearKey(entry)) {
      clearsWeekly = true;
    } else {
      return;
    }
  }
  if (clearsHourly && !clearsWeekly) {
    return "hourly";
  }
  if (clearsWeekly && !clearsHourly) {
    return "weekly";
  }
  return "full";
};

const parseGrant = (value: unknown, nowMs: number): ParsedGrant | undefined => {
  const grant = record(value);
  const id = text(grant.id);
  const resetsLeft = grant.resets_left;
  const kind = kindOfGrant(grant);
  if (
    !(id && GRANT_ID_PATTERN.test(id)) ||
    kind === undefined ||
    !finite(resetsLeft) ||
    !Number.isInteger(resetsLeft) ||
    resetsLeft <= 0 ||
    grant.paused === true ||
    grant.usable_now !== true
  ) {
    return;
  }
  let endsAt: Date | undefined;
  if (grant.ends_at !== undefined && grant.ends_at !== null) {
    endsAt = parseFutureTimestamp(grant.ends_at, nowMs);
    if (endsAt === undefined) {
      return;
    }
  }
  return {
    ...(endsAt ? { endsAt } : {}),
    id,
    kind,
    resetsLeft,
  };
};

const groupEarlyResetOptions = (
  live: readonly ParsedGrant[]
): readonly AnthropicEarlyResetOption[] => {
  const byKind = new Map<AnthropicEarlyResetKind, ParsedGrant[]>();
  for (const grant of live) {
    const list = byKind.get(grant.kind);
    if (list) {
      list.push(grant);
    } else {
      byKind.set(grant.kind, [grant]);
    }
  }
  const options: AnthropicEarlyResetOption[] = [];
  for (const kind of EARLY_RESET_ORDER) {
    const grants = byKind.get(kind);
    const target = grants?.[0];
    if (!(grants && target)) {
      continue;
    }
    options.push({
      availableCount: grants.reduce((sum, grant) => sum + grant.resetsLeft, 0),
      ...(target.endsAt ? { expiresAt: target.endsAt } : {}),
      grantId: target.id,
      kind,
    });
  }
  return options;
};

const earlyResetsOf = (
  value: unknown,
  nowMs: number
): AnthropicEarlyResets | undefined => {
  const block = record(value);
  if (block.eligible !== true) {
    return;
  }
  const rawGrants = Array.isArray(block.grants) ? block.grants : [];
  const live = rawGrants
    .map((entry) => parseGrant(entry, nowMs))
    .filter((entry): entry is ParsedGrant => entry !== undefined);
  const nextId = text(block.next_grant_id);
  const next = nextId ? live.find((grant) => grant.id === nextId) : undefined;
  return {
    availableCount: live.reduce((sum, grant) => sum + grant.resetsLeft, 0),
    ...(next?.endsAt ? { nextExpiresAt: next.endsAt } : {}),
    ...(next ? { nextGrantId: next.id } : {}),
    options: groupEarlyResetOptions(live),
  };
};

const modelKey = (model: string): string => model.trim().toLowerCase();

const rawScopedModelName = (
  scope: Record<string, unknown>
): string | undefined =>
  text(scope.model) ?? text(record(scope.model).display_name);

const rawScopedWindowsOf = (
  rawLimits: unknown,
  seen: Set<string>
): ReportedLimit[] => {
  const found: ReportedLimit[] = [];
  for (const entry of (Array.isArray(rawLimits) ? rawLimits : []).map(record)) {
    if (entry.kind !== "weekly_scoped" && entry.type !== "weekly_scoped") {
      continue;
    }
    const model = rawScopedModelName(record(entry.scope));
    let usedPercent: number | undefined;
    if (finite(entry.percent)) {
      usedPercent = entry.percent;
    } else if (finite(entry.utilization)) {
      usedPercent = entry.utilization;
    }
    if (!model || usedPercent === undefined) {
      continue;
    }
    const key = modelKey(model);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    found.push(
      window.weekly({
        model,
        resetsAt: dateFrom(entry.resets_at),
        usedPercent,
      })
    );
  }
  return found;
};

const namedWeeklyWindowsOf = (
  payload: Record<string, unknown>,
  seen: Set<string>
): ReportedLimit[] => {
  const found: ReportedLimit[] = [];
  for (const [key, model] of NAMED_WEEKLY_BUCKETS) {
    const normalized = modelKey(model);
    if (seen.has(normalized)) {
      continue;
    }
    const limit = windowOf(
      (fields) => window.weekly({ ...fields, model }),
      payload[key]
    );
    if (limit) {
      seen.add(normalized);
      found.push(limit);
    }
  }
  return found;
};

const dedupeScopedWindows = (
  scoped: readonly ReportedLimit[],
  seen: Set<string>
): ReportedLimit[] => {
  const unique: ReportedLimit[] = [];
  for (const limit of scoped) {
    if (limit.kind !== "window" || limit.model === undefined) {
      unique.push(limit);
      continue;
    }
    const key = modelKey(limit.model);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(limit);
  }
  return unique;
};

export const decodeAnthropicOAuthUsage = (
  value: unknown,
  now: Date = new Date()
): Reading => {
  const payload = record(value);
  const seenModels = new Set<string>();
  const scoped = dedupeScopedWindows(
    modelWindowsOf(payload.model_scoped),
    seenModels
  );
  const windows = [
    windowOf(
      (fields) => window.hourly({ ...fields, hours: 5 }),
      payload.five_hour
    ),
    windowOf(window.weekly, payload.seven_day),
    ...scoped,
    ...rawScopedWindowsOf(payload.limits, seenModels),
    ...namedWeeklyWindowsOf(payload, seenModels),
  ].filter((limit): limit is ReportedLimit => limit !== undefined);
  const cap = capOf(payload);
  const limits = cap ? [...windows, cap] : windows;
  if (limits.length === 0) {
    throw new Error("Anthropic OAuth usage response contained no limits.");
  }
  const earlyResets = earlyResetsOf(payload.cedar_ember, now.getTime());
  const details: AnthropicDetails = {
    ...detailsOf(payload.extra_usage),
    ...(earlyResets ? { earlyResets } : {}),
  };
  return {
    details: { anthropic: details },
    limits,
  };
};

const buildOAuthHeaders = (
  options: Pick<AnthropicOAuthUsageOptions, "accessToken" | "userAgent">
): Record<string, string> => {
  const token = options.accessToken.trim();
  if (!(token && TOKEN_PATTERN.test(token))) {
    throw new Error("Anthropic OAuth access token is missing or invalid.");
  }
  const userAgent = options.userAgent?.trim();
  if (userAgent && !USER_AGENT_PATTERN.test(userAgent)) {
    throw new Error("Anthropic OAuth user-agent header is invalid.");
  }
  return {
    accept: "application/json",
    "anthropic-beta": OAUTH_BETA_HEADER,
    authorization: `Bearer ${token}`,
    ...(userAgent ? { "user-agent": userAgent } : {}),
  };
};

const cancelBody = (response: Response): void => {
  response.body?.cancel().catch(() => undefined);
};

const assertOAuthResponse = (response: Response): void => {
  if (
    response.redirected ||
    (response.status >= 300 && response.status < 400)
  ) {
    cancelBody(response);
    throw new Error(
      "Anthropic OAuth usage refused an HTTP redirect to protect credentials."
    );
  }
  if (response.status === 401 || response.status === 403) {
    cancelBody(response);
    throw new Error(
      "Anthropic OAuth usage request was rejected as unauthorized."
    );
  }
  if (!response.ok) {
    cancelBody(response);
    throw new Error(
      `Anthropic OAuth usage request failed with HTTP ${response.status}.`
    );
  }
};

const raceAbort = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> => {
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
};

export const readAnthropicOAuthUsage = async (
  options: AnthropicOAuthUsageOptions
): Promise<Reading> => {
  options.signal?.throwIfAborted();
  const headers = buildOAuthHeaders(options);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(
      "Anthropic OAuth usage timeoutMs must be a positive finite number."
    );
  }
  const url = new URL(OAUTH_USAGE_URL);
  if (options.includeEarlyResets) {
    url.searchParams.set("cedar_ember", "1");
  }
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => controller.abort(options.signal?.reason);
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort(
        new Error(
          `Anthropic OAuth usage did not respond within ${timeoutMs} ms.`
        )
      );
    },
    Math.min(timeoutMs, MAX_TIMEOUT_MS)
  );
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const response = await raceAbort(
      fetchImpl(url.toString(), {
        headers,
        method: "GET",
        redirect: "error",
        signal: controller.signal,
      }),
      controller.signal
    );
    assertOAuthResponse(response);
    const payload: unknown = await raceAbort(
      response.json(),
      controller.signal
    );
    controller.signal.throwIfAborted();
    return decodeAnthropicOAuthUsage(
      payload,
      (options.clock ?? (() => new Date()))()
    );
  } catch (error) {
    if (timedOut) {
      throw new Error(
        `Anthropic OAuth usage did not respond within ${timeoutMs} ms.`,
        { cause: error }
      );
    }
    if (options.signal?.aborted) {
      throw options.signal.reason ?? error;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
};
