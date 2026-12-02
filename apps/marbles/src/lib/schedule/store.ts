import {
  CursorConflictError,
  ScheduleConflictError,
  StoreError,
} from "@foundry/scheduling";
import type { ScheduleStoreService } from "@foundry/scheduling/store";
import { makeMemoryScheduleStore } from "@foundry/scheduling/store/memory";
import { Cause, Effect, Exit } from "effect";

import { RecordsGate } from "~/lib/events/records-gate";
import type {
  MonitorEvent,
  MonitorFailure,
  MonitorState,
  MonitorTransition,
  MonitorTransitionResult,
} from "~/lib/schedule/monitor-state";
import {
  applyMonitorTransition,
  storedMonitorState,
} from "~/lib/schedule/monitor-state";

export type {
  MonitorEvent,
  MonitorFailure,
  MonitorFailureStage,
  MonitorState,
  MonitorTransition,
  MonitorTransitionResult,
} from "~/lib/schedule/monitor-state";

export type MonitorEventSink = (
  events: readonly MonitorEvent[]
) => Promise<void> | void;

export type MonitorEvents =
  | {
      readonly kind: "external";
      observe(sink: MonitorEventSink): () => void;
    }
  | {
      readonly channel: object;
      readonly kind: "integrated";
    };

export interface TriggerStore {
  clearPendingLaunch(key: string): Promise<void>;
  close(): Promise<void>;
  forgetMonitor(key: string): Promise<void>;
  readonly monitorEvents: MonitorEvents;
  monitorFailures(): Promise<ReadonlyMap<string, MonitorFailure>>;
  monitorState(key: string): Promise<MonitorState | undefined>;
  saveMonitorState(key: string, state: MonitorState): Promise<void>;
  schedules(): Promise<ScheduleStoreService>;
  transitionMonitor(
    key: string,
    transition: MonitorTransition
  ): Promise<MonitorTransitionResult>;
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
  readonly now?: () => number;
  readonly onEvents?: MonitorEventSink;
}

export class MemoryTriggerStore implements TriggerStore {
  readonly #gate = new RecordsGate("the trigger store is closed");
  readonly #monitors = new Map<string, MonitorState>();
  readonly #now: () => number;
  readonly #sinks = new Set<MonitorEventSink>();
  readonly #schedules = gatedScheduleStore(
    Effect.runSync(makeMemoryScheduleStore),
    (call) => this.#gate.run(call)
  );
  #writes: Promise<unknown> = Promise.resolve();

  readonly monitorEvents: MonitorEvents = {
    kind: "external",
    observe: (sink) => {
      this.#sinks.add(sink);
      return () => {
        this.#sinks.delete(sink);
      };
    },
  };

  constructor(options: MemoryTriggerStoreOptions = {}) {
    this.#now = options.now ?? Date.now;
    if (options.onEvents !== undefined) {
      this.#sinks.add(options.onEvents);
    }
  }

  clearPendingLaunch(key: string): Promise<void> {
    return this.#serialized(async () => {
      const state = this.#monitors.get(key);
      if (state !== undefined) {
        this.#monitors.set(key, {
          ...(state.failure === undefined ? {} : { failure: state.failure }),
          observed: state.observed,
          ...(state.pollFailure === undefined
            ? {}
            : { pollFailure: state.pollFailure }),
        });
      }
    });
  }

  close(): Promise<void> {
    return this.#gate.close();
  }

  forgetMonitor(key: string): Promise<void> {
    return this.#serialized(async () => {
      this.#monitors.delete(key);
    });
  }

  monitorFailures(): Promise<ReadonlyMap<string, MonitorFailure>> {
    return this.#serialized(() => {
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
    return this.#serialized(() =>
      Promise.resolve(structuredClone(this.#monitors.get(key)))
    );
  }

  saveMonitorState(key: string, state: MonitorState): Promise<void> {
    return this.#serialized(async () => {
      this.#monitors.set(key, storedMonitorState(key, state));
    });
  }

  transitionMonitor(
    key: string,
    transition: MonitorTransition
  ): Promise<MonitorTransitionResult> {
    return this.#serialized(async () => {
      const previous = this.#monitors.get(key);
      const outcome = applyMonitorTransition(
        key,
        previous,
        transition,
        new Date(this.#now()).toISOString()
      );
      if (outcome.changed && outcome.state !== undefined) {
        this.#monitors.set(key, outcome.state);
      }
      if (outcome.events.length > 0) {
        await this.#emit(outcome.events);
      }
      return {
        applied: outcome.applied,
        state: structuredClone(outcome.state),
      };
    });
  }

  schedules(): Promise<ScheduleStoreService> {
    return this.#gate.run(() => Promise.resolve(this.#schedules));
  }

  async #emit(events: readonly MonitorEvent[]): Promise<void> {
    for (const sink of [...this.#sinks]) {
      await sink(events);
    }
  }

  #serialized<T>(work: () => Promise<T>): Promise<T> {
    return this.#gate.run(() => {
      const running = this.#writes.then(work);
      this.#writes = running.then(
        () => undefined,
        () => undefined
      );
      return running;
    });
  }
}
