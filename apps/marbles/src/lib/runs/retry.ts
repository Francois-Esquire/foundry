import type { RetryPolicy } from "@foundry/queue";
import type { RunRetryPolicy } from "~/lib/definitions";
import { timeoutMs } from "~/lib/schedule/cadence";

type Backoff = NonNullable<RetryPolicy["backoff"]>;
type Authored = NonNullable<RunRetryPolicy["backoff"]>;

const ceiling = (max: number | string | undefined) =>
  max === undefined ? {} : { maxDelayMs: timeoutMs(max) };

function backoffOf(backoff: Authored): Backoff {
  switch (backoff.kind) {
    case "fixed":
      return { delayMs: timeoutMs(backoff.delay), kind: "fixed" };
    case "exponential":
      return {
        ...(backoff.factor === undefined ? {} : { factor: backoff.factor }),
        initialMs: timeoutMs(backoff.initial),
        kind: "exponential",
        ...ceiling(backoff.max),
      };
    case "linear":
      return {
        initialMs: timeoutMs(backoff.initial),
        kind: "linear",
        stepMs: timeoutMs(backoff.step),
        ...ceiling(backoff.max),
      };
    default:
      return {
        initialMs: timeoutMs(backoff.initial),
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
      : { maxElapsedMs: timeoutMs(policy.maxElapsed) }),
  };
}
