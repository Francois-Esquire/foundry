import { canonicalizeJson } from "@foundry/lib/json";
import { z } from "zod";

import type { Launch } from "~/lib/runs/launch";
import { EngineShutdownError } from "~/lib/runs/shutdown";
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
      readonly clearPending?: boolean;
      readonly error: unknown;
      readonly expectedObserved?: MonitorState["observed"];
      readonly kind: "fail";
      readonly observed?: MonitorState["observed"];
      readonly pending?: Launch;
      readonly stage: MonitorFailureStage;
    }
  | {
      readonly expectedObserved?: MonitorState["observed"];
      readonly kind: "record-observation";
      readonly observed: MonitorState["observed"];
      readonly pending?: Launch;
    }
  | {
      readonly expectedObserved?: MonitorState["observed"];
      readonly kind: "poll-succeeded";
      readonly observed?: MonitorState["observed"];
      readonly pending?: Launch;
    }
  | {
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
  return signal?.aborted === true || error instanceof EngineShutdownError;
}

function nextMonitorFailure(
  previous: MonitorFailure | undefined,
  stage: MonitorFailureStage,
  error: unknown,
  at: string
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
  transition: Extract<MonitorTransition, { readonly kind: "fail" }>,
  at: string
): MonitorTransitionOutcome {
  const stale = isStaleSnapshot(previous, transition.expectedObserved);
  const failure = nextMonitorFailure(
    previous?.failure,
    transition.stage,
    transition.error,
    at
  );
  const pollFailure: MonitorPollFailure | undefined =
    transition.stage === "poll"
      ? { error: failure.error, since: previous?.pollFailure?.since ?? at }
      : previous?.pollFailure;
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

function applyRecordObservationTransition(
  key: string,
  previous: MonitorState | undefined,
  transition: Extract<
    MonitorTransition,
    { readonly kind: "record-observation" }
  >
): MonitorTransitionOutcome {
  if (isStaleSnapshot(previous, transition.expectedObserved)) {
    return {
      applied: false,
      changed: false,
      events: [],
      state: previous,
    };
  }
  const pending = transition.pending ?? previous?.pending;
  const state = storedMonitorState(key, {
    ...(previous?.failure === undefined ? {} : { failure: previous.failure }),
    observed: transition.observed,
    ...(pending === undefined ? {} : { pending }),
    ...(previous?.pollFailure === undefined
      ? {}
      : { pollFailure: previous.pollFailure }),
  });
  return {
    applied: true,
    changed: true,
    events: [],
    state,
  };
}

function applyPollSucceededTransition(
  key: string,
  previous: MonitorState | undefined,
  transition: Extract<MonitorTransition, { readonly kind: "poll-succeeded" }>,
  at: string
): MonitorTransitionOutcome {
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

function failureAfterLaunchSuccess(
  previous: MonitorState
): MonitorFailure | undefined {
  if (previous.failure?.stage !== "launch") {
    return previous.failure;
  }
  if (previous.pollFailure === undefined) {
    return undefined;
  }
  return {
    count: previous.failure.count,
    error: previous.pollFailure.error,
    since: previous.failure.since,
    stage: "poll",
  };
}

function applyLaunchSucceededTransition(
  key: string,
  previous: MonitorState | undefined
): MonitorTransitionOutcome {
  if (previous === undefined) {
    return {
      applied: true,
      changed: false,
      events: [],
      state: undefined,
    };
  }
  if (previous.pending === undefined && previous.failure?.stage !== "launch") {
    return {
      applied: true,
      changed: false,
      events: [],
      state: previous,
    };
  }
  const nextFailure = failureAfterLaunchSuccess(previous);
  const state = storedMonitorState(key, {
    ...(nextFailure === undefined ? {} : { failure: nextFailure }),
    observed: previous.observed,
    ...(previous.pollFailure === undefined
      ? {}
      : { pollFailure: previous.pollFailure }),
  });
  return {
    applied: true,
    changed: true,
    events: [],
    state,
  };
}

export function applyMonitorTransition(
  key: string,
  previous: MonitorState | undefined,
  transition: MonitorTransition,
  at: string = new Date().toISOString()
): MonitorTransitionOutcome {
  switch (transition.kind) {
    case "fail":
      return applyFailTransition(key, previous, transition, at);
    case "record-observation":
      return applyRecordObservationTransition(key, previous, transition);
    case "poll-succeeded":
      return applyPollSucceededTransition(key, previous, transition, at);
    case "launch-succeeded":
      return applyLaunchSucceededTransition(key, previous);
    default:
      throw new Error(
        `unknown monitor transition ${String(transition satisfies never)}`
      );
  }
}

export interface FailMonitorOptions {
  readonly clearPending?: boolean;
  readonly expectedObserved?: MonitorState["observed"];
  readonly observed?: MonitorState["observed"];
  readonly onStorageError: (error: unknown) => void;
  readonly pending?: Launch;
  readonly signal?: AbortSignal;
}

export async function failMonitor(
  triggers: TriggerStore,
  key: string,
  stage: MonitorFailureStage,
  error: unknown,
  options: FailMonitorOptions
): Promise<MonitorTransitionResult | undefined> {
  if (isCancellationError(error, options.signal)) {
    return undefined;
  }
  const transition: MonitorTransition = {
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
  try {
    return await triggers.transitionMonitor(key, transition);
  } catch (saving) {
    options.onStorageError(saving);
    return undefined;
  }
}

export function recordMonitorObservation(
  triggers: TriggerStore,
  key: string,
  options: {
    readonly expectedObserved?: MonitorState["observed"];
    readonly observed: MonitorState["observed"];
    readonly pending?: Launch;
  }
): Promise<MonitorTransitionResult> {
  return triggers.transitionMonitor(key, {
    ...(options.expectedObserved === undefined
      ? {}
      : { expectedObserved: options.expectedObserved }),
    kind: "record-observation",
    observed: options.observed,
    ...(options.pending === undefined ? {} : { pending: options.pending }),
  });
}

export function completeMonitorPoll(
  triggers: TriggerStore,
  key: string,
  options: {
    readonly expectedObserved?: MonitorState["observed"];
    readonly observed?: MonitorState["observed"];
    readonly pending?: Launch;
  } = {}
): Promise<MonitorTransitionResult> {
  return triggers.transitionMonitor(key, {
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
  key: string
): Promise<MonitorTransitionResult> {
  return triggers.transitionMonitor(key, {
    kind: "launch-succeeded",
  });
}
