import {
  DispatchError,
  type DispatchRequest,
  type DispatchStatus,
  type DispatchTarget,
  type Instant,
  type JobOutcome,
  type Schedule,
  ScheduleDispatch,
  type ScheduleDispatchService,
  Scheduler,
  type SchedulerOptions,
  type SchedulerService,
  type StoreError,
} from "@foundry/scheduling";
import {
  ScheduleStore,
  type ScheduleStoreService,
} from "@foundry/scheduling/store";
import { Clock, Context, Effect, Layer, Ref, type Scope } from "effect";
import { TestClock } from "effect/testing";

export interface FakeDispatch {
  readonly cancelled: Ref.Ref<readonly string[]>;
  readonly failNext: Ref.Ref<number>;
  readonly layer: Layer.Layer<ScheduleDispatch>;
  readonly service: ScheduleDispatchService;
  readonly settle: (
    jobId: string,
    outcome: JobOutcome,
    settledAt?: Instant
  ) => Effect.Effect<void>;
  readonly submitted: Ref.Ref<readonly DispatchRequest[]>;
}

export const fakeDispatch: Effect.Effect<FakeDispatch> = Effect.gen(
  function* () {
    const submitted = yield* Ref.make<readonly DispatchRequest[]>([]);
    const cancelled = yield* Ref.make<readonly string[]>([]);
    const statuses = yield* Ref.make(new Map<string, DispatchStatus>());
    const failNext = yield* Ref.make(0);
    const settle = (jobId: string, outcome: JobOutcome, settledAt?: Instant) =>
      Effect.flatMap(Clock.currentTimeMillis, (now) =>
        Ref.update(statuses, (all) =>
          new Map(all).set(jobId, {
            kind: "settled",
            outcome,
            settledAt: settledAt ?? now,
          })
        )
      );
    const service = ScheduleDispatch.of({
      cancel: (jobId) =>
        Effect.andThen(
          Ref.update(cancelled, (all) => [...all, jobId]),
          settle(jobId, "cancelled")
        ),
      status: (jobId) =>
        Effect.zipWith(
          Ref.get(statuses),
          Clock.currentTimeMillis,
          (all, now): DispatchStatus =>
            all.get(jobId) ?? {
              kind: "settled",
              outcome: "cancelled",
              settledAt: now,
            }
        ),
      submit: (request) =>
        Effect.gen(function* () {
          if (
            (yield* Ref.getAndUpdate(failNext, (n) => Math.max(0, n - 1))) > 0
          ) {
            return yield* new DispatchError({ cause: "dispatch down" });
          }
          const jobId = `job:${request.idempotencyKey}`;
          yield* Ref.update(submitted, (all) => [...all, request]);
          yield* Ref.update(statuses, (all) =>
            new Map(all).set(jobId, { kind: "open" })
          );
          return { jobId };
        }),
    });
    return {
      cancelled,
      failNext,
      layer: Layer.succeed(ScheduleDispatch, service),
      service,
      settle,
      submitted,
    };
  }
);

export const target: DispatchTarget = {
  handler: { name: "sync" },
  input: { full: true },
};

export const keys = (
  requests: readonly { readonly idempotencyKey: string }[]
): string[] => requests.map((request) => request.idempotencyKey);

export const startScheduler = (
  store: ScheduleStoreService,
  dispatch: Layer.Layer<ScheduleDispatch>,
  options: SchedulerOptions = {}
): Effect.Effect<SchedulerService, never, Scope.Scope> =>
  Effect.map(
    Layer.build(
      Scheduler.layer(options).pipe(
        Layer.provide(dispatch),
        Layer.provide(Layer.succeed(ScheduleStore, store))
      )
    ),
    (context) => Context.get(context, Scheduler)
  );

export const inTestContext = <A, E>(
  body: Effect.Effect<A, E, Scope.Scope>
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(body).pipe(Effect.provide(TestClock.layer()))
  );

export const soonestDue = (
  store: ScheduleStoreService,
  after?: Instant
): Effect.Effect<Instant | undefined, StoreError> =>
  store.nextDueAt === undefined
    ? Effect.die(new Error("the store keeps no due index"))
    : store.nextDueAt(after);

export const dueSchedules = (
  store: ScheduleStoreService,
  now: Instant
): Effect.Effect<readonly Schedule[], StoreError> =>
  store.listDueSchedules === undefined
    ? Effect.die(new Error("the store keeps no due index"))
    : store.listDueSchedules(now);
