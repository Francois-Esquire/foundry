import { closeInstance, openInstance } from "@foundry/lib/instance-identity";
import { thisProcess } from "@foundry/lib/node/process-identity";
import { Queue, type RunOutcome } from "@foundry/queue";
import { makeMemoryQueueStore } from "@foundry/queue/store/memory";
import {
  type Cadence,
  CursorConflictError,
  DEFAULT_CLAIM_TTL_MS,
  DispatchError,
  dueOccurrences,
  evaluateDueSchedules,
  nextDue,
  type Occurrence,
  pauseSchedule,
  recordSettlement,
  registerSchedule,
  type ScheduleDispatchService,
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
import { makeSqliteScheduleStore } from "@foundry/scheduling/store/sqlite";
import {
  Deferred,
  Effect,
  Fiber,
  Layer,
  Ref,
  TestClock,
  TestContext,
} from "effect";
import { describe, expect, it } from "vitest";
import {
  dueSchedules,
  fakeDispatch,
  inTestContext,
  keys,
  soonestDue,
  startScheduler,
  target,
} from "./helpers/scheduler";
import { libsqlDatabases } from "./helpers/sqlite";

const sqlite = libsqlDatabases("memory");

const stores: readonly (readonly [
  string,
  () => Promise<ScheduleStoreService>,
])[] = [
  ["memory", () => Effect.runPromise(makeMemoryScheduleStore)],
  [
    "sqlite",
    async () =>
      makeSqliteScheduleStore({
        database: await sqlite.open(),
        scope: "behavior",
      }),
  ],
];

const every = (everyMs: number) => ({ everyMs, kind: "interval" }) as const;

const once = (at: number) => ({ at, kind: "once" }) as const;

const delay = {
  afterSettleMs: 1000,
  initialDelayMs: 500,
  kind: "delay",
} as const;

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
        Effect.zipRight(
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

const recording = (inner: ScheduleStoreService) => {
  const events: string[][] = [];
  const store: ScheduleStoreService = {
    ...inner,
    commit: (write) =>
      Effect.tap(inner.commit(write), () =>
        Effect.sync(() => {
          if ((write.events ?? []).length > 0) {
            events.push((write.events ?? []).map((event) => event.type));
          }
        })
      ),
  };
  return { events, store };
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

  it("leaves a foreign owner's claim alone under the portable defaults", async () => {
    const submitted = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const dispatch = yield* fakeDispatch;
        const scheduler = yield* startScheduler(store, dispatch.layer);
        yield* scheduler.register({
          cadence: once(1000),
          id: "launch",
          target,
        });
        yield* store.claim(
          claimedBy({ pid: 999_999, started: "foreign" }, "launch", 1000)
        );
        yield* TestClock.adjust(1000);
        return yield* Ref.get(dispatch.submitted);
      })
    );
    expect(submitted).toEqual([]);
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
        const one = yield* Effect.fork(slow.triggerNow("solo"));
        yield* Deferred.await(claiming);
        yield* TestClock.adjust(10);
        const other = yield* Effect.fork(fast.triggerNow("solo"));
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
        const pause = yield* Effect.fork(pausing.pause("sync"));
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
      ).pipe(Effect.provide(layer), Effect.provide(TestContext.TestContext))
    );
    expect(
      jobs.map((job) => [job.policy.idempotencyKey, job.state.kind])
    ).toEqual([
      ["sync:1000", "complete"],
      ["sync:3000", "suspended"],
    ]);
  });
});

describe("delay cadences", () => {
  it("dispatch after the initial delay, then once per settle plus the delay, from the job's own settle time", async () => {
    const result = await inTestContext(
      Effect.gen(function* () {
        const dispatch = yield* fakeDispatch;
        const scheduler = yield* startScheduler(
          yield* makeMemoryScheduleStore,
          dispatch.layer,
          { settlePollMs: 500 }
        );
        yield* scheduler.register({ cadence: delay, id: "poll", target });
        yield* TestClock.adjust(500);
        const whileOpen = yield* scheduler.cursor("poll");
        yield* TestClock.adjust(5000);
        yield* dispatch.settle("job:poll:500", "complete", 5200);
        yield* TestClock.adjust(500);
        const afterSettle = yield* scheduler.cursor("poll");
        yield* TestClock.adjust(200);
        return {
          afterSettle,
          dispatched: scheduledTimes(yield* Ref.get(dispatch.submitted)),
          whileOpen,
        };
      })
    );
    expect(result.whileOpen).toMatchObject({
      activeJobId: "job:poll:500",
      nextDueAt: null,
    });
    expect(result.afterSettle).toMatchObject({
      lastSettledAt: 5200,
      nextDueAt: 6200,
    });
    expect(result.dispatched).toEqual([500, 6200]);
  });

  it("dispatch once after a long pause, and a failed dispatch stays due and retries with growing backoff", async () => {
    const result = await inTestContext(
      Effect.gen(function* () {
        const dispatch = yield* fakeDispatch;
        const scheduler = yield* startScheduler(
          yield* makeMemoryScheduleStore,
          dispatch.layer,
          { retryDelayMs: 100, settlePollMs: 50, syncIntervalMs: 50 }
        );
        yield* scheduler.register({
          cadence: delay,
          id: "poll",
          state: "paused",
          target,
        });
        yield* TestClock.adjust(10_000);
        yield* Ref.set(dispatch.failNext, 3);
        yield* scheduler.resume("poll");
        yield* TestClock.adjust(0);
        yield* TestClock.adjust(100 + 200 + 399);
        const stillDue = yield* scheduler.cursor("poll");
        const beforeBackoffEnds = (yield* Ref.get(dispatch.submitted)).length;
        yield* TestClock.adjust(1);
        return {
          beforeBackoffEnds,
          dispatched: scheduledTimes(yield* Ref.get(dispatch.submitted)),
          stillDue: stillDue?.nextDueAt,
        };
      })
    );
    expect(result).toEqual({
      beforeBackoffEnds: 0,
      dispatched: [500],
      stillDue: 500,
    });
  });

  it("keep the advanced cursor of a peer that dispatched and settled while another lost the claim", async () => {
    const result = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const dispatch = yield* fakeDispatch;
        const gate = yield* Deferred.make<void>();
        const late = yield* startScheduler(
          {
            ...store,
            claim: (occurrence, replacing, exclusive) =>
              Effect.zipRight(
                Deferred.await(gate),
                store.claim(occurrence, replacing, exclusive)
              ),
          },
          dispatch.layer,
          { settlePollMs: 100 }
        );
        yield* late.register({ cadence: delay, id: "poll", target });
        yield* TestClock.adjust(500);
        yield* startScheduler(store, dispatch.layer, { settlePollMs: 100 });
        yield* TestClock.adjust(0);
        yield* dispatch.settle("job:poll:500", "complete", 600);
        yield* TestClock.adjust(100);
        yield* Deferred.succeed(gate, undefined);
        yield* TestClock.adjust(0);
        const afterLoss = yield* store.getCursor("poll");
        yield* TestClock.adjust(1000);
        return {
          afterLoss,
          dispatched: scheduledTimes(yield* Ref.get(dispatch.submitted)),
        };
      })
    );
    expect(result.afterLoss).toMatchObject({
      lastSettledAt: 600,
      nextDueAt: 1600,
    });
    expect(result.dispatched).toEqual([500, 1600]);
  });

  it("start one delay after registering without an initial delay, and dispatch a due delay alone however late", async () => {
    const store = await memoryStore();
    await run(
      registerSchedule(
        store,
        { cadence: { afterSettleMs: 1000, kind: "delay" }, id: "poll", target },
        { now: 0 }
      )
    );
    expect((await run(store.getCursor("poll")))?.nextDueAt).toBe(1000);
    expect(dueOccurrences(delay, 500, 1_000_000, "run-once")).toEqual({
      nextDueAt: null,
      skipped: [],
      toDispatch: 500,
    });
  });
});

describe("calendar edges", () => {
  it("catches a minute cron down for a year up to its latest due time and keeps the last hundred misses", () => {
    const due = dueOccurrences(
      { expression: "* * * * *", kind: "cron", timezone: "UTC" },
      Date.parse("2025-01-01T00:00:00.000Z"),
      Date.parse("2026-01-01T00:00:30.000Z"),
      "run-once"
    );
    expect(due.toDispatch).toBe(Date.parse("2026-01-01T00:00:00.000Z"));
    expect(due.nextDueAt).toBe(Date.parse("2026-01-01T00:01:00.000Z"));
    expect(due.skipped).toHaveLength(100);
    expect(due.skipped.at(-1)).toBe(Date.parse("2025-12-31T23:59:00.000Z"));
  });

  it("keeps a wall-clock time across a daylight saving change and skips months without the day", () => {
    const morning: Cadence = {
      hour: 9,
      kind: "calendar",
      minute: 30,
      timezone: "America/New_York",
    };
    const monthEnd: Cadence = {
      expression: "0 12 31 * *",
      kind: "cron",
      timezone: "UTC",
    };
    expect(nextDue(morning, Date.parse("2026-03-07T00:00:00.000Z"))).toBe(
      Date.parse("2026-03-07T14:30:00.000Z")
    );
    expect(nextDue(morning, Date.parse("2026-03-07T15:00:00.000Z"))).toBe(
      Date.parse("2026-03-08T13:30:00.000Z")
    );
    expect(nextDue(monthEnd, Date.parse("2026-04-01T00:00:00.000Z"))).toBe(
      Date.parse("2026-05-31T12:00:00.000Z")
    );
  });
});

describe("stateless evaluation", () => {
  it("does not steal a live claim, isolates one schedule's failure, and recovers an old lease by claim age", async () => {
    const result = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const queueStore = yield* makeMemoryQueueStore;
        const base = statelessQueueDispatch(queueStore);
        const submitting = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let goodSubmits = 0;
        const blocking: ScheduleDispatchService = {
          ...base,
          submit: (request) =>
            Effect.gen(function* () {
              if (request.scheduleId === "good") {
                goodSubmits += 1;
                if (goodSubmits === 1) {
                  yield* Deferred.succeed(submitting, undefined);
                  yield* Deferred.await(release);
                }
              }
              return yield* base.submit(request);
            }),
        };
        yield* registerSchedule(
          store,
          {
            cadence: every(1000),
            id: "bad",
            target: {
              handler: { name: "bad" },
              input: null,
              policy: { retry: { maxAttempts: 0 } },
            },
          },
          { now: 0 }
        );
        yield* registerSchedule(
          store,
          { cadence: every(1000), id: "good", target },
          { now: 0 }
        );
        const firstFiber = yield* Effect.fork(
          evaluateDueSchedules({ dispatch: blocking, now: 1000, store })
        );
        yield* Deferred.await(submitting);
        const second = yield* evaluateDueSchedules({
          dispatch: blocking,
          now: 2000,
          store,
        });
        yield* Deferred.succeed(release, undefined);
        const first = yield* Fiber.join(firstFiber);

        yield* registerSchedule(
          store,
          { cadence: once(5000), id: "stale", target },
          { now: 0 }
        );
        yield* store.claim(
          claimedBy(
            { instanceId: "dead-isolate", pid: 0, started: "other" },
            "stale",
            5000,
            5000
          )
        );
        const recovered = yield* evaluateDueSchedules({
          claimTtlMs: 1000,
          dispatch: base,
          now: 7000,
          store,
        });
        return { first, goodSubmits, recovered, second };
      })
    );
    expect(result.first.errors.map((error) => error.scheduleId)).toEqual([
      "bad",
    ]);
    expect(
      result.first.decided.map((o) => [o.scheduleId, o.state.kind])
    ).toEqual([["good", "dispatched"]]);
    expect(result.goodSubmits).toBe(1);
    expect(
      result.second.decided.find((o) => o.scheduleId === "good")?.state
    ).toMatchObject({ kind: "skipped", reason: "already-claimed" });
    expect(
      result.recovered.decided.find((o) => o.scheduleId === "stale")?.state.kind
    ).toBe("dispatched");
  });

  it("recovers a claim past the default lease but never one whose explicit lease is still running", async () => {
    const store = await memoryStore();
    const dispatch = await run(fakeDispatch);
    const evaluate = (now: number) =>
      run(evaluateDueSchedules({ dispatch: dispatch.service, now, store }));
    const dead = { instanceId: "dead-isolate", pid: 0, started: "0" };
    for (const id of ["expired", "long"]) {
      await run(
        registerSchedule(store, { cadence: once(1000), id, target }, { now: 0 })
      );
    }
    await run(
      store.claim(
        claimedBy(dead, "expired", 1000, 1000, 1000 + DEFAULT_CLAIM_TTL_MS),
        undefined,
        true
      )
    );
    await run(
      store.claim(
        claimedBy(dead, "long", 1000, 1000, 1000 + 300_000),
        undefined,
        true
      )
    );
    const early = await evaluate(1000 + DEFAULT_CLAIM_TTL_MS + 1);
    const late = await evaluate(1000 + 300_000);
    expect(early.decided.map((o) => [o.id, o.state.kind])).toEqual([
      ["expired:1000", "dispatched"],
      ["long:1000", "skipped"],
    ]);
    expect(late.decided.map((o) => [o.id, o.state.kind])).toEqual([
      ["long:1000", "dispatched"],
    ]);
    expect(keys(await run(Ref.get(dispatch.submitted)))).toEqual([
      "expired:1000",
      "long:1000",
    ]);
  });

  it("keeps the remaining active job when one of two overlapping jobs settles", async () => {
    const store = await memoryStore();
    const dispatch = await run(fakeDispatch);
    await run(
      registerSchedule(
        store,
        { cadence: every(1000), id: "allow", overlap: "allow", target },
        { now: 0 }
      )
    );
    for (const now of [1000, 2000]) {
      await run(
        evaluateDueSchedules({ dispatch: dispatch.service, now, store })
      );
    }
    await run(recordSettlement(store, "allow:2000", "complete", { now: 2500 }));
    const afterLatest = await run(store.getCursor("allow"));
    await run(recordSettlement(store, "allow:1000", "complete", { now: 2600 }));
    const afterAll = await run(store.getCursor("allow"));
    expect(afterLatest?.activeJobId).toBe("job:allow:1000");
    expect(afterAll?.activeJobId).toBeUndefined();
    expect(afterAll?.lastSettledAt).toBe(2600);
  });
});

describe.each(stores)("indexed due work on the %s store", (_, open) => {
  it("is not starved or pinned by paused schedules", async () => {
    const store = await open();
    const dispatch = await run(fakeDispatch);
    for (const index of Array.from({ length: 15 }, (__, i) => i)) {
      await run(
        registerSchedule(
          store,
          {
            cadence: every(100),
            id: `paused-${index}`,
            state: "paused",
            target,
          },
          { now: index * 10 }
        )
      );
    }
    await run(
      registerSchedule(
        store,
        { cadence: every(1000), id: "active", target },
        { now: 1000 }
      )
    );
    const before = await run(soonestDue(store));
    const evaluated = await run(
      evaluateDueSchedules({ dispatch: dispatch.service, now: 2000, store })
    );
    expect(before).toBe(2000);
    expect(evaluated.decided.map((o) => [o.scheduleId, o.state.kind])).toEqual([
      ["active", "dispatched"],
    ]);
    expect(await run(soonestDue(store))).toBe(3000);
  });

  it("still lists a paused schedule with an open job so its settlement is seen", async () => {
    const store = await open();
    const dispatch = await run(fakeDispatch);
    await run(
      registerSchedule(
        store,
        { cadence: every(1000), id: "paused-open", target },
        { now: 0 }
      )
    );
    await run(
      evaluateDueSchedules({ dispatch: dispatch.service, now: 1000, store })
    );
    await run(pauseSchedule(store, "paused-open", { now: 1200 }));
    const whilePaused = await run(dueSchedules(store, 1500));
    await run(dispatch.settle("job:paused-open:1000", "complete", 1800));
    const settled = await run(
      evaluateDueSchedules({ dispatch: dispatch.service, now: 2500, store })
    );
    expect(whilePaused?.map((schedule) => schedule.id)).toEqual([
      "paused-open",
    ]);
    expect(settled.decided).toEqual([]);
    expect(await run(store.getCursor("paused-open"))).toEqual({
      lastScheduledFor: 1000,
      lastSettledAt: 1800,
      nextDueAt: 2000,
      scheduleId: "paused-open",
    });
    expect(await run(dueSchedules(store, 3000))).toEqual([]);
  });

  it("never reports a past alarm after a failed dispatch, and falls back to the listing without nextDueAt", async () => {
    const store = await open();
    const failing: ScheduleDispatchService = {
      cancel: () => Effect.void,
      status: () => Effect.succeed({ kind: "open" }),
      submit: () => Effect.fail(new DispatchError({ cause: "boom" })),
    };
    await run(
      registerSchedule(
        store,
        { cadence: every(1000), id: "due-past", target },
        { now: 0 }
      )
    );
    const failed = await run(
      evaluateDueSchedules({
        dispatch: failing,
        now: 5000,
        settlePollMs: 5000,
        store,
      })
    );
    const { nextDueAt: _omitted, ...listingOnly } = store;
    await run(
      registerSchedule(
        listingOnly,
        { cadence: every(20_000), id: "future", target },
        { now: 0 }
      )
    );
    const dispatch = await run(fakeDispatch);
    const partial = await run(
      evaluateDueSchedules({
        dispatch: dispatch.service,
        now: 500,
        store: listingOnly,
      })
    );
    expect(failed.errors.map((failure) => failure.error._tag)).toEqual([
      "DispatchError",
    ]);
    expect(failed.soonest).toBe(10_000);
    expect(partial.soonest).toBe(1000);
  });
});

describe("a write that conflicts mid-evaluation", () => {
  it("is retried without dispatching twice, keeping the claimed and dispatched events", async () => {
    const inner = await memoryStore();
    const { events, store: recorded } = recording(inner);
    const dispatch = await run(fakeDispatch);
    await run(
      registerSchedule(
        inner,
        { cadence: every(1000), id: "retry", target },
        { now: 0 }
      )
    );
    const store = intercepting(recorded, (write) =>
      (write.occurrences?.length ?? 0) > 0 ? Effect.void : undefined
    );
    const result = await run(
      evaluateDueSchedules({ dispatch: dispatch.service, now: 1000, store })
    );
    expect(result.decided.map((o) => o.state.kind)).toEqual(["dispatched"]);
    expect(keys(await run(Ref.get(dispatch.submitted)))).toEqual([
      "retry:1000",
    ]);
    expect(events).toEqual([["occurrence.claimed", "occurrence.dispatched"]]);
  });

  it("reloads a schedule paused by the competing write and dispatches nothing", async () => {
    const inner = await memoryStore();
    const dispatch = await run(fakeDispatch);
    await run(
      registerSchedule(
        inner,
        { cadence: every(1000), id: "paused", misfire: "skip", target },
        { now: 0 }
      )
    );
    const store = intercepting(inner, (write) =>
      (write.occurrences?.length ?? 0) > 0
        ? pauseSchedule(inner, "paused", { now: 1000 })
        : undefined
    );
    const result = await run(
      evaluateDueSchedules({ dispatch: dispatch.service, now: 2500, store })
    );
    expect(result.decided).toEqual([]);
    expect((await run(inner.getCursor("paused")))?.nextDueAt).toBe(1000);
    expect(await run(Ref.get(dispatch.submitted))).toEqual([]);
  });

  it("keeps an accepted dispatch when the schedule is paused before it is saved", async () => {
    const inner = await memoryStore();
    const dispatch = await run(fakeDispatch);
    await run(
      registerSchedule(
        inner,
        { cadence: every(1000), id: "accepted", target },
        { now: 0 }
      )
    );
    const store = intercepting(inner, (write) =>
      (write.occurrences ?? []).some((o) => o.state.kind === "dispatched")
        ? pauseSchedule(inner, "accepted", { now: 1000 })
        : undefined
    );
    await run(
      evaluateDueSchedules({ dispatch: dispatch.service, now: 1000, store })
    );
    expect(keys(await run(Ref.get(dispatch.submitted)))).toEqual([
      "accepted:1000",
    ]);
    expect((await run(inner.getOccurrence("accepted:1000")))?.state.kind).toBe(
      "dispatched"
    );
    expect((await run(inner.getCursor("accepted")))?.activeJobId).toBe(
      "job:accepted:1000"
    );
    expect(
      (await run(dueSchedules(inner, 1500)))?.map((schedule) => schedule.id)
    ).toEqual(["accepted"]);
  });

  it("does not overwrite an occurrence that settled before the retry", async () => {
    const inner = await memoryStore();
    const { events, store: recorded } = recording(inner);
    const dispatch = await run(fakeDispatch);
    await run(
      registerSchedule(
        inner,
        { cadence: every(1000), id: "settled", target },
        { now: 0 }
      )
    );
    const settled: Occurrence = {
      id: "settled:1000",
      scheduledFor: 1000,
      scheduleId: "settled",
      state: {
        jobId: "job:settled:1000",
        kind: "settled",
        outcome: "complete",
        settledAt: 1050,
      },
    };
    const store = intercepting(recorded, (write) =>
      (write.occurrences ?? []).some((o) => o.state.kind === "dispatched")
        ? inner.commit({ occurrences: [settled] })
        : undefined
    );
    await run(
      evaluateDueSchedules({ dispatch: dispatch.service, now: 1000, store })
    );
    expect(keys(await run(Ref.get(dispatch.submitted)))).toEqual([
      "settled:1000",
    ]);
    expect(await run(inner.getOccurrence("settled:1000"))).toEqual(settled);
    expect(await run(inner.getCursor("settled"))).toEqual({
      lastScheduledFor: 1000,
      nextDueAt: 2000,
      scheduleId: "settled",
    });
    expect(events).toEqual([]);
  });

  it("keeps a concurrent cursor change when a cadence is re-registered", async () => {
    const inner = await memoryStore();
    await run(
      registerSchedule(
        inner,
        { cadence: every(1000), id: "cadence", target },
        { now: 0 }
      )
    );
    let raced = false;
    const store: ScheduleStoreService = {
      ...inner,
      commit: (write) => {
        if (raced || (write.expectedCursors?.length ?? 0) === 0) {
          return inner.commit(write);
        }
        raced = true;
        return Effect.flatMap(inner.getCursor("cadence"), (current) =>
          Effect.zipRight(
            inner.commit({
              cursors: [
                {
                  activeJobId: "jb-concurrent",
                  lastSettledAt: 900,
                  nextDueAt: current?.nextDueAt ?? null,
                  scheduleId: "cadence",
                },
              ],
            }),
            inner.commit(write)
          )
        );
      },
    };
    await run(
      registerSchedule(
        store,
        { cadence: every(5000), id: "cadence", target },
        { now: 1000 }
      )
    );
    expect(raced).toBe(true);
    expect(await run(inner.getCursor("cadence"))).toEqual({
      activeJobId: "jb-concurrent",
      lastSettledAt: 900,
      nextDueAt: 6000,
      scheduleId: "cadence",
    });
  });

  it("retries a settlement when a delay cadence changes underneath it", async () => {
    const inner = await memoryStore();
    const dispatch = await run(fakeDispatch);
    await run(
      registerSchedule(
        inner,
        { cadence: { afterSettleMs: 5000, kind: "delay" }, id: "race", target },
        { now: 0 }
      )
    );
    await run(
      evaluateDueSchedules({
        dispatch: dispatch.service,
        now: 5000,
        store: inner,
      })
    );
    let raced = false;
    const store: ScheduleStoreService = {
      ...inner,
      commit: (write) => {
        if (raced || (write.expectedSchedules?.length ?? 0) === 0) {
          return inner.commit(write);
        }
        raced = true;
        return Effect.flatMap(inner.getSchedule("race"), (current) =>
          current === undefined
            ? inner.commit(write)
            : Effect.zipRight(
                inner.commit({
                  schedules: [
                    {
                      ...current,
                      cadence: { afterSettleMs: 10_000, kind: "delay" },
                    },
                  ],
                }),
                inner.commit(write)
              )
        );
      },
    };
    const settled = await run(
      recordSettlement(store, "race:5000", "complete", { settledAt: 6000 })
    );
    expect(raced).toBe(true);
    expect(settled?.state.kind).toBe("settled");
    expect((await run(inner.getCursor("race")))?.nextDueAt).toBe(16_000);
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
        Effect.provide(TestContext.TestContext)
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
