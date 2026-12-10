import { Cause, Effect, Duration as EffectDuration, Schedule } from "effect";

import type { BackoffStrategy, Duration, RetryPolicy } from "./types";

const DURATION_PATTERN = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/;

export function parseDuration(d: Duration): number {
  if (typeof d === "number") {
    if (!Number.isFinite(d) || d < 0) {
      throw new Error(`Unparseable duration: ${String(d)}`);
    }
    return d;
  }
  const match = DURATION_PATTERN.exec(d.trim());
  if (!match) {
    throw new Error(`Unparseable duration: ${d}`);
  }
  const n = Number(match[1]);
  switch (match[2]) {
    case "ms":
      return n;
    case "s":
      return n * 1000;
    case "m":
      return n * 60_000;
    case "h":
      return n * 3_600_000;
    default:
      throw new Error(`Unparseable duration: ${d}`);
  }
}

export function toSchedule(
  policy: RetryPolicy,
  startedAtMs?: number
): Schedule.Schedule<unknown> {
  const max = policy.maxAttempts ?? 1;
  let schedule: Schedule.Schedule<unknown> = backoffSchedule(policy.backoff);
  schedule = Schedule.max([schedule, Schedule.recurs(Math.max(0, max - 1))]);
  if (policy.maxElapsed !== undefined) {
    const maxElapsedMs = parseDuration(policy.maxElapsed);
    if (maxElapsedMs <= 0) {
      return Schedule.recurs(0);
    }
    schedule = withinMaxElapsed(schedule, maxElapsedMs, startedAtMs);
  }
  if (policy.shouldRetry) {
    const predicate = policy.shouldRetry;
    schedule = Schedule.while(schedule, ({ input, attempt }) =>
      predicate(input, attempt)
    );
  }
  return schedule;
}

function capDelay<Out, In, R>(
  schedule: Schedule.Schedule<Out, In, never, R>,
  max?: Duration
): Schedule.Schedule<Out, In, never, R> {
  if (max === undefined) {
    return schedule;
  }
  const ceiling = EffectDuration.millis(parseDuration(max));
  return Schedule.modifyDelay(schedule, ({ duration }) =>
    Effect.succeed(EffectDuration.min(duration, ceiling))
  );
}

function withinMaxElapsed<Out, In, R>(
  schedule: Schedule.Schedule<Out, In, never, R>,
  maxElapsedMs: number,
  initialStartedAt?: number
): Schedule.Schedule<Out, In, never, R> {
  return Schedule.fromStep(
    Effect.map(Schedule.toStep(schedule), (step) => {
      let startedAt = initialStartedAt;
      return (now: number, input: In) =>
        Effect.flatMap(step(now, input), ([out, delay]) => {
          startedAt ??= now;
          return now + EffectDuration.toMillis(delay) > startedAt + maxElapsedMs
            ? Cause.done(out)
            : Effect.succeed([out, delay] as [Out, EffectDuration.Duration]);
        });
    })
  );
}

function backoffSchedule(
  backoff?: BackoffStrategy
): Schedule.Schedule<unknown> {
  if (!backoff) {
    return Schedule.spaced(0);
  }
  switch (backoff.kind) {
    case "fixed":
      return Schedule.spaced(parseDuration(backoff.delay));
    case "exponential":
      return capDelay(
        Schedule.exponential(
          parseDuration(backoff.initial),
          backoff.factor ?? 2
        ),
        backoff.max
      );
    case "linear":
      return capDelay(
        Schedule.forever.pipe(
          Schedule.modifyDelay(({ attempt }) =>
            Effect.succeed(
              EffectDuration.millis(
                parseDuration(backoff.initial) +
                  parseDuration(backoff.step) * attempt
              )
            )
          )
        ),
        backoff.max
      );
    case "jittered":
      return capDelay(
        Schedule.jittered(Schedule.exponential(parseDuration(backoff.initial))),
        backoff.max
      );
    default:
      break;
  }
  return undefined as never;
}
