import {
  Effect,
  Duration as EffectDuration,
  Schedule,
  ScheduleDecision,
  ScheduleIntervals,
} from "effect";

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
  schedule = Schedule.intersect(
    schedule,
    Schedule.recurs(Math.max(0, max - 1))
  );
  if (policy.maxElapsed !== undefined) {
    const maxElapsedMs = parseDuration(policy.maxElapsed);
    if (maxElapsedMs <= 0) {
      return Schedule.stop;
    }
    schedule = withinMaxElapsed(schedule, maxElapsedMs, startedAtMs);
  }
  if (policy.shouldRetry) {
    const predicate = policy.shouldRetry;
    let attempt = 1;
    schedule = Schedule.whileInput(schedule, (input: unknown) => {
      const currentAttempt = attempt;
      attempt += 1;
      return predicate(input, currentAttempt);
    });
  }
  return schedule;
}

function capDelay<Out, In, R>(
  schedule: Schedule.Schedule<Out, In, R>,
  max?: Duration
): Schedule.Schedule<Out, In, R> {
  if (max === undefined) {
    return schedule;
  }
  const ceiling = EffectDuration.millis(parseDuration(max));
  return Schedule.modifyDelay(schedule, (_out, duration) =>
    EffectDuration.min(duration, ceiling)
  );
}

function withinMaxElapsed<Out, In, R>(
  schedule: Schedule.Schedule<Out, In, R>,
  maxElapsedMs: number,
  initialStartedAt?: number
): Schedule.Schedule<Out, In, R> {
  return Schedule.makeWithState<
    { readonly base: unknown; readonly startedAt: number | undefined },
    In,
    Out,
    R
  >(
    { base: schedule.initial, startedAt: initialStartedAt },
    (now, input, state) => {
      const startedAt = state.startedAt ?? now;
      const deadline = startedAt + maxElapsedMs;
      return Effect.map(
        schedule.step(now, input, state.base),
        ([nextBase, out, decision]) => {
          if (ScheduleDecision.isDone(decision)) {
            return [{ base: nextBase, startedAt }, out, decision] as const;
          }
          const nextAt = ScheduleIntervals.start(decision.intervals);
          const boundedDecision =
            nextAt > deadline ? ScheduleDecision.done : decision;
          return [{ base: nextBase, startedAt }, out, boundedDecision] as const;
        }
      );
    }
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
        Schedule.linear(parseDuration(backoff.step)).pipe(
          Schedule.addDelay((_) => parseDuration(backoff.initial))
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
