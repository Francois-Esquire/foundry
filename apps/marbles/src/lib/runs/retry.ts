import type { RetryPolicy } from "@foundry/queue";
import { parseDuration } from "@foundry/workflows";
import type { RunRetryPolicy } from "~/lib/definitions";

type Backoff = NonNullable<RetryPolicy["backoff"]>;
type Authored = NonNullable<RunRetryPolicy["backoff"]>;

const ceiling = (max: number | string | undefined) =>
  max === undefined ? {} : { maxDelayMs: parseDuration(max) };

function backoffOf(backoff: Authored): Backoff {
  switch (backoff.kind) {
    case "fixed":
      return { delayMs: parseDuration(backoff.delay), kind: "fixed" };
    case "exponential":
      return {
        ...(backoff.factor === undefined ? {} : { factor: backoff.factor }),
        initialMs: parseDuration(backoff.initial),
        kind: "exponential",
        ...ceiling(backoff.max),
      };
    case "linear":
      return {
        initialMs: parseDuration(backoff.initial),
        kind: "linear",
        stepMs: parseDuration(backoff.step),
        ...ceiling(backoff.max),
      };
    default:
      return {
        initialMs: parseDuration(backoff.initial),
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
      : { maxElapsedMs: parseDuration(policy.maxElapsed) }),
  };
}
