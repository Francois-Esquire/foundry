import { closeInstance, openInstance } from "@foundry/lib/instance-identity";
import {
  neverGone,
  type ProcessIdentity,
  portableProcess,
} from "@foundry/lib/process-identity";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Latch,
  Layer,
  PubSub,
  type Scope,
  Semaphore,
  Stream,
} from "effect";
import { ScheduleDispatch } from "./dispatch";
import {
  type Instant,
  type Occurrence,
  type RegisterScheduleInput,
  type Schedule,
  type ScheduleCursor,
  type ScheduleError,
  type ScheduleEvent,
  type ScheduleId,
  ScheduleNotFoundError,
} from "./domain";
import {
  type Commit,
  defaultNextEventId,
  type Evaluation,
  makeEvaluator,
} from "./evaluator";
import {
  pauseSchedule,
  registerSchedule,
  resumeSchedule,
  unregisterSchedule,
} from "./stateless";
import { ScheduleStore } from "./store/index";

export interface SchedulerOptions {
  readonly claimTtlMs?: number;
  readonly identity?: ProcessIdentity;
  readonly instanceId?: string;
  readonly isOwnerGone?: (owner: ProcessIdentity) => boolean;
  readonly maxOccurrencesPerSchedule?: number;
  readonly maxRetryDelayMs?: number;
  readonly nextEventId?: () => string;
  readonly retryDelayMs?: number;
  readonly settlePollMs?: number;
  readonly syncIntervalMs?: number;
}

export interface TickResult {
  readonly decided: readonly Occurrence[];
  readonly soonest: Instant | undefined;
}

export interface SchedulerService {
  readonly cursor: (
    id: ScheduleId
  ) => Effect.Effect<ScheduleCursor | undefined, ScheduleError>;
  readonly get: (
    id: ScheduleId
  ) => Effect.Effect<Schedule | undefined, ScheduleError>;
  readonly latestOccurrence: (
    id: ScheduleId
  ) => Effect.Effect<Occurrence | undefined, ScheduleError>;
  readonly list: Effect.Effect<readonly Schedule[], ScheduleError>;
  readonly pause: (id: ScheduleId) => Effect.Effect<Schedule, ScheduleError>;
  readonly register: (
    input: RegisterScheduleInput
  ) => Effect.Effect<Schedule, ScheduleError>;
  readonly resume: (id: ScheduleId) => Effect.Effect<Schedule, ScheduleError>;
  readonly subscribe: Effect.Effect<
    Stream.Stream<ScheduleEvent>,
    never,
    Scope.Scope
  >;
  readonly tick: Effect.Effect<readonly Occurrence[], ScheduleError>;
  readonly tickWithNext: Effect.Effect<TickResult, ScheduleError>;
  readonly triggerNow: (
    id: ScheduleId
  ) => Effect.Effect<Occurrence, ScheduleError>;
  readonly unregister: (id: ScheduleId) => Effect.Effect<void, ScheduleError>;
}

const DEFAULT_RETRY_DELAY_MS = 1000;
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;
const DEFAULT_SETTLE_POLL_MS = 5000;
const DEFAULT_MAX_OCCURRENCES = 100;

const earliest = (one: Instant | undefined, other: Instant | null) =>
  other === null ? one : Math.min(one ?? other, other);

const makeScheduler = (options: SchedulerOptions) =>
  Effect.gen(function* () {
    const store = yield* ScheduleStore;
    const dispatch = yield* ScheduleDispatch;
    const hub = yield* Effect.acquireRelease(
      PubSub.unbounded<ScheduleEvent>(),
      PubSub.shutdown
    );
    const lock = yield* Semaphore.make(1);
    const wake = yield* Latch.make(false);
    const self = yield* Effect.acquireRelease(
      Effect.sync(() =>
        openInstance(options.identity ?? portableProcess(), options.instanceId)
      ),
      (instance) => Effect.sync(() => closeInstance(instance))
    );
    const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    const maxRetryDelayMs =
      options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    const settlePollMs = options.settlePollMs ?? DEFAULT_SETTLE_POLL_MS;
    const syncIntervalMs =
      options.syncIntervalMs !== undefined &&
      Number.isFinite(options.syncIntervalMs) &&
      options.syncIntervalMs > 0
        ? options.syncIntervalMs
        : undefined;
    const failures = new Map<
      ScheduleId,
      { readonly count: number; readonly retryAt: Instant }
    >();

    const nextEventId = options.nextEventId ?? defaultNextEventId;

    const commit: Commit = (now, facts, write) =>
      Effect.gen(function* () {
        const events = facts.map(
          (fact): ScheduleEvent => ({
            ...fact,
            at: now,
            id: nextEventId(),
          })
        );
        yield* store.commit({ ...write, events });
        yield* PubSub.publishAll(hub, events);
      }).pipe(Effect.uninterruptible);

    const { evaluate, triggerNow: fireNow } = makeEvaluator({
      ...(options.claimTtlMs === undefined
        ? {}
        : { claimTtlMs: options.claimTtlMs }),
      commit,
      dispatch,
      isOwnerGone: options.isOwnerGone ?? neverGone,
      maxOccurrencesPerSchedule:
        options.maxOccurrencesPerSchedule ?? DEFAULT_MAX_OCCURRENCES,
      self,
      store,
    });

    const requireSchedule = (id: ScheduleId) =>
      Effect.flatMap(store.getSchedule(id), (schedule) =>
        schedule === undefined
          ? Effect.fail(new ScheduleNotFoundError({ id }))
          : Effect.succeed(schedule)
      );

    const backingOff = (id: ScheduleId, now: Instant) => {
      const retryAt = failures.get(id)?.retryAt;
      return retryAt !== undefined && retryAt > now ? retryAt : undefined;
    };

    type Recover = (
      error: ScheduleError,
      now: Instant,
      id: ScheduleId
    ) => Effect.Effect<Evaluation, ScheduleError>;

    const evaluateOne = (
      schedule: Schedule,
      now: Instant,
      recover: Recover,
      waitOutBackoff: boolean
    ): Effect.Effect<Evaluation, ScheduleError> => {
      const retryAt = waitOutBackoff ? backingOff(schedule.id, now) : undefined;
      if (retryAt !== undefined) {
        return Effect.succeed({ decided: [], nextDueAt: retryAt, open: false });
      }
      return evaluate(schedule, now).pipe(
        Effect.tap(() => Effect.sync(() => failures.delete(schedule.id))),
        Effect.catch((error) => recover(error, now, schedule.id))
      );
    };

    const evaluateAll = (recover: Recover, waitOutBackoff: boolean) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const decided: Occurrence[] = [];
        let soonest =
          syncIntervalMs === undefined ? undefined : now + syncIntervalMs;
        for (const schedule of yield* store.listSchedules) {
          const result = yield* evaluateOne(
            schedule,
            now,
            recover,
            waitOutBackoff
          );
          decided.push(...result.decided);
          soonest = earliest(soonest, result.nextDueAt);
          if (result.open) {
            soonest = earliest(soonest, now + settlePollMs);
          }
        }
        return { decided, soonest };
      });

    const retryAtAfterFailure = (id: ScheduleId, now: Instant) => {
      const count = (failures.get(id)?.count ?? 0) + 1;
      const retryAt =
        now + Math.min(retryDelayMs * 2 ** (count - 1), maxRetryDelayMs);
      failures.set(id, { count, retryAt });
      return retryAt;
    };

    const locked = lock.withPermits(1);

    const nap = (soonest: Instant | undefined) =>
      Effect.gen(function* () {
        if (soonest === undefined) {
          return yield* wake.await;
        }
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.race(
          wake.await,
          Effect.sleep(Duration.millis(Math.max(0, soonest - now)))
        );
      });

    const tolerate = (error: ScheduleError, now: Instant, id: ScheduleId) =>
      Effect.as(Effect.logWarning("schedule evaluation failed", error), {
        decided: [],
        nextDueAt: retryAtAfterFailure(id, now),
        open: false,
      });

    yield* Effect.gen(function* () {
      yield* wake.close;
      const { soonest } = yield* locked(evaluateAll(tolerate, true)).pipe(
        Effect.catch((error) =>
          Effect.andThen(
            Effect.logWarning("schedule evaluation failed", error),
            Effect.map(Clock.currentTimeMillis, (now) => ({
              soonest: now + retryDelayMs,
            }))
          )
        )
      );
      yield* nap(soonest);
    }).pipe(Effect.forever, Effect.forkScoped);

    const changed = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.tap(locked(effect), wake.open);

    const register = (input: RegisterScheduleInput) =>
      Effect.tap(registerSchedule(store, input, { commit }), () =>
        Effect.sync(() => {
          failures.delete(input.id);
        })
      );

    const triggerNow = (id: ScheduleId) =>
      Effect.gen(function* () {
        const schedule = yield* requireSchedule(id);
        const now = yield* Clock.currentTimeMillis;
        const occurrence = yield* fireNow(schedule, now);
        return (
          occurrence ?? (yield* Effect.die(new Error("nothing was decided")))
        );
      });

    const unregister = (id: ScheduleId) =>
      Effect.tap(unregisterSchedule(store, id, { commit }), () =>
        Effect.sync(() => {
          failures.delete(id);
        })
      );

    const tickWithNext = changed(
      evaluateAll((error) => Effect.fail(error), false)
    );

    return Scheduler.of({
      cursor: store.getCursor,
      get: store.getSchedule,
      latestOccurrence: store.latestOccurrence,
      list: store.listSchedules,
      pause: (id) => changed(pauseSchedule(store, id, { commit })),
      register: (input) => changed(register(input)),
      resume: (id) => changed(resumeSchedule(store, id, { commit })),
      subscribe: Effect.map(PubSub.subscribe(hub), Stream.fromSubscription),
      tick: Effect.map(tickWithNext, (result) => result.decided),
      tickWithNext,
      triggerNow: (id) => changed(triggerNow(id)),
      unregister: (id) => changed(unregister(id)),
    });
  });

export class Scheduler extends Context.Service<Scheduler, SchedulerService>()(
  "@foundry/scheduling/Scheduler"
) {
  static readonly layer = (
    options: SchedulerOptions = {}
  ): Layer.Layer<Scheduler, never, ScheduleDispatch | ScheduleStore> =>
    Layer.effect(Scheduler, makeScheduler(options));
}
