import { type ReportedLimit, window } from "../../limit";
import type { Reading } from "../../snapshot";
import { bearer, fetchJson } from "../http";
import { dateFrom, finite, record, text } from "../payload";
import {
  CURSOR_OVERSIZED_MESSAGE,
  type CursorUsageFetch,
  DEFAULT_CURSOR_API_ENDPOINT,
  exchangeCursorApiKey,
  isDefaultCursorApiEndpoint,
  normalizeCursorApiEndpoint,
} from "./api-key";

const DEFAULT_USAGE_TIMEOUT_MS = 10_000;

export interface ReadCursorLimitsOptions {
  readonly allowCustomEndpoint?: boolean;
  readonly apiKey?: string;
  readonly authToken?: string;
  readonly endpoint?: string;
  readonly fetch?: CursorUsageFetch;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

const PLAN_USAGE_WINDOWS = [
  { key: "totalPercentUsed" },
  { key: "autoPercentUsed", model: "auto" },
  { key: "apiPercentUsed", model: "api" },
] as const;

function parseCycleDate(value: unknown): Date | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return undefined;
    }
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      return dateFrom(numeric);
    }
    return dateFrom(trimmed);
  }
  return dateFrom(value);
}

export function decodeCursorUsageReading(payload: unknown): Reading {
  const body = record(payload);
  const resetsAt = parseCycleDate(body.billingCycleEnd);
  const planUsage = record(body.planUsage);
  const limits: ReportedLimit[] = [];
  for (const entry of PLAN_USAGE_WINDOWS) {
    const usedPercent = planUsage[entry.key];
    if (!finite(usedPercent)) {
      continue;
    }
    limits.push(
      window.monthly({
        ...("model" in entry ? { model: entry.model } : {}),
        ...(resetsAt === undefined ? {} : { resetsAt }),
        usedPercent,
      })
    );
  }
  if (limits.length === 0) {
    return {
      limits: [],
      unsupported: "This Grok Build account reports no plan usage windows.",
    };
  }
  return {
    billing: "allowance",
    limits,
  };
}

export async function readCursorLimits(
  options: ReadCursorLimitsOptions
): Promise<Reading> {
  options.signal?.throwIfAborted();
  const endpoint = normalizeCursorApiEndpoint(
    options.endpoint ?? DEFAULT_CURSOR_API_ENDPOINT
  );
  const isDefaultEndpoint = isDefaultCursorApiEndpoint(endpoint);
  let token = text(options.authToken);
  const apiKey = text(options.apiKey);
  if (
    token !== undefined &&
    !isDefaultEndpoint &&
    !options.allowCustomEndpoint
  ) {
    throw new Error(
      "Refusing to send ambient Grok Build credentials to a non-default Cursor endpoint."
    );
  }
  if (token === undefined && apiKey !== undefined) {
    if (!isDefaultEndpoint) {
      return {
        limits: [],
        unsupported:
          "Grok Build usage for an API key requires the default Cursor endpoint.",
      };
    }
    token = await exchangeCursorApiKey({
      apiKey,
      endpoint,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.timeoutMs === undefined
        ? {}
        : { timeoutMs: options.timeoutMs }),
    });
  }
  if (token === undefined) {
    return {
      limits: [],
      unsupported:
        "Grok Build usage requires CURSOR_AUTH_TOKEN or CURSOR_API_KEY.",
    };
  }
  const authorization = bearer(token, "Cursor auth token");
  return decodeCursorUsageReading(
    await fetchJson({
      body: "{}",
      fetch: options.fetch,
      headers: {
        accept: "application/json",
        authorization,
        "connect-protocol-version": "1",
        "content-type": "application/json",
        "x-cursor-client-type": "cli",
      },
      method: "POST",
      onResponse: (response) => {
        if (!response.ok) {
          throw new Error(
            `Grok Build usage request failed with HTTP ${response.status}.`
          );
        }
      },
      oversizedMessage: CURSOR_OVERSIZED_MESSAGE,
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS,
      url: `${endpoint}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`,
    })
  );
}
