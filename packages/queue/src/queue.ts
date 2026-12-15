import { closeInstance, openInstance } from "@foundry/lib/instance-identity";
import { portableProcess } from "@foundry/lib/process-identity";
import {
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  Layer,
  Option,
  PubSub,
  Stream,
} from "effect";
import { Capacity, type Slot } from "./capacity";
import { makeDispatcher } from "./dispatcher";
import {
  type ConcurrencyPool,
  DEFAULT_POOL,
  type ErrorShape,
  HandlerAlreadyRegisteredError,
  HandlerNotRegisteredError,
  InvalidPoolLimitError,
  isOpenRun,
  isTerminalJob,
  type Job,
  type JobId,
  type QueueEvent,
  QueueRetiringError,
  type Run,
  RunAlreadyExistsError,
  type RunId,
  type StoreError,
  type Suspension,
  WriteConflictError,
} from "./domain";
import { makeLedger, newId, retryOnConflict } from "./ledger";
import {
  makeRecovery,
  markQueueInstanceClosed,
  markQueueInstanceOpen,
} from "./recovery";
import { checkRetryPolicy } from "./retry";
import type {
  QueueOptions,
  QueueService,
  RunHandler,
  SubmitJobInput,
} from "./service";
import { makeSettlement } from "./settlement";
import {
  cancelSuspensionOn,
  deleteJobOn,
  resolveSuspensionOn,
} from "./stateless";
import { QueueStore, type QueueStoreService } from "./store/index";
import { MemoryQueueStore } from "./store/memory";
import {
  availableAt,
  DEFAULT_POOL_LIMIT,
  delayOf,
  leaseExpiry,
  submission,
  validPoolLimit,
} from "./transitions";
import { awaitingJob, JobWaiters, watchStore } from "./watermark";

const isJobId = (id: JobId | RunId): id is JobId => id.startsWith("jb-");

const DEFAULT_SYNC_INTERVAL_MS = 500;

const awaitSlots = (slots: readonly Slot[]) =>
  Effect.forEach(slots, (slot) => Deferred.await(slot.done), {
    concurrency: "unbounded",
    discard: true,
  });

const checkPool = (pool: ConcurrencyPool) =>
  validPoolLimit(pool.limit)
    ? Effect.succeed(pool)
    : Effect.fail(
        new InvalidPoolLimitError({ limit: pool.limit, pool: pool.name })
      );

const reconcileInitialPools = (
  storedPools: readonly ConcurrencyPool[],
  startupPools: readonly ConcurrencyPool[],
  persisted: Map<string, ConcurrencyPool>,
  preExisting: Set<string>,
  capacityPools: Map<string, ConcurrencyPool>,
  isFirstAttempt: boolean
): readonly ConcurrencyPool[] => {
  persisted.clear();
  for (const pool of storedPools) {
    persisted.set(pool.name, pool);
    if (isFirstAttempt) {
      preExisting.add(pool.name);
    }
    if (isFirstAttempt || !preExisting.has(pool.name)) {
      capacityPools.set(pool.name, pool);
    }
  }
  const unpersisted: ConcurrencyPool[] = [];
  for (const pool of startupPools) {
    if (isFirstAttempt || preExisting.has(pool.name)) {
      capacityPools.set(pool.name, pool);
    }
    if (!persisted.has(pool.name)) {
      unpersisted.push(pool);
    }
  }
  return unpersisted;
};

const loadInitialPools = (
  store: QueueStoreService,
  commit: ReturnType<typeof makeLedger>["commit"],
  capacity: Capacity,
  pools: readonly ConcurrencyPool[] | undefined
) =>
  Effect.gen(function* () {
    const startupPools = yield* Effect.forEach(pools ?? [], checkPool);
    const persisted = new Map<string, ConcurrencyPool>();
    const preExisting = new Set<string>();
    let isFirstAttempt = true;

    const syncOnce = Effect.gen(function* () {
      const storedPools = yield* Effect.forEach(
        yield* store.listPools,
        checkPool
      );
      const unpersisted = reconcileInitialPools(
        storedPools,
        startupPools,
        persisted,
        preExisting,
        capacity.pools,
        isFirstAttempt
      );
      isFirstAttempt = false;
      if (unpersisted.length === 0) {
        return;
      }
      const now = yield* Clock.currentTimeMillis;
      yield* commit(now, {
        facts: [],
        write: {
          expected: { poolsAbsent: unpersisted.map((pool) => pool.name) },
          pools: unpersisted,
        },
      });
      for (const pool of unpersisted) {
        persisted.set(pool.name, pool);
      }
    });

    yield* retryOnConflict(syncOnce).pipe(
      Effect.catchIf(
        (error) => error instanceof WriteConflictError,
        () => Effect.void
      )
    );
    return persisted;
  });

const makeQueue = (options: QueueOptions) =>
  Effect.gen(function* () {
    const store = yield* QueueStore;
    const hub = yield* Effect.acquireRelease(
      PubSub.unbounded<QueueEvent>(),
      PubSub.shutdown
    );
    const waiters = new JobWaiters();
    const self = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const instance = openInstance(
          options.identity ?? portableProcess(),
          options.instanceId
        );
        markQueueInstanceOpen(instance.instanceId);
        return instance;
      }),
      (instance) =>
        Effect.gen(function* () {
          closeInstance(instance);
          const now = yield* Clock.currentTimeMillis;
          const pruneAfter = leaseExpiry(now, options.leaseTtlMs);
          if (pruneAfter !== undefined) {
            markQueueInstanceClosed(instance.instanceId, pruneAfter, now);
          }
        })
    );
    const ledger = makeLedger(store, hub, waiters);
    const { commit, requireJob, requireRun } = ledger;

    const defaultPool = yield* checkPool({
      limit: options.defaultLimit ?? DEFAULT_POOL_LIMIT,
      name: DEFAULT_POOL,
      state: "active",
    });
    const capacity = new Capacity(defaultPool.limit, self);
    const handlers = new Map<string, RunHandler>();
    const settlement = makeSettlement(ledger);
    const recovery = makeRecovery(
      ledger,
      settlement,
      capacity,
      self,
      options.isOwnerGone
    );

    const persistedPools = yield* loadInitialPools(
      store,
      commit,
      capacity,
      options.pools
    );

    const syncPersistedPools = Effect.map(store.listPools, (pools) => {
      for (const pool of pools) {
        if (!validPoolLimit(pool.limit)) {
          continue;
        }
        const known = persistedPools.get(pool.name);
        if (
          known === undefined ||
          known.limit !== pool.limit ||
          known.state !== pool.state
        ) {
          persistedPools.set(pool.name, pool);
          capacity.pools.set(pool.name, pool);
        }
      }
    });

    const { locked, mutate, nudge, releaseStaleSlots } = yield* makeDispatcher({
      capacity,
      handlers,
      ...(options.leaseHeartbeatMs === undefined
        ? {}
        : { leaseHeartbeatMs: options.leaseHeartbeatMs }),
      ...(options.leaseTtlMs === undefined
        ? {}
        : { leaseTtlMs: options.leaseTtlMs }),
      ledger,
      self,
      settlement,
    });

    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        capacity.admission.paused = true;
      })
    );

    const syncIntervalMs = options.syncIntervalMs ?? DEFAULT_SYNC_INTERVAL_MS;
    if (
      store.capabilities?.watermark !== false &&
      Number.isFinite(syncIntervalMs) &&
      syncIntervalMs > 0
    ) {
      const from = yield* store.watermark;
      yield* Effect.forkScoped(
        watchStore({
          from,
          intervalMs: syncIntervalMs,
          onChange: Effect.gen(function* () {
            const stale = yield* mutate(
              Effect.andThen(syncPersistedPools, releaseStaleSlots)
            );
            yield* Effect.sync(() => waiters.notify("unknown"));
            yield* Fiber.interruptAll(stale);
          }),
          store,
        })
      );
    }

    const freshRunId = (id: RunId | undefined) =>
      id === undefined
        ? Effect.void
        : Effect.flatMap(store.getRun(id), (taken) =>
            taken === undefined
              ? Effect.void
              : Effect.fail(new RunAlreadyExistsError({ id }))
          );

    const cancelOpen = (
      run: Run,
      reason: string | undefined,
      suspension?: Suspension
    ) =>
      Effect.flatMap(requireJob(run.jobId), (job) =>
        settlement.cancel(job, run, reason, suspension)
      );

    const openRunOf = (id: JobId | RunId) =>
      Effect.gen(function* () {
        if (!isJobId(id)) {
          const run = yield* requireRun(id);
          return isOpenRun(run.state) ? run : undefined;
        }
        const job = yield* requireJob(id);
        if (isTerminalJob(job.state)) {
          return;
        }
        const runs = yield* store.listRuns({ jobId: id });
        return runs.find((run) => isOpenRun(run.state));
      });

    const beginCancel = (id: JobId | RunId, reason: string | undefined) =>
      mutate(
        Effect.gen(function* () {
          const run = yield* openRunOf(id);
          if (run === undefined) {
            return;
          }
          const slot =
            run.state.kind === "running"
              ? capacity.slots.get(run.id)
              : undefined;
          if (slot !== undefined) {
            slot.cancelling ??= { reason };
            slot.cancelWaiters += 1;
            return { fiber: slot.fiber, runId: run.id };
          }
          yield* cancelOpen(run, reason);
        })
      );

    const releaseCancelWaiter = (
      target: { readonly fiber: Fiber.Fiber<void>; readonly runId: RunId },
      requireSettled: boolean
    ) => {
      const slot = capacity.slots.get(target.runId);
      if (slot === undefined || slot.fiber !== target.fiber) {
        return;
      }
      slot.cancelWaiters = Math.max(0, slot.cancelWaiters - 1);
      if (
        slot.cancelWaiters === 0 &&
        (!requireSettled || slot.settled === true)
      ) {
        capacity.releaseSlot(target.runId, target.fiber);
      }
    };

    const finishCancel = (
      id: JobId | RunId,
      target: { readonly fiber: Fiber.Fiber<void>; readonly runId: RunId },
      reason: string | undefined
    ) =>
      mutate(
        Effect.gen(function* () {
          const current = yield* store.getRun(target.runId);
          if (current !== undefined && isOpenRun(current.state)) {
            yield* cancelOpen(current, reason);
          }
          return (yield* openRunOf(id)) === undefined;
        })
      );

    const cancelActive = (
      id: JobId | RunId,
      target: { readonly fiber: Fiber.Fiber<void>; readonly runId: RunId },
      reason: string | undefined,
      restore: <A, E, R>(
        effect: Effect.Effect<A, E, R>
      ) => Effect.Effect<A, E, R>
    ) => {
      let waiterReleased = false;
      const releaseWaiter = (requireSettled: boolean) => {
        if (waiterReleased) {
          return;
        }
        waiterReleased = true;
        releaseCancelWaiter(target, requireSettled);
      };
      return Effect.gen(function* () {
        yield* restore(Fiber.interrupt(target.fiber)).pipe(
          Effect.onInterrupt(() =>
            Effect.andThen(
              Effect.forkDetach(Fiber.interrupt(target.fiber)),
              Effect.sync(() => {
                releaseWaiter(true);
              })
            )
          )
        );
        const done = yield* finishCancel(id, target, reason).pipe(
          Effect.onError(() =>
            Effect.sync(() => {
              releaseWaiter(false);
            })
          )
        );
        yield* Effect.sync(() => {
          releaseWaiter(false);
        });
        return done;
      });
    };

    const cancel = (id: JobId | RunId, reason?: string) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          for (;;) {
            const target = yield* beginCancel(id, reason);
            if (target === undefined) {
              return;
            }
            if (yield* cancelActive(id, target, reason, restore)) {
              return;
            }
          }
        })
      );

    const admit = (input: SubmitJobInput) => {
      const parent = input.links?.parentRunId;
      const { name } = input.handler;
      const parentSlot =
        parent === undefined ? undefined : capacity.slots.get(parent);
      const parentRunning =
        parentSlot !== undefined &&
        parentSlot.cancelling === undefined &&
        parentSlot.releasing !== true &&
        parentSlot.settled !== true;
      if (capacity.admission.retiring && !parentRunning) {
        return Effect.fail(new QueueRetiringError({ handler: name }));
      }
      return handlers.has(name)
        ? checkRetryPolicy(input.policy?.retry)
        : Effect.fail(new HandlerNotRegisteredError({ name }));
    };

    const submit = (input: SubmitJobInput) =>
      Effect.gen(function* () {
        yield* admit(input);
        const key = input.policy?.idempotencyKey;
        const [existing] =
          key === undefined
            ? []
            : yield* store.listJobs({ idempotencyKey: key });
        if (existing !== undefined) {
          return existing;
        }
        yield* freshRunId(input.runId);
        const now = yield* Clock.currentTimeMillis;
        const job: Job = {
          createdAt: now,
          handler: input.handler,
          id: yield* newId("jb"),
          input: input.input ?? null,
          links: input.links ?? {},
          policy: input.policy ?? {},
          pool: input.pool ?? DEFAULT_POOL,
          state: { kind: "pending" },
        };
        const run = yield* settlement.newRun(
          {
            at: now + delayOf(input.delayMs),
            attempt: 1,
            jobId: job.id,
            now,
            ...(options.ownership === "shared" ? {} : { owner: self }),
            pool: job.pool,
          },
          input.runId
        );
        yield* commit(now, submission(job, run));
        return job;
      });

    const abandon = (id: RunId, error: ErrorShape) =>
      Effect.gen(function* () {
        const run = yield* requireRun(id);
        const open =
          run.state.kind === "queued" || run.state.kind === "running";
        if (!open || capacity.slots.has(id)) {
          return run;
        }
        yield* settlement.fail(yield* requireJob(run.jobId), run, error, false);
        return (yield* store.getRun(id)) ?? run;
      });

    const configurePool = (pool: ConcurrencyPool) =>
      Effect.gen(function* () {
        yield* checkPool(pool);
        const now = yield* Clock.currentTimeMillis;
        yield* commit(now, { facts: [], write: { pools: [pool] } });
        persistedPools.set(pool.name, pool);
        capacity.pools.set(pool.name, pool);
      });

    const interruptActive = Effect.gen(function* () {
      const remaining = yield* locked(
        Effect.sync(() => [...capacity.slots.entries()])
      );
      yield* Fiber.interruptAll(remaining.map(([, slot]) => slot.fiber));
      yield* mutate(
        Effect.forEach(remaining, ([runId, slot]) =>
          Effect.gen(function* () {
            capacity.releaseSlot(runId, slot.fiber);
            const run = yield* requireRun(runId);
            if (run.state.kind === "running") {
              yield* settlement.interrupt(
                yield* requireJob(run.jobId),
                run,
                "drained"
              );
            }
          })
        )
      );
    });

    const drain = (graceMs?: number) =>
      Effect.gen(function* () {
        const running = yield* locked(
          Effect.sync(() => {
            capacity.admission.paused = true;
            return [...capacity.slots.values()];
          })
        );
        const all = awaitSlots(running);
        if (graceMs === undefined) {
          yield* all;
          return;
        }
        const drained = yield* Effect.timeoutOption(
          all,
          Duration.millis(graceMs)
        );
        if (Option.isSome(drained)) {
          return;
        }
        yield* interruptActive;
      });

    const nextQueuedAt = mutate(
      Effect.gen(function* () {
        if (capacity.slots.size > 0) {
          return "active" as const;
        }
        if (capacity.admission.paused) {
          return "idle" as const;
        }
        const queued = (yield* store.listRuns({ state: "queued" })).filter(
          (run) =>
            capacity.owns(run) && capacity.poolOf(run.pool).state === "active"
        );
        let soonest: number | undefined;
        for (const run of queued) {
          const job = yield* store.getJob(run.jobId);
          if (job === undefined || !handlers.has(job.handler.name)) {
            continue;
          }
          const due = availableAt(run);
          soonest = soonest === undefined ? due : Math.min(soonest, due);
        }
        return soonest ?? ("idle" as const);
      })
    );

    const waitForNextQueued = (nextAt: number) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const delay = Math.max(0, nextAt - now);
        if (delay > 0) {
          yield* Effect.sleep(Duration.millis(delay));
          return;
        }
        const started = yield* locked(
          Effect.sync(() => capacity.slots.size > 0)
        );
        if (!started) {
          yield* Effect.sleep(Duration.millis(10));
        }
      });

    const waitUntilIdle = Effect.gen(function* () {
      for (;;) {
        const running = yield* locked(
          Effect.sync(() => [...capacity.slots.values()])
        );
        if (running.length > 0) {
          yield* awaitSlots(running);
          continue;
        }
        const nextAt = yield* nextQueuedAt;
        if (nextAt === "idle") {
          return;
        }
        if (nextAt !== "active") {
          yield* waitForNextQueued(nextAt);
        }
      }
    });

    const drainUntilIdle = (graceMs?: number) =>
      Effect.gen(function* () {
        if (graceMs === undefined) {
          yield* waitUntilIdle;
          return;
        }
        const finished = yield* Effect.timeoutOption(
          waitUntilIdle,
          Duration.millis(graceMs)
        );
        if (Option.isNone(finished)) {
          yield* interruptActive;
        }
      });

    const register = (name: string, handler: RunHandler) =>
      Effect.suspend(() =>
        handlers.has(name)
          ? Effect.fail(new HandlerAlreadyRegisteredError({ name }))
          : Effect.sync(() => {
              handlers.set(name, handler);
            })
      );

    return Queue.of({
      abandon: (id, error) => mutate(abandon(id, error)),
      awaitJob: awaitingJob(store, waiters),
      cancel,
      cancelSuspension: (suspensionId, reason) =>
        mutate(cancelSuspensionOn(ledger, suspensionId, reason)),
      configurePool: (pool) => mutate(configurePool(pool)),
      deleteJob: (id) => mutate(deleteJobOn(ledger, id)),
      drain,
      drainUntilIdle,
      getJob: store.getJob,
      getRun: store.getRun,
      getSuspension: store.getSuspension,
      listJobs: store.listJobs,
      listRuns: store.listRuns,
      listSuspensions: store.listSuspensions,
      pause: locked(
        Effect.sync(() => {
          capacity.admission.paused = true;
        })
      ),
      pools: Effect.sync(() => capacity.stats()),
      recover: (recoverOptions) =>
        Effect.gen(function* () {
          const recovered = yield* mutate(
            Effect.gen(function* () {
              const summary = yield* recovery.recover(recoverOptions);
              const stale = yield* releaseStaleSlots;
              return { stale, summary };
            })
          );
          yield* Fiber.interruptAll(recovered.stale);
          return recovered.summary;
        }),
      register: (name, handler) =>
        Effect.tap(locked(register(name, handler)), nudge),
      resolveSuspension: (suspensionId, value, resolveOptions) =>
        mutate(
          resolveSuspensionOn(ledger, suspensionId, value, resolveOptions)
        ),
      resume: Effect.tap(
        locked(
          Effect.sync(() => {
            capacity.admission.paused = false;
          })
        ),
        nudge
      ),
      retire: (successor) => mutate(recovery.retire(successor)),
      submit: (input) =>
        Effect.flatMap(mutate(submit(input)), (job) =>
          Effect.map(store.getJob(job.id), (latest) => latest ?? job)
        ),
      subscribe: Effect.map(PubSub.subscribe(hub), Stream.fromSubscription),
    });
  });

export class Queue extends Context.Service<Queue, QueueService>()(
  "@foundry/queue/Queue"
) {
  static readonly layer = (
    options: QueueOptions = {}
  ): Layer.Layer<Queue, InvalidPoolLimitError | StoreError, QueueStore> =>
    Layer.effect(Queue, makeQueue(options));

  static readonly memory = (
    options: QueueOptions = {}
  ): Layer.Layer<Queue, InvalidPoolLimitError | StoreError> =>
    Queue.layer(options).pipe(Layer.provide(MemoryQueueStore));
}
