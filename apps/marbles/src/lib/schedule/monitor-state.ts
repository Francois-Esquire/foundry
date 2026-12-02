import { canonicalizeJson } from "@foundry/lib/json";
import { z } from "zod";

import type { Launch } from "~/lib/runs/launch";
import type { TriggerStore } from "~/lib/schedule/store";
import { storableJson } from "~/lib/shared/json-data";

const launchSchema = z.object({
  input: z.unknown(),
  workflow: z.string(),
});

const MONITOR_FAILURE_STAGES = ["poll", "handler", "launch"] as const;

export type MonitorFailureStage = (typeof MONITOR_FAILURE_STAGES)[number];

export const monitorFailureSchema = z.object({
  count: z.number().int().positive(),
  error: z.string(),
  since: z.string().min(1),
  stage: z.enum(MONITOR_FAILURE_STAGES),
});

export interface MonitorFailure {
  readonly count: number;
  readonly error: string;
  readonly since: string;
  readonly stage: MonitorFailureStage;
}

const monitorPollFailureSchema = z.object({
  error: z.string(),
  since: z.string().min(1),
});

export interface MonitorPollFailure {
  readonly error: string;
  readonly since: string;
}

interface MonitorEventFields {
  readonly at: string;
  readonly id: string;
  readonly monitorKey: string;
}

export type MonitorEvent =
  | (MonitorEventFields & {
      readonly count: number;
      readonly error: string;
      readonly since: string;
      readonly stage: MonitorFailureStage;
      readonly type: "monitor.failed";
    })
  | (MonitorEventFields & {
      readonly failures: number;
      readonly since: string;
      readonly type: "monitor.recovered";
    });

export const monitorStateSchema = z.object({
  failure: monitorFailureSchema.optional(),
  observed: z.record(z.string(), z.unknown()),
  pending: launchSchema.optional(),
  pollFailure: monitorPollFailureSchema.optional(),
});

export interface MonitorState {
  readonly failure?: MonitorFailure;
  readonly observed: Readonly<Record<string, unknown>>;
  readonly pending?: Launch;
  readonly pollFailure?: MonitorPollFailure;
}

export type MonitorTransition =
  | {
      readonly at?: string;
      readonly clearPending?: boolean;
      readonly error: unknown;
      readonly expectedObserved?: MonitorState["observed"];
      readonly kind: "fail";
      readonly observed?: MonitorState["observed"];
      readonly pending?: Launch;
      readonly stage: MonitorFailureStage;
    }
  | {
      readonly at?: string;
      readonly expectedObserved?: MonitorState["observed"];
      readonly kind: "poll-succeeded";
      readonly observed?: MonitorState["observed"];
      readonly pending?: Launch;
    }
  | {
      readonly at?: string;
      readonly kind: "launch-succeeded";
    };

export interface MonitorTransitionOutcome {
  readonly applied: boolean;
  readonly changed: boolean;
  readonly events: readonly MonitorEvent[];
  readonly state: MonitorState | undefined;
}

export interface MonitorTransitionResult {
  readonly applied: boolean;
  readonly state: MonitorState | undefined;
}

function describeMonitorError(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : String(error);
}

export function isCancellationError(
  error: unknown,
  signal?: AbortSignal
): boolean {
  if (signal?.aborted) {
    return true;
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return true;
  }
  if (error instanceof Error) {
    return (
      error.name === "AbortError" ||
      error.name === "EngineRetiringError" ||
      error.message === "engine is stopping"
    );
  }
  return false;
}

function nextMonitorFailure(
  previous: MonitorFailure | undefined,
  stage: MonitorFailureStage,
  error: unknown,
  at: string = new Date().toISOString()
): MonitorFailure {
  return {
    count: (previous?.count ?? 0) + 1,
    error: describeMonitorError(error),
    since: previous?.since ?? at,
    stage,
  };
}

function failedEvent(
  monitorKey: string,
  failure: MonitorFailure,
  at: string
): MonitorEvent {
  return {
    at,
    count: failure.count,
    error: failure.error,
    id: crypto.randomUUID(),
    monitorKey,
    since: failure.since,
    stage: failure.stage,
    type: "monitor.failed",
  };
}

function recoveredEvent(
  monitorKey: string,
  previous: MonitorFailure,
  at: string
): MonitorEvent {
  return {
    at,
    failures: previous.count,
    id: crypto.randomUUID(),
    monitorKey,
    since: previous.since,
    type: "monitor.recovered",
  };
}

export function monitorTransitionEvents(
  monitorKey: string,
  previous: MonitorFailure | undefined,
  next: MonitorFailure | undefined,
  at: string = new Date().toISOString()
): readonly MonitorEvent[] {
  if (next !== undefined) {
    return [failedEvent(monitorKey, next, at)];
  }
  if (previous !== undefined) {
    return [recoveredEvent(monitorKey, previous, at)];
  }
  return [];
}

export function storedMonitorState(
  key: string,
  { failure, observed, pending, pollFailure }: MonitorState
): MonitorState {
  const at = `monitor ${JSON.stringify(key)}`;
  return monitorStateSchema.parse({
    ...(failure === undefined ? {} : { failure }),
    observed: storableJson(`${at} observed`, observed),
    ...(pending === undefined
      ? {}
      : {
          pending: {
            input: storableJson(`${at} pending input`, pending.input),
            workflow: pending.workflow,
          },
        }),
    ...(pollFailure === undefined ? {} : { pollFailure }),
  }) as MonitorState;
}

function isStaleSnapshot(
  previous: MonitorState | undefined,
  expectedObserved: MonitorState["observed"] | undefined
): boolean {
  if (expectedObserved === undefined) {
    return false;
  }
  if (previous?.pending !== undefined) {
    return true;
  }
  return (
    canonicalizeJson(previous?.observed ?? {}) !==
    canonicalizeJson(expectedObserved)
  );
}

function unresolvedPollOf(
  previous: MonitorState | undefined,
  stage: MonitorFailureStage
): MonitorPollFailure | undefined {
  if (stage === "poll") {
    return undefined;
  }
  if (previous?.pollFailure !== undefined) {
    return previous.pollFailure;
  }
  if (previous?.failure?.stage === "poll") {
    return {
      error: previous.failure.error,
      since: previous.failure.since,
    };
  }
  return undefined;
}

function nextPendingOf(
  previous: MonitorState | undefined,
  transition: Extract<MonitorTransition, { readonly kind: "fail" }>,
  stale: boolean
): Launch | undefined {
  if (transition.clearPending) {
    return undefined;
  }
  if (!stale && transition.pending !== undefined) {
    return transition.pending;
  }
  return previous?.pending;
}

function applyFailTransition(
  key: string,
  previous: MonitorState | undefined,
  transition: Extract<MonitorTransition, { readonly kind: "fail" }>
): MonitorTransitionOutcome {
  const at = transition.at ?? new Date().toISOString();
  const stale = isStaleSnapshot(previous, transition.expectedObserved);
  const failure = nextMonitorFailure(
    previous?.failure,
    transition.stage,
    transition.error,
    at
  );
  const pollFailure = unresolvedPollOf(previous, transition.stage);
  const observed =
    !stale && transition.observed !== undefined
      ? transition.observed
      : (previous?.observed ?? {});
  const pending = nextPendingOf(previous, transition, stale);
  const state = storedMonitorState(key, {
    failure,
    observed,
    ...(pending === undefined ? {} : { pending }),
    ...(pollFailure === undefined ? {} : { pollFailure }),
  });
  return {
    applied: !stale,
    changed: true,
    events: [failedEvent(key, failure, at)],
    state,
  };
}

function applyPollSucceededTransition(
  key: string,
  previous: MonitorState | undefined,
  transition: Extract<MonitorTransition, { readonly kind: "poll-succeeded" }>
): MonitorTransitionOutcome {
  const at = transition.at ?? new Date().toISOString();
  if (isStaleSnapshot(previous, transition.expectedObserved)) {
    return {
      applied: false,
      changed: false,
      events: [],
      state: previous,
    };
  }
  if (
    transition.observed === undefined &&
    transition.pending === undefined &&
    previous?.failure === undefined &&
    previous?.pollFailure === undefined
  ) {
    return {
      applied: true,
      changed: false,
      events: [],
      state: previous,
    };
  }
  const observed = transition.observed ?? previous?.observed ?? {};
  const pending = transition.pending ?? previous?.pending;
  const state = storedMonitorState(key, {
    observed,
    ...(pending === undefined ? {} : { pending }),
  });
  const events =
    previous?.failure === undefined
      ? []
      : [recoveredEvent(key, previous.failure, at)];
  return {
    applied: true,
    changed: true,
    events,
    state,
  };
}

function applyLaunchSucceededTransition(
  key: string,
  previous: MonitorState | undefined,
  transition: Extract<MonitorTransition, { readonly kind: "launch-succeeded" }>
): MonitorTransitionOutcome {
  if (previous === undefined) {
    return {
      applied: true,
      changed: false,
      events: [],
      state: undefined,
    };
  }
  const at = transition.at ?? new Date().toISOString();
  const previousFailure = previous.failure;
  let nextFailure: MonitorFailure | undefined;
  if (previous.pollFailure !== undefined && previousFailure !== undefined) {
    nextFailure = {
      count: previousFailure.count,
      error: previous.pollFailure.error,
      since: previousFailure.since,
      stage: "poll",
    };
  } else if (
    previousFailure !== undefined &&
    previousFailure.stage !== "launch"
  ) {
    nextFailure = previousFailure;
  }
  const state = storedMonitorState(key, {
    ...(nextFailure === undefined ? {} : { failure: nextFailure }),
    observed: previous.observed,
  });
  const events =
    previousFailure !== undefined && nextFailure === undefined
      ? [recoveredEvent(key, previousFailure, at)]
      : [];
  return {
    applied: true,
    changed: true,
    events,
    state,
  };
}

export function applyMonitorTransition(
  key: string,
  previous: MonitorState | undefined,
  transition: MonitorTransition
): MonitorTransitionOutcome {
  switch (transition.kind) {
    case "fail":
      return applyFailTransition(key, previous, transition);
    case "poll-succeeded":
      return applyPollSucceededTransition(key, previous, transition);
    case "launch-succeeded":
      return applyLaunchSucceededTransition(key, previous, transition);
    default:
      throw new Error(
        `unknown monitor transition ${String(transition satisfies never)}`
      );
  }
}

export interface FailMonitorOptions {
  readonly at?: string;
  readonly clearPending?: boolean;
  readonly expectedObserved?: MonitorState["observed"];
  readonly observed?: MonitorState["observed"];
  readonly onStorageError?: (error: unknown) => void;
  readonly pending?: Launch;
  readonly signal?: AbortSignal;
}

export async function failMonitor(
  triggers: TriggerStore,
  key: string,
  stage: MonitorFailureStage,
  error: unknown,
  options: FailMonitorOptions = {}
): Promise<MonitorTransitionResult | undefined> {
  if (isCancellationError(error, options.signal)) {
    return undefined;
  }
  const transition: MonitorTransition = {
    ...(options.at === undefined ? {} : { at: options.at }),
    ...(options.clearPending === undefined
      ? {}
      : { clearPending: options.clearPending }),
    error,
    ...(options.expectedObserved === undefined
      ? {}
      : { expectedObserved: options.expectedObserved }),
    kind: "fail",
    ...(options.observed === undefined ? {} : { observed: options.observed }),
    ...(options.pending === undefined ? {} : { pending: options.pending }),
    stage,
  };
  if (options.onStorageError === undefined) {
    return await triggers.transitionMonitor(key, transition);
  }
  try {
    return await triggers.transitionMonitor(key, transition);
  } catch (saving) {
    options.onStorageError(saving);
    return undefined;
  }
}

export function completeMonitorPoll(
  triggers: TriggerStore,
  key: string,
  options: {
    readonly at?: string;
    readonly expectedObserved?: MonitorState["observed"];
    readonly observed?: MonitorState["observed"];
    readonly pending?: Launch;
  } = {}
): Promise<MonitorTransitionResult> {
  return triggers.transitionMonitor(key, {
    ...(options.at === undefined ? {} : { at: options.at }),
    ...(options.expectedObserved === undefined
      ? {}
      : { expectedObserved: options.expectedObserved }),
    kind: "poll-succeeded",
    ...(options.observed === undefined ? {} : { observed: options.observed }),
    ...(options.pending === undefined ? {} : { pending: options.pending }),
  });
}

export function completeMonitorLaunch(
  triggers: TriggerStore,
  key: string,
  at?: string
): Promise<MonitorTransitionResult> {
  return triggers.transitionMonitor(key, {
    ...(at === undefined ? {} : { at }),
    kind: "launch-succeeded",
  });
}
