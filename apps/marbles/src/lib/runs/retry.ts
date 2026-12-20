import type { RetryPolicy } from "@foundry/queue";
import type { RunRetryPolicy } from "~/lib/definitions";

type Backoff = NonNullable<RetryPolicy["backoff"]>;
type Authored = NonNullable<RunRetryPolicy["backoff"]>;

const DURATION_UNITS = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  ms: 1,
  s: 1000,
} as const;

const DURATION_PATTERN = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/;

function retryDurationMs(value: number | string): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`Unparseable duration: ${String(value)}`);
    }
    return value;
  }
  const match = DURATION_PATTERN.exec(value.trim());
  if (!match) {
    throw new Error(`Unparseable duration: ${value}`);
  }
  const unit = match[2] as keyof typeof DURATION_UNITS;
  const ms = Number(match[1]) * DURATION_UNITS[unit];
  if (!Number.isFinite(ms)) {
    throw new Error(`Unparseable duration: ${value}`);
  }
  return ms;
}

const ceiling = (max: number | string | undefined) =>
  max === undefined ? {} : { maxDelayMs: retryDurationMs(max) };

function backoffOf(backoff: Authored): Backoff {
  switch (backoff.kind) {
    case "fixed":
      return { delayMs: retryDurationMs(backoff.delay), kind: "fixed" };
    case "exponential":
      return {
        ...(backoff.factor === undefined ? {} : { factor: backoff.factor }),
        initialMs: retryDurationMs(backoff.initial),
        kind: "exponential",
        ...ceiling(backoff.max),
      };
    case "linear":
      return {
        initialMs: retryDurationMs(backoff.initial),
        kind: "linear",
        stepMs: retryDurationMs(backoff.step),
        ...ceiling(backoff.max),
      };
    default:
      return {
        initialMs: retryDurationMs(backoff.initial),
        kind: "jittered",
        ...ceiling(backoff.max),
      };
  }
}

export function queueRetryOf(policy: RunRetryPolicy): RetryPolicy {
  return {
    ...(policy.backoff === undefined
      ? {}
      : { backoff: backoffOf(policy.backoff) }),
    maxAttempts: policy.maxAttempts ?? 1,
    ...(policy.maxElapsed === undefined
      ? {}
      : { maxElapsedMs: retryDurationMs(policy.maxElapsed) }),
  };
}
