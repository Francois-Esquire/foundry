import { type ReportedLimit, window } from "../../limit";
import type { Reading } from "../../snapshot";
import { dateFrom, finite, record, text } from "../payload";
import {
  type CursorUsageFetch,
  composeTimeoutSignal,
  DEFAULT_CURSOR_API_ENDPOINT,
  exchangeCursorApiKey,
  isDefaultCursorApiEndpoint,
  normalizeCursorApiEndpoint,
  readBoundedJson,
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
  const signal = composeTimeoutSignal(
    options.signal,
    options.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS
  );
  signal.throwIfAborted();
  const transport = options.fetch ?? globalThis.fetch;
  const response = await transport(
    `${endpoint}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`,
    {
      body: "{}",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        "connect-protocol-version": "1",
        "content-type": "application/json",
        "x-cursor-client-type": "cli",
      },
      method: "POST",
      redirect: "error",
      signal,
    }
  );
  if (!response.ok) {
    throw new Error(
      `Grok Build usage request failed with HTTP ${response.status}.`
    );
  }
  return decodeCursorUsageReading(await readBoundedJson(response, signal));
}
