import type { JsonValue } from "@foundry/lib/json";
import {
  Clock,
  Deferred,
  Duration,
  Effect,
  type Exit,
  Fiber,
  Latch,
  Schedule,
  Scope,
  Semaphore,
} from "effect";
import type { Capacity, Slot } from "./capacity";
import {
  type ErrorShape,
  type Instant,
  isOpenRun,
  isTerminalJob,
  type Job,
  type Lease,
  type PoolName,
  type QueueOwner,
  type Run,
  type RunId,
  type RunOutcome,
  type StoreError,
  WriteConflictError,
} from "./domain";
import { type Ledger, retryOnConflict } from "./ledger";
import type { RunContext, RunHandler } from "./service";
import type { Settlement } from "./settlement";
import { renewLease } from "./stateless";
import { availableAt, heldBy, leaseExpiry, starting } from "./transitions";

const LOOP_RETRY_MS = 1000;

const settleRetries = Schedule.max([
  Schedule.exponential(Duration.millis(50)),
  Schedule.recurs(6),
]);

const withTimeout =
  (timeoutMs: number | undefined) =>
  (effect: Effect.Effect<RunOutcome, ErrorShape>) =>
    timeoutMs === undefined
      ? effect
      : Effect.timeoutOrElse(effect, {
          duration: Duration.millis(timeoutMs),
          orElse: () =>
            Effect.fail<ErrorShape>({
              message: `run exceeded ${timeoutMs}ms`,
              name: "timeout",
            }),
        });

export interface DispatcherOptions {
  readonly capacity: Capacity;
  readonly handlers: ReadonlyMap<string, RunHandler>;
  readonly leaseHeartbeatMs?: number;
  readonly leaseTtlMs?: number;
  readonly ledger: Ledger;
  readonly self: QueueOwner;
  readonly settlement: Settlement;
}

const resolveHeartbeatIntervalMs = (
  leaseTtlMs: number | undefined,
  leaseHeartbeatMs: number | undefined
): number | undefined => {
  if (
    leaseTtlMs === undefined ||
    !Number.isFinite(leaseTtlMs) ||
    leaseTtlMs <= 0
  ) {
    return undefined;
  }
  const defaultIntervalMs = Math.max(1, Math.floor(leaseTtlMs / 3));
  if (leaseHeartbeatMs !== undefined) {
    if (!Number.isFinite(leaseHeartbeatMs) || leaseHeartbeatMs <= 0) {
      return undefined;
    }
    return leaseHeartbeatMs < leaseTtlMs ? leaseHeartbeatMs : defaultIntervalMs;
  }
  return defaultIntervalMs;
};

export const makeDispatcher = ({
  capacity,
  handlers,
  leaseHeartbeatMs,
  leaseTtlMs,
  ledger,
  self,
  settlement,
}: DispatcherOptions) =>
  Effect.gen(function* () {
    const { commit, store } = ledger;
    const runScope = yield* Scope.fork(yield* Effect.scope, "parallel");
    const lock = yield* Semaphore.make(1);
    const wake = yield* Latch.make(false);
    const locked = lock.withPermits(1);
    let target: Instant | undefined;

    const savedCheckpoint = (runId: RunId, lease: Lease, value: JsonValue) =>
      locked(
        retryOnConflict(
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const run = yield* store.getRun(runId);
            if (heldBy(run, lease, now)) {
              const expiresAt = leaseExpiry(now, leaseTtlMs);
              const state =
                expiresAt === undefined
                  ? run.state
                  : {
                      ...run.state,
                      lease: { ...run.state.lease, expiresAt },
                    };
              yield* commit(now, {
                facts: [],
                write: {
                  runs: [
                    {
                      ...run,
                      checkpoint: value,
                      revision: run.revision + 1,
                      state,
                    },
                  ],
                },
              });
            }
          })
        )
      );

    const contextFor = (
      job: Job,
      run: Run,
      lease: Lease,
      signal: AbortSignal
    ) =>
      Effect.map(
        store.listSuspensions({ runId: run.id, state: "resolved" }),
        (suspensions): RunContext => ({
          checkpoint: run.checkpoint,
          job,
          resolutions: new Map(
            suspensions.flatMap((suspension) =>
              suspension.state.kind === "resolved"
                ? [[suspension.key, suspension.state.value] as const]
                : []
            )
          ),
          run,
          saveCheckpoint: (value) => savedCheckpoint(run.id, lease, value),
          signal,
        })
      );

    const settleCancelled = (
      run: Run | undefined,
      reason: string | undefined
    ) =>
      Effect.gen(function* () {
        if (run === undefined || !isOpenRun(run.state)) {
          return;
        }
        const job = yield* store.getJob(run.jobId);
        if (job !== undefined && !isTerminalJob(job.state)) {
          yield* settlement.cancel(job, run, reason);
        }
      });

    const markSlotSettled = (runId: RunId, lease: Lease) => {
      const slot = capacity.slotForLease(runId, lease);
      if (slot === undefined) {
        return;
      }
      slot.settled = true;
      if (slot.cancelWaiters === 0) {
        capacity.releaseSlot(slot);
      }
    };

    const settle = (
      runId: RunId,
      lease: Lease,
      exit: Exit.Exit<RunOutcome, ErrorShape>
    ) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const cancelling = capacity.slotForLease(runId, lease)?.cancelling;
        const run = yield* store.getRun(runId);
        if (cancelling !== undefined) {
          yield* settleCancelled(run, cancelling.reason);
          markSlotSettled(runId, lease);
          return;
        }
        const job = heldBy(run, lease, now)
          ? yield* store.getJob(run.jobId)
          : undefined;
        if (run !== undefined && job !== undefined) {
          yield* settlement.conclude(job, run, exit);
        }
        markSlotSettled(runId, lease);
      });

    const loadActiveByPool = Effect.map(
      store.listRuns({ state: "running" }),
      (running) => {
        const activeByPool = new Map<PoolName, Map<RunId, Lease>>();
        for (const active of running) {
          if (active.state.kind !== "running") {
            continue;
          }
          const leases =
            activeByPool.get(active.pool) ?? new Map<RunId, Lease>();
          leases.set(active.id, active.state.lease);
          activeByPool.set(active.pool, leases);
        }
        return activeByPool;
      }
    );

    const tryDispatchRun = (
      run: Run,
      now: Instant,
      activeByPool: Map<PoolName, Map<RunId, Lease>>,
      blockedPools: Set<PoolName>
    ) =>
      Effect.gen(function* () {
        if (
          blockedPools.has(run.pool) ||
          capacity.isCancellingRun(run.id) ||
          !capacity.hasRoom(run.pool, activeByPool.get(run.pool))
        ) {
          return "waiting" as const;
        }
        const outcome = yield* tryStart(run, now);
        if (outcome.kind === "started") {
          const leases = activeByPool.get(run.pool) ?? new Map<RunId, Lease>();
          leases.set(run.id, outcome.lease);
          activeByPool.set(run.pool, leases);
          return "done" as const;
        }
        if (outcome.kind === "taken") {
          return "done" as const;
        }
        if (outcome.kind === "pool_blocked") {
          blockedPools.add(run.pool);
        }
        return "waiting" as const;
      });

    const recordWaiting = (
      run: Run,
      due: Instant,
      now: Instant,
      soonest: Instant | undefined
    ): Instant | undefined => {
      capacity.waiting.set(run.pool, (capacity.waiting.get(run.pool) ?? 0) + 1);
      return due > now ? Math.min(soonest ?? due, due) : soonest;
    };

    const dispatch: Effect.Effect<Instant | undefined, StoreError> =
      Effect.suspend(() =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const queued = (yield* store.listRuns({ state: "queued" }))
            .filter((run) => capacity.owns(run))
            .sort((one, other) => availableAt(one) - availableAt(other));
          capacity.waiting.clear();
          if (queued.length === 0) {
            return;
          }
          const activeByPool = yield* loadActiveByPool;
          const blockedPools = new Set<PoolName>();
          let soonest: Instant | undefined;
          for (const run of queued) {
            const due = availableAt(run);
            if (
              due <= now &&
              (yield* tryDispatchRun(run, now, activeByPool, blockedPools)) ===
                "done"
            ) {
              continue;
            }
            soonest = recordWaiting(run, due, now, soonest);
          }
          return soonest;
        })
      );

    const rearm = (soonest: Instant | undefined) =>
      soonest !== undefined && (target === undefined || soonest < target)
        ? wake.open
        : Effect.void;

    const mutate = <A, E>(
      effect: Effect.Effect<A, E>
    ): Effect.Effect<A, E | StoreError> =>
      locked(
        Effect.gen(function* () {
          const result = yield* retryOnConflict(effect);
          yield* dispatch.pipe(
            Effect.flatMap(rearm),
            Effect.catch((error) =>
              Effect.andThen(
                Effect.logWarning("dispatch failed after mutation", error),
                wake.open
              )
            )
          );
          return result;
        })
      );

    const tryRenewBeat = (runId: RunId, lease: Lease, ttlMs: number) =>
      renewLease(store, runId, lease, { leaseTtlMs: ttlMs }).pipe(
        Effect.map((next) =>
          next === undefined ? ("lost" as const) : ("ok" as const)
        ),
        Effect.catch((error) =>
          Effect.as(
            Effect.logWarning("lease heartbeat failed", error),
            "retry" as const
          )
        )
      );

    const runHeartbeat = (
      runId: RunId,
      lease: Lease,
      ttlMs: number,
      intervalMs: number,
      controller: AbortController,
      handlerFiber: Fiber.Fiber<RunOutcome, ErrorShape>
    ) =>
      Effect.gen(function* () {
        for (;;) {
          yield* Effect.sleep(Duration.millis(intervalMs));
          if ((yield* tryRenewBeat(runId, lease, ttlMs)) === "lost") {
            if (capacity.slotForLease(runId, lease)?.cancelling === undefined) {
              yield* Effect.sync(() => {
                controller.abort(new Error(`lease lost for run ${runId}`));
              });
              yield* Effect.forkDetach(Fiber.interrupt(handlerFiber));
            }
            return;
          }
        }
      }).pipe(Effect.interruptible);

    const finishExecution = (
      runId: RunId,
      lease: Lease,
      exit: Exit.Exit<RunOutcome, ErrorShape>
    ) =>
      mutate(settle(runId, lease, exit)).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("settle failed; retrying", error)
        ),
        Effect.retry(settleRetries),
        Effect.catchCause((cause) =>
          Effect.andThen(
            Effect.logWarning(
              "settle abandoned; the run is left to recovery",
              cause
            ),
            Effect.ignore(
              mutate(
                Effect.sync(() => {
                  markSlotSettled(runId, lease);
                })
              )
            )
          )
        )
      );

    const execute = (job: Job, run: Run, lease: Lease, handler: RunHandler) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const controller = new AbortController();
          const heartbeatIntervalMs = resolveHeartbeatIntervalMs(
            leaseTtlMs,
            leaseHeartbeatMs
          );
          const runHandler = contextFor(
            job,
            run,
            lease,
            controller.signal
          ).pipe(
            Effect.mapError(
              (error): ErrorShape => ({ message: String(error), name: "store" })
            ),
            Effect.flatMap((context) =>
              handler(context).pipe(
                Effect.onInterrupt(() => Effect.sync(() => controller.abort()))
              )
            ),
            withTimeout(job.policy.timeoutMs),
            Effect.interruptible
          );
          if (heartbeatIntervalMs === undefined || leaseTtlMs === undefined) {
            const exit = yield* Effect.exit(restore(runHandler));
            yield* finishExecution(run.id, lease, exit);
            return;
          }
          const handlerFiber = yield* Effect.forkChild(runHandler);
          const heartbeatFiber = yield* Effect.forkChild(
            runHeartbeat(
              run.id,
              lease,
              leaseTtlMs,
              heartbeatIntervalMs,
              controller,
              handlerFiber
            )
          );
          yield* Effect.ensuring(
            Effect.gen(function* () {
              const exit = yield* Effect.exit(
                restore(Fiber.join(handlerFiber)).pipe(
                  Effect.onInterrupt(() => Fiber.interrupt(handlerFiber))
                )
              );
              yield* finishExecution(run.id, lease, exit);
            }),
            Fiber.interrupt(heartbeatFiber)
          );
        })
      );

    const displacedFibers = (runId: RunId): Fiber.Fiber<void>[] => {
      const stale: Fiber.Fiber<void>[] = [];
      for (const existing of capacity.slotsForRun(runId)) {
        if (
          existing.cancelling === undefined &&
          existing.releasing !== true &&
          existing.settled !== true
        ) {
          existing.releasing = true;
          stale.push(existing.fiber);
        }
      }
      return stale;
    };

    const registerSlot = (slot: Slot) => {
      capacity.addSlot(slot);
      slot.fiber.addObserver(() => {
        slot.settled = true;
        if (slot.cancelWaiters === 0) {
          capacity.releaseSlot(slot);
        }
      });
    };

    const start = (job: Job, run: Run, handler: RunHandler, now: Instant) =>
      Effect.gen(function* () {
        const expiresAt = leaseExpiry(now, leaseTtlMs);
        const { active, change, running } = starting({
          ...(expiresAt === undefined ? {} : { expiresAt }),
          job,
          now,
          owner: self,
          poolLimit: capacity.poolOf(run.pool).limit,
          run,
        });
        yield* commit(now, change);
        if (running.state.kind !== "running") {
          return;
        }
        const done = yield* Deferred.make<void>();
        const { lease } = running.state;
        const stale = displacedFibers(run.id);
        const fiber = yield* Effect.forkIn(
          execute(active, running, lease, handler),
          runScope
        );
        registerSlot({
          cancelWaiters: 0,
          done,
          fiber,
          lease,
          pool: run.pool,
          runId: run.id,
        });
        if (stale.length > 0) {
          yield* Effect.forkDetach(Fiber.interruptAll(stale));
        }
        return lease;
      }).pipe(Effect.uninterruptible);

    const tryStart = (run: Run, now: Instant) =>
      Effect.gen(function* () {
        const job = yield* store.getJob(run.jobId);
        const handler =
          job !== undefined && !isTerminalJob(job.state)
            ? handlers.get(job.handler.name)
            : undefined;
        if (job === undefined || handler === undefined) {
          return { kind: "skip" as const };
        }
        return yield* start(job, run, handler, now).pipe(
          Effect.map((lease) =>
            lease === undefined
              ? ({ kind: "skip" as const } as const)
              : ({ kind: "started" as const, lease } as const)
          ),
          Effect.catchIf(
            (error) => error instanceof WriteConflictError,
            (error) => {
              const isPoolConflict =
                error.reason === "pool_capacity" ||
                (error.reason === undefined && error.id !== run.id);
              return Effect.succeed({
                kind: isPoolConflict
                  ? ("pool_blocked" as const)
                  : ("taken" as const),
              });
            }
          )
        );
      });

    const releaseStaleSlots = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const stale: Fiber.Fiber<void>[] = [];
      for (const slot of [...capacity.slots]) {
        if (
          slot.cancelling !== undefined ||
          slot.releasing === true ||
          slot.settled === true
        ) {
          continue;
        }
        if (!heldBy(yield* store.getRun(slot.runId), slot.lease, now)) {
          slot.releasing = true;
          stale.push(slot.fiber);
        }
      }
      return stale;
    });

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

    yield* Effect.gen(function* () {
      yield* wake.close;
      const soonest = yield* locked(
        dispatch.pipe(
          Effect.catch((error) =>
            Effect.andThen(
              Effect.logWarning("dispatch failed", error),
              Effect.map(Clock.currentTimeMillis, (now) => now + LOOP_RETRY_MS)
            )
          ),
          Effect.tap((next) =>
            Effect.sync(() => {
              target = next;
            })
          )
        )
      );
      yield* nap(soonest);
    }).pipe(Effect.forever, Effect.forkScoped);

    return { locked, mutate, nudge: wake.open, releaseStaleSlots };
  });
