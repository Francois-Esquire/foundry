import { closeInstance, openInstance } from "@foundry/lib/instance-identity";
import { thisProcess } from "@foundry/lib/node/process-identity";
import { Queue, type RunOutcome } from "@foundry/queue";
import { makeMemoryQueueStore } from "@foundry/queue/store/memory";
import {
  CursorConflictError,
  evaluateDueSchedules,
  type Occurrence,
  registerSchedule,
  Scheduler,
  type SchedulerOwner,
  StoreError,
  triggerScheduleNow,
  unregisterSchedule,
} from "@foundry/scheduling";
import { nodeSchedulerOptions } from "@foundry/scheduling/node";
import {
  QueueDispatchLayer,
  statelessQueueDispatch,
} from "@foundry/scheduling/queue";
import type {
  ScheduleStoreService,
  ScheduleWrite,
} from "@foundry/scheduling/store";
import {
  MemoryScheduleStore,
  makeMemoryScheduleStore,
} from "@foundry/scheduling/store/memory";
import { Deferred, Effect, Fiber, Layer, Ref } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
  fakeDispatch,
  inTestContext,
  keys,
  startScheduler,
  target,
} from "../helpers/scheduler";

const every = (everyMs: number) => ({ everyMs, kind: "interval" }) as const;

const once = (at: number) => ({ at, kind: "once" }) as const;

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const memoryStore = () => run(makeMemoryScheduleStore);

const claimedBy = (
  owner: SchedulerOwner,
  id: string,
  scheduledFor: number,
  claimedAt = 0,
  expiresAt?: number
): Occurrence => ({
  id: `${id}:${scheduledFor}`,
  scheduledFor,
  scheduleId: id,
  state: {
    claimedAt,
    kind: "claimed",
    lease: {
      claimedAt,
      ...(expiresAt === undefined ? {} : { expiresAt }),
      owner,
    },
  },
});

const scheduledTimes = (
  requests: readonly { readonly scheduledFor: number }[]
) => requests.map((request) => request.scheduledFor);

const intercepting = (
  inner: ScheduleStoreService,
  intercept: (write: ScheduleWrite) => Effect.Effect<void, unknown> | undefined
): ScheduleStoreService => {
  let fired = false;
  return {
    ...inner,
    commit: (write) => {
      const injected = fired ? undefined : intercept(write);
      if (injected === undefined) {
        return inner.commit(write);
      }
      fired = true;
      return Effect.orDie(injected).pipe(
        Effect.andThen(
          Effect.fail(
            new CursorConflictError({
              scheduleId: write.cursors?.[0]?.scheduleId ?? "",
            })
          )
        )
      );
    },
  };
};

describe("claims and dispatch failures", () => {
  it("claims an occurrence once and resumes a claim whose dispatch failed on the next tick", async () => {
    const result = await inTestContext(
      Effect.gen(function* () {
        const dispatch = yield* fakeDispatch;
        const scheduler = yield* startScheduler(
          yield* makeMemoryScheduleStore,
          dispatch.layer
        );
        yield* scheduler.register({
          cadence: every(60_000),
          id: "sync",
          overlap: "allow",
          target,
        });
        const first = yield* scheduler.triggerNow("sync");
        const again = yield* scheduler.triggerNow("sync");
        yield* Ref.set(dispatch.failNext, 1);
        yield* TestClock.adjust(60_000);
        const failed = keys(yield* Ref.get(dispatch.submitted));
        yield* scheduler.tick;
        return {
          again: again.state,
          failed,
          first: first.state,
          resumed: keys(yield* Ref.get(dispatch.submitted)),
        };
      })
    );
    expect(result.first).toMatchObject({ jobId: "job:sync:0" });
    expect(result.again).toMatchObject({ reason: "already-claimed" });
    expect(result.failed).toEqual(["sync:0"]);
    expect(result.resumed).toEqual(["sync:0", "sync:60000"]);
  });

  it("takes over a claim whose owner is gone and dispatches it under the occurrence's key", async () => {
    const gone = { pid: 7, started: "crashed" } as const;
    const submitted = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const dispatch = yield* fakeDispatch;
        const scheduler = yield* startScheduler(store, dispatch.layer, {
          isOwnerGone: (owner) => owner.pid === gone.pid,
        });
        yield* scheduler.register({ cadence: every(1000), id: "sync", target });
        yield* store.claim(claimedBy(gone, "sync", 1000));
        yield* TestClock.adjust(1000);
        return keys(yield* Ref.get(dispatch.submitted));
      })
    );
    expect(submitted).toEqual(["sync:1000"]);
  });

  it("leaves a foreign owner's claim alone under the portable defaults until the default TTL expires", async () => {
    const result = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const dispatch = yield* fakeDispatch;
        const scheduler = yield* startScheduler(store, dispatch.layer, {
          settlePollMs: 5000,
        });
        yield* scheduler.register({
          cadence: once(1000),
          id: "launch",
          target,
        });
        yield* store.claim(
          claimedBy({ pid: 999_999, started: "foreign" }, "launch", 1000)
        );
        yield* TestClock.adjust(1000);
        const beforeExpiry = keys(yield* Ref.get(dispatch.submitted));
        yield* TestClock.adjust(60_000);
        const afterExpiry = keys(yield* Ref.get(dispatch.submitted));
        return { afterExpiry, beforeExpiry };
      })
    );
    expect(result.beforeExpiry, "held before TTL").toEqual([]);
    expect(result.afterExpiry, "recovered after default TTL").toEqual([
      "launch:1000",
    ]);
  });

  it("keeps a live peer's claim on a once schedule retryable and takes it over when the peer dies", async () => {
    const peer = { pid: 99, started: "peer" } as const;
    let peerGone = false;
    const result = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const dispatch = yield* fakeDispatch;
        const scheduler = yield* startScheduler(store, dispatch.layer, {
          isOwnerGone: (owner) => peerGone && owner.pid === peer.pid,
          settlePollMs: 500,
        });
        yield* scheduler.register({
          cadence: once(1000),
          id: "launch",
          target,
        });
        yield* store.claim(claimedBy(peer, "launch", 1000, 1000));
        yield* TestClock.adjust(1000);
        const whileAlive = yield* scheduler.cursor("launch");
        peerGone = true;
        yield* TestClock.adjust(500);
        return {
          afterTakeover: yield* scheduler.cursor("launch"),
          submitted: keys(yield* Ref.get(dispatch.submitted)),
          whileAlive,
        };
      })
    );
    expect(result.whileAlive?.nextDueAt).toBe(1000);
    expect(result.submitted).toEqual(["launch:1000"]);
    expect(result.afterTakeover).toMatchObject({
      activeJobId: "job:launch:1000",
      nextDueAt: null,
    });
  });

  it("leaves a claim held by another live scheduler in this process until that scheduler closes", async () => {
    const peer = openInstance(thisProcess());
    const result = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const dispatch = yield* fakeDispatch;
        const scheduler = yield* startScheduler(
          store,
          dispatch.layer,
          nodeSchedulerOptions({ settlePollMs: 500 })
        );
        yield* scheduler.register({
          cadence: once(1000),
          id: "launch",
          target,
        });
        yield* store.claim(claimedBy(peer, "launch", 1000));
        yield* TestClock.adjust(1000);
        const whilePeerLives = (yield* Ref.get(dispatch.submitted)).length;
        closeInstance(peer);
        yield* TestClock.adjust(500);
        return {
          afterPeerCloses: (yield* Ref.get(dispatch.submitted)).length,
          whilePeerLives,
        };
      })
    );
    expect(result).toEqual({ afterPeerCloses: 1, whilePeerLives: 0 });
  });

  it("releases the claim of a failed dispatch so another live scheduler dispatches it at once", async () => {
    const dispatched = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const dispatch = yield* fakeDispatch;
        const failing = yield* startScheduler(store, dispatch.layer, {
          retryDelayMs: 60_000,
        });
        yield* failing.register({ cadence: once(1000), id: "launch", target });
        yield* Ref.set(dispatch.failNext, 1);
        yield* TestClock.adjust(1000);
        yield* startScheduler(store, dispatch.layer);
        yield* TestClock.adjust(0);
        return keys(yield* Ref.get(dispatch.submitted));
      })
    );
    expect(dispatched).toEqual(["launch:1000"]);
  });

  it("serializes overlap skip across schedulers while one claim is in flight", async () => {
    const dispatched = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const dispatch = yield* fakeDispatch;
        const claiming = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const gated = yield* Ref.make(true);
        const first = yield* startScheduler(store, dispatch.layer);
        yield* first.register({ cadence: every(1000), id: "solo", target });
        const slow = yield* startScheduler(
          {
            ...store,
            claim: (occurrence, replacing, exclusive) =>
              Effect.gen(function* () {
                const won = yield* store.claim(
                  occurrence,
                  replacing,
                  exclusive
                );
                if (won && (yield* Ref.getAndSet(gated, false))) {
                  yield* Deferred.succeed(claiming, undefined);
                  yield* Deferred.await(release);
                }
                return won;
              }),
          },
          dispatch.layer
        );
        const fast = yield* startScheduler(store, dispatch.layer);
        const one = yield* Effect.forkChild(slow.triggerNow("solo"));
        yield* Deferred.await(claiming);
        yield* TestClock.adjust(10);
        const other = yield* Effect.forkChild(fast.triggerNow("solo"));
        yield* TestClock.adjust(0);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(one);
        yield* Fiber.join(other);
        return yield* Ref.get(dispatch.submitted);
      })
    );
    expect(dispatched).toHaveLength(1);
  });
});

describe("the scheduler loop", () => {
  it("retries after a failed listing instead of sleeping until the next change", async () => {
    let failNext = false;
    const submitted = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const dispatch = yield* fakeDispatch;
        const scheduler = yield* startScheduler(
          {
            ...store,
            listSchedules: Effect.suspend(() => {
              const fail = failNext;
              failNext = false;
              return fail
                ? Effect.fail(new StoreError({ cause: "store down" }))
                : store.listSchedules;
            }),
          },
          dispatch.layer,
          { retryDelayMs: 1000 }
        );
        yield* scheduler.register({ cadence: every(1000), id: "sync", target });
        yield* TestClock.adjust(0);
        failNext = true;
        yield* TestClock.adjust(1000);
        yield* TestClock.adjust(1000);
        return keys(yield* Ref.get(dispatch.submitted));
      })
    );
    expect(submitted).toEqual(["sync:2000"]);
  });

  it("survives a malformed persisted cron expression and keeps dispatching healthy schedules", async () => {
    const result = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const dispatch = yield* fakeDispatch;
        yield* store.commit({
          cursors: [
            { nextDueAt: 1000, scheduleId: "corrupt" },
            { nextDueAt: 1000, scheduleId: "healthy" },
          ],
          schedules: [
            {
              cadence: {
                expression: "not a valid cron",
                kind: "cron",
                timezone: "UTC",
              },
              createdAt: 0,
              id: "corrupt",
              misfire: "run-once",
              overlap: "skip",
              state: "active",
              target,
            },
            {
              cadence: every(1000),
              createdAt: 0,
              id: "healthy",
              misfire: "run-once",
              overlap: "allow",
              state: "active",
              target,
            },
          ],
        });
        const stateless = yield* evaluateDueSchedules({
          dispatch: dispatch.service,
          now: 1000,
          store,
        });
        yield* startScheduler(store, dispatch.layer, { retryDelayMs: 60_000 });
        yield* TestClock.adjust(2000);
        return {
          statelessErrors: stateless.errors.map((e) => [
            e.scheduleId,
            e.error._tag,
          ]),
          submitted: keys(yield* Ref.get(dispatch.submitted)),
        };
      })
    );
    expect(result.statelessErrors).toEqual([
      ["corrupt", "InvalidCadenceError"],
    ]);
    expect(result.submitted).toEqual(["healthy:1000", "healthy:2000"]);
  });

  it("notices a schedule another writer stored when it has a sync interval", async () => {
    const dispatched = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const dispatch = yield* fakeDispatch;
        yield* startScheduler(store, dispatch.layer, { syncIntervalMs: 1000 });
        yield* TestClock.adjust(1);
        yield* store.commit({
          cursors: [{ nextDueAt: 500, scheduleId: "external" }],
          schedules: [
            {
              cadence: every(10_000),
              createdAt: 0,
              id: "external",
              misfire: "run-once",
              overlap: "skip",
              state: "active",
              target,
            },
          ],
        });
        yield* TestClock.adjust(999);
        return keys(yield* Ref.get(dispatch.submitted));
      })
    );
    expect(dispatched).toEqual(["external:500"]);
  });

  it("wakes when a manual tick settles an open delay job and brings its due time forward", async () => {
    const dispatched = await inTestContext(
      Effect.gen(function* () {
        const dispatch = yield* fakeDispatch;
        const scheduler = yield* startScheduler(
          yield* makeMemoryScheduleStore,
          dispatch.layer,
          { settlePollMs: 10_000 }
        );
        yield* scheduler.register({
          cadence: { afterSettleMs: 200, initialDelayMs: 100, kind: "delay" },
          id: "poll",
          target,
        });
        yield* TestClock.adjust(100);
        yield* dispatch.settle("job:poll:100", "complete", 100);
        yield* scheduler.tick;
        yield* TestClock.adjust(200);
        return scheduledTimes(yield* Ref.get(dispatch.submitted));
      })
    );
    expect(dispatched).toEqual([100, 300]);
  });

  it("observes a once schedule's job settle without another due time", async () => {
    const cursor = await inTestContext(
      Effect.gen(function* () {
        const dispatch = yield* fakeDispatch;
        const scheduler = yield* startScheduler(
          yield* makeMemoryScheduleStore,
          dispatch.layer,
          { settlePollMs: 500 }
        );
        yield* scheduler.register({
          cadence: once(1000),
          id: "launch",
          target,
        });
        yield* TestClock.adjust(1000);
        yield* dispatch.settle("job:launch:1000", "complete");
        yield* TestClock.adjust(500);
        return yield* scheduler.cursor("launch");
      })
    );
    expect(cursor).toEqual({
      lastScheduledFor: 1000,
      lastSettledAt: 1000,
      nextDueAt: null,
      scheduleId: "launch",
    });
  });

  it("settles a paused schedule's open job without dispatching again", async () => {
    const result = await inTestContext(
      Effect.gen(function* () {
        const dispatch = yield* fakeDispatch;
        const scheduler = yield* startScheduler(
          yield* makeMemoryScheduleStore,
          dispatch.layer,
          { settlePollMs: 500 }
        );
        yield* scheduler.register({ cadence: every(1000), id: "sync", target });
        yield* TestClock.adjust(1000);
        yield* scheduler.pause("sync");
        yield* TestClock.adjust(0);
        yield* dispatch.settle("job:sync:1000", "complete");
        yield* TestClock.adjust(1500);
        return {
          cursor: yield* scheduler.cursor("sync"),
          submitted: keys(yield* Ref.get(dispatch.submitted)),
        };
      })
    );
    expect(result.submitted).toEqual(["sync:1000"]);
    expect(result.cursor).toEqual({
      lastScheduledFor: 1000,
      lastSettledAt: 1000,
      nextDueAt: 2000,
      scheduleId: "sync",
    });
  });

  it("retries pause on a schedule conflict instead of overwriting a concurrent register", async () => {
    const stored = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const dispatch = yield* fakeDispatch;
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const gated = yield* Ref.make(true);
        const pausing = yield* startScheduler(
          {
            ...store,
            commit: (write) =>
              Effect.gen(function* () {
                if (
                  write.expectedSchedules !== undefined &&
                  (yield* Ref.getAndSet(gated, false))
                ) {
                  yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(release);
                }
                return yield* store.commit(write);
              }),
          },
          dispatch.layer
        );
        const updating = yield* startScheduler(store, dispatch.layer);
        yield* updating.register({ cadence: every(1000), id: "sync", target });
        const pause = yield* Effect.forkChild(pausing.pause("sync"));
        yield* Deferred.await(entered);
        yield* updating.register({
          cadence: every(5000),
          id: "sync",
          target: { handler: { name: "sync-v2" }, input: { full: false } },
        });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(pause);
        return yield* store.getSchedule("sync");
      })
    );
    expect(stored).toMatchObject({
      cadence: every(5000),
      state: "paused",
      target: { handler: { name: "sync-v2" } },
    });
  });

  it("counts a suspended queue job as open until its suspension resolves", async () => {
    const layer = Scheduler.layer().pipe(
      Layer.provide(QueueDispatchLayer),
      Layer.provide(MemoryScheduleStore),
      Layer.provideMerge(Queue.memory())
    );
    const jobs = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* Queue;
          const scheduler = yield* Scheduler;
          yield* queue.register("sync", (context) =>
            Effect.succeed<RunOutcome>(
              context.resolutions.has("ok")
                ? { kind: "complete", output: "synced" }
                : {
                    kind: "suspended",
                    suspension: {
                      key: "ok",
                      kind: "human",
                      reason: "confirm",
                      request: null,
                    },
                  }
            )
          );
          yield* scheduler.register({
            cadence: every(1000),
            id: "sync",
            target,
          });
          yield* TestClock.adjust(2000);
          const [suspension] = yield* queue.listSuspensions({
            state: "pending",
          });
          if (suspension !== undefined) {
            yield* queue.resolveSuspension(suspension.id, true);
          }
          yield* TestClock.adjust(1000);
          return yield* queue.listJobs();
        })
      ).pipe(Effect.provide(layer), Effect.provide(TestClock.layer()))
    );
    expect(
      jobs.map((job) => [job.policy.idempotencyKey, job.state.kind])
    ).toEqual([
      ["sync:1000", "complete"],
      ["sync:3000", "suspended"],
    ]);
  });
});

describe("dispatch through a queue", () => {
  it("reports a job id the queue never issued and settles a job the queue no longer has as cancelled at the clock's time", async () => {
    const store = await memoryStore();
    const queueStore = await run(makeMemoryQueueStore);
    const dispatch = statelessQueueDispatch(queueStore);
    for (const [id, jobId] of [
      ["foreign", "job:elsewhere"],
      ["vanished", "jb-vanished"],
    ] as const) {
      await run(
        registerSchedule(
          store,
          { cadence: every(10_000), id, target },
          { now: 0 }
        )
      );
      await run(
        store.commit({
          cursors: [{ activeJobId: jobId, nextDueAt: 10_000, scheduleId: id }],
          occurrences: [
            {
              id: `${id}:0`,
              scheduledFor: 0,
              scheduleId: id,
              state: { dispatchedAt: 0, jobId, kind: "dispatched" },
            },
          ],
        })
      );
    }
    const result = await run(
      evaluateDueSchedules({ dispatch, now: 500, store }).pipe(
        Effect.provide(TestClock.layer())
      )
    );
    expect(
      result.errors.map((failure) => [failure.scheduleId, failure.error._tag])
    ).toEqual([["foreign", "DispatchError"]]);
    expect((await run(store.getOccurrence("vanished:0")))?.state).toEqual({
      jobId: "jb-vanished",
      kind: "settled",
      outcome: "cancelled",
      settledAt: 0,
    });
  });
});

describe("failures a caller sees", () => {
  it("releases the stale claim a crash left on an earlier occurrence so the next one can run", async () => {
    const store = await memoryStore();
    const dispatch = await run(fakeDispatch);
    await run(
      registerSchedule(
        store,
        { cadence: every(1000), id: "sync", target },
        { now: 0 }
      )
    );
    await run(
      store.claim(
        claimedBy({ instanceId: "crashed", pid: 0, started: "0" }, "sync", 1000)
      )
    );
    const result = await run(
      evaluateDueSchedules({
        claimTtlMs: 500,
        dispatch: dispatch.service,
        now: 2000,
        store,
      })
    );
    expect(result.decided.map((o) => [o.id, o.state.kind])).toEqual([
      ["sync:1000", "skipped"],
      ["sync:2000", "dispatched"],
    ]);
    expect((await run(store.getOccurrence("sync:1000")))?.state).toMatchObject({
      kind: "skipped",
      reason: "misfire",
    });
  });

  it("keeps no record of a job it submitted when a competing write removed the schedule before the save", async () => {
    const inner = await memoryStore();
    const dispatch = await run(fakeDispatch);
    await run(
      registerSchedule(
        inner,
        { cadence: every(1000), id: "gone", target },
        { now: 0 }
      )
    );
    const store = intercepting(inner, (write) =>
      (write.occurrences?.length ?? 0) > 0
        ? unregisterSchedule(inner, "gone", { now: 1000 })
        : undefined
    );
    const result = await run(
      evaluateDueSchedules({ dispatch: dispatch.service, now: 1000, store })
    );
    expect(result).toEqual({ decided: [], errors: [], soonest: undefined });
    expect(keys(await run(Ref.get(dispatch.submitted)))).toEqual(["gone:1000"]);
    expect(await run(inner.listOccurrences())).toEqual([]);
  });

  it("reports a manual trigger whose schedule a competing write removed", async () => {
    const inner = await memoryStore();
    const dispatch = await run(fakeDispatch);
    await run(
      registerSchedule(
        inner,
        { cadence: every(60_000), id: "gone", target },
        { now: 0 }
      )
    );
    const store = intercepting(inner, (write) =>
      (write.occurrences?.length ?? 0) > 0
        ? unregisterSchedule(inner, "gone", { now: 1000 })
        : undefined
    );
    const failure = await run(
      Effect.flip(
        triggerScheduleNow(store, dispatch.service, "gone", { now: 1000 })
      )
    );
    expect(failure._tag).toBe("ScheduleNotFoundError");
  });
});
