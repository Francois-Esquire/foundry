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
  clearMonitorFailure(key: string, stage?: MonitorFailureStage): Promise<void>;
  clearPendingLaunch(key: string): Promise<void>;
  close(): Promise<void>;
  forgetMonitor(key: string): Promise<void>;
  monitorFailures(): Promise<ReadonlyMap<string, MonitorFailure>>;
  monitorState(key: string): Promise<MonitorState | undefined>;
  saveMonitorFailure(key: string, failure: MonitorFailure): Promise<void>;
  saveMonitorState(key: string, state: MonitorState): Promise<void>;
  schedules(): Promise<ScheduleStoreService>;
}

const launchSchema = z.object({
  input: z.unknown(),
  workflow: z.string(),
});

export const monitorFailureSchema = z.object({
  count: z.int().min(1),
  error: z.string(),
  since: z.string(),
  stage: z.enum(["poll", "handler", "launch"]),
});

export type MonitorFailureStage = z.infer<typeof monitorFailureSchema>["stage"];

export type MonitorFailure = Readonly<z.infer<typeof monitorFailureSchema>>;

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
    releaseClaim: (id, owner, expected) =>
      through(store.releaseClaim(id, owner, expected)),
  };
}

export class MemoryTriggerStore implements TriggerStore {
  readonly #gate = new RecordsGate("the trigger store is closed");
  readonly #monitors = new Map<string, MonitorState>();
  readonly #schedules: ScheduleStoreService;
  constructor(
    schedules: ScheduleStoreService = Effect.runSync(makeMemoryScheduleStore)
  ) {
    this.#schedules = gatedScheduleStore(schedules, (call) =>
      this.#gate.run(call)
    );
  }

  clearMonitorFailure(key: string, stage?: MonitorFailureStage): Promise<void> {
    return this.#gate.run(async () => {
      const state = this.#monitors.get(key);
      if (
        state?.failure === undefined ||
        (stage !== undefined && state.failure.stage !== stage)
      ) {
        return;
      }
      this.#monitors.set(key, {
        observed: state.observed,
        ...(state.pending === undefined ? {} : { pending: state.pending }),
      });
    });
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

  monitorFailures(): Promise<ReadonlyMap<string, MonitorFailure>> {
    return this.#gate.run(() => {
      const failures = new Map<string, MonitorFailure>();
      for (const [key, state] of this.#monitors) {
        if (state.failure !== undefined) {
          failures.set(key, structuredClone(state.failure));
        }
      }
      return Promise.resolve(failures);
    });
  }

  monitorState(key: string): Promise<MonitorState | undefined> {
    return this.#gate.run(() =>
      Promise.resolve(structuredClone(this.#monitors.get(key)))
    );
  }

  saveMonitorFailure(key: string, failure: MonitorFailure): Promise<void> {
    return this.#gate.run(async () => {
      const parsed = monitorFailureSchema.parse(failure);
      const existing = this.#monitors.get(key);
      this.#monitors.set(key, {
        failure: parsed,
        observed: existing?.observed ?? {},
        ...(existing?.pending === undefined
          ? {}
          : { pending: existing.pending }),
      });
    });
  }

  saveMonitorState(key: string, state: MonitorState): Promise<void> {
    return this.#gate.run(async () => {
      this.#monitors.set(key, storedMonitorState(key, state));
    });
  }

  schedules(): Promise<ScheduleStoreService> {
    return this.#gate.run(() => Promise.resolve(this.#schedules));
  }
}
