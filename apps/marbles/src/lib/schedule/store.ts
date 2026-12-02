import {
  CursorConflictError,
  ScheduleConflictError,
  StoreError,
} from "@foundry/scheduling";
import type { ScheduleStoreService } from "@foundry/scheduling/store";
import { makeMemoryScheduleStore } from "@foundry/scheduling/store/memory";
import { Cause, Effect, Exit } from "effect";

import type { ChangeChannel } from "~/lib/events/records";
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
      readonly channel: ChangeChannel;
      readonly kind: "integrated";
    };

export async function deliverMonitorEvents(
  sinks: Iterable<MonitorEventSink>,
  events: readonly MonitorEvent[]
): Promise<void> {
  if (events.length === 0) {
    return;
  }
  const errors: unknown[] = [];
  for (const sink of [...sinks]) {
    try {
      await sink(events);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      "Failed to deliver monitor events to sinks"
    );
  }
}

export interface MonitorEventTicket {
  cancel(): void;
  deliver(events: readonly MonitorEvent[]): Promise<void>;
}

export class MonitorEventDispatcher {
  readonly #sinks = new Set<MonitorEventSink>();
  #tail: Promise<void> = Promise.resolve();

  constructor(onEvents?: MonitorEventSink) {
    if (onEvents !== undefined) {
      this.#sinks.add(onEvents);
    }
  }

  observe(sink: MonitorEventSink): () => void {
    this.#sinks.add(sink);
    return () => {
      this.#sinks.delete(sink);
    };
  }

  reserve(): MonitorEventTicket {
    const previous = this.#tail;
    const ready = Promise.withResolvers<readonly MonitorEvent[] | undefined>();
    const settled = previous.then(async () => {
      const events = await ready.promise;
      if (events === undefined || events.length === 0) {
        return;
      }
      await deliverMonitorEvents(this.#sinks, events);
    });
    this.#tail = settled.then(
      () => undefined,
      () => undefined
    );
    let finished = false;
    return {
      cancel: () => {
        if (!finished) {
          finished = true;
          ready.resolve(undefined);
        }
      },
      deliver: (events) => {
        if (!finished) {
          finished = true;
          ready.resolve(events);
        }
        return settled;
      },
    };
  }
}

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
  readonly #events: MonitorEventDispatcher;
  readonly #schedules = gatedScheduleStore(
    Effect.runSync(makeMemoryScheduleStore),
    (call) => this.#gate.run(call)
  );
  #writes: Promise<unknown> = Promise.resolve();

  readonly monitorEvents: MonitorEvents;

  constructor(options: MemoryTriggerStoreOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#events = new MonitorEventDispatcher(options.onEvents);
    this.monitorEvents = {
      kind: "external",
      observe: (sink) => this.#events.observe(sink),
    };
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
    return this.#gate.run(async () => {
      const committed = await this.#enqueue(() => {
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
        return {
          applied: outcome.applied,
          events: outcome.events,
          state: structuredClone(outcome.state),
          ticket:
            outcome.events.length > 0 ? this.#events.reserve() : undefined,
        };
      });
      if (committed.ticket !== undefined) {
        await committed.ticket.deliver(committed.events);
      }
      return {
        applied: committed.applied,
        state: committed.state,
      };
    });
  }

  schedules(): Promise<ScheduleStoreService> {
    return this.#gate.run(() => Promise.resolve(this.#schedules));
  }

  #enqueue<T>(work: () => T | Promise<T>): Promise<T> {
    const running = this.#writes.then(work);
    this.#writes = running.then(
      () => undefined,
      () => undefined
    );
    return running;
  }

  #serialized<T>(work: () => Promise<T>): Promise<T> {
    return this.#gate.run(() => this.#enqueue(work));
  }
}
