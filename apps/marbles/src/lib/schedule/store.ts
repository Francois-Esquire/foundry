import {
  CursorConflictError,
  ScheduleConflictError,
  StoreError,
} from "@foundry/scheduling";
import type { ScheduleStoreService } from "@foundry/scheduling/store";
import { makeMemoryScheduleStore } from "@foundry/scheduling/store/memory";
import { Cause, Effect, Exit } from "effect";
import { z } from "zod";

import { RecordsGate } from "~/lib/events/records-gate";
import type { Launch } from "~/lib/runs/launch";
import { storableJson } from "~/lib/shared/json-data";

export interface TriggerStore {
  clearPendingLaunch(key: string): Promise<void>;
  close(): Promise<void>;
  forgetMonitor(key: string): Promise<void>;
  monitorState(key: string): Promise<MonitorState | undefined>;
  saveMonitorState(key: string, state: MonitorState): Promise<void>;
  schedules(): Promise<ScheduleStoreService>;
}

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
});

export interface MonitorState {
  readonly failure?: MonitorFailure;
  readonly observed: Readonly<Record<string, unknown>>;
  readonly pending?: Launch;
}

function describeMonitorError(error: unknown): string {
  return error instanceof Error && error.message.length > 0
    ? error.message
    : String(error);
}

export function nextMonitorFailure(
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

export function monitorTransitionEvents(
  monitorKey: string,
  previous: MonitorFailure | undefined,
  next: MonitorFailure | undefined,
  at: string = new Date().toISOString()
): readonly MonitorEvent[] {
  if (next !== undefined) {
    return [
      {
        at,
        count: next.count,
        error: next.error,
        id: crypto.randomUUID(),
        monitorKey,
        since: next.since,
        stage: next.stage,
        type: "monitor.failed",
      },
    ];
  }
  if (previous !== undefined) {
    return [
      {
        at,
        failures: previous.count,
        id: crypto.randomUUID(),
        monitorKey,
        since: previous.since,
        type: "monitor.recovered",
      },
    ];
  }
  return [];
}

export function storedMonitorState(
  key: string,
  { failure, observed, pending }: MonitorState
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
  }) as MonitorState;
}

const settled = async <A, E>(effect: Effect.Effect<A, E>): Promise<A> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) {
    return exit.value;
  }
  throw Cause.squash(exit.cause);
};

export function gatedScheduleStore(
  store: ScheduleStoreService,
  around: <T>(call: () => Promise<T>) => Promise<T>
): ScheduleStoreService {
  const through = <A>(effect: Effect.Effect<A, StoreError>) =>
    Effect.tryPromise({
      catch: (cause) =>
        cause instanceof StoreError ? cause : new StoreError({ cause }),
      try: () => around(() => settled(effect)),
    });
  const guarded = (
    effect: Effect.Effect<
      void,
      StoreError | CursorConflictError | ScheduleConflictError
    >
  ) =>
    Effect.tryPromise({
      catch: (cause) =>
        cause instanceof StoreError ||
        cause instanceof CursorConflictError ||
        cause instanceof ScheduleConflictError
          ? cause
          : new StoreError({ cause }),
      try: () => around(() => settled(effect)),
    });
  const { listDueSchedules, nextDueAt } = store;
  return {
    claim: (occurrence, replacing, exclusive) =>
      through(store.claim(occurrence, replacing, exclusive)),
    commit: (write) => guarded(store.commit(write)),
    getCursor: (id) => through(store.getCursor(id)),
    getOccurrence: (id) => through(store.getOccurrence(id)),
    getSchedule: (id) => through(store.getSchedule(id)),
    latestOccurrence: (id) => through(store.latestOccurrence(id)),
    ...(listDueSchedules === undefined
      ? {}
      : {
          listDueSchedules: (now) => through(listDueSchedules.call(store, now)),
        }),
    listOccurrences: (filter) => through(store.listOccurrences(filter)),
    listSchedules: Effect.suspend(() => through(store.listSchedules)),
    ...(nextDueAt === undefined
      ? {}
      : { nextDueAt: (after) => through(nextDueAt.call(store, after)) }),
    releaseClaim: (id, owner) => through(store.releaseClaim(id, owner)),
  };
}

export interface MemoryTriggerStoreOptions {
  readonly onEvents?: (events: readonly MonitorEvent[]) => void;
}

export class MemoryTriggerStore implements TriggerStore {
  readonly #gate = new RecordsGate("the trigger store is closed");
  readonly #monitors = new Map<string, MonitorState>();
  readonly #onEvents: ((events: readonly MonitorEvent[]) => void) | undefined;
  readonly #schedules = gatedScheduleStore(
    Effect.runSync(makeMemoryScheduleStore),
    (call) => this.#gate.run(call)
  );

  constructor(options: MemoryTriggerStoreOptions = {}) {
    this.#onEvents = options.onEvents;
  }

  clearPendingLaunch(key: string): Promise<void> {
    return this.#gate.run(async () => {
      const state = this.#monitors.get(key);
      if (state !== undefined) {
        this.#monitors.set(key, {
          ...(state.failure === undefined ? {} : { failure: state.failure }),
          observed: state.observed,
        });
      }
    });
  }

  close(): Promise<void> {
    return this.#gate.close();
  }

  forgetMonitor(key: string): Promise<void> {
    return this.#gate.run(async () => {
      this.#monitors.delete(key);
    });
  }

  monitorState(key: string): Promise<MonitorState | undefined> {
    return this.#gate.run(() =>
      Promise.resolve(structuredClone(this.#monitors.get(key)))
    );
  }

  saveMonitorState(key: string, state: MonitorState): Promise<void> {
    return this.#gate.run(async () => {
      const next = storedMonitorState(key, state);
      const previous = this.#monitors.get(key)?.failure;
      this.#monitors.set(key, next);
      const events = monitorTransitionEvents(key, previous, next.failure);
      if (events.length > 0) {
        this.#onEvents?.(events);
      }
    });
  }

  schedules(): Promise<ScheduleStoreService> {
    return this.#gate.run(() => Promise.resolve(this.#schedules));
  }
}
