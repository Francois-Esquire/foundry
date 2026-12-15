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
  type SchedulerOwner,
} from "@foundry/scheduling";
import { statelessQueueDispatch } from "@foundry/scheduling/queue";
import type {
  ScheduleStoreService,
  ScheduleWrite,
} from "@foundry/scheduling/store";
import { makeMemoryScheduleStore } from "@foundry/scheduling/store/memory";
import { makeSqliteScheduleStore } from "@foundry/scheduling/store/sqlite";
import { Deferred, Effect, Fiber, Ref } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
  dueSchedules,
  fakeDispatch,
  inTestContext,
  keys,
  soonestDue,
  startScheduler,
  target,
} from "../helpers/scheduler";
import { libsqlDatabases } from "../helpers/sqlite";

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
              Effect.andThen(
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

  it("rejects impossible dates, 6-field crons, and timestamps, while handling @daily and out-of-range dates safely", async () => {
    const store = await memoryStore();
    for (const expression of [
      "0 0 31 2 *",
      "0 0 31 4 *",
      "* * * * * *",
      "0 * * * * *",
      "2030-01-01T00:00:00Z",
    ]) {
      const failure = await run(
        Effect.flip(
          registerSchedule(
            store,
            {
              cadence: { expression, kind: "cron", timezone: "UTC" },
              id: `bad-${expression}`,
              target,
            },
            { now: 0 }
          )
        )
      );
      expect(failure._tag, expression).toBe("InvalidCadenceError");
    }
    const daily = await run(
      registerSchedule(
        store,
        {
          cadence: { expression: "@daily", kind: "cron", timezone: "UTC" },
          id: "daily-nickname",
          target,
        },
        { now: 0 }
      )
    );
    expect(daily.id).toBe("daily-nickname");
    expect(
      nextDue({ expression: "0 9 * * *", kind: "cron", timezone: "UTC" }, 1e16)
    ).toBeNull();
  });

  it("computes exact latest due time in O(101) steps for a dense persisted 6-field cron over a long outage", () => {
    const due = dueOccurrences(
      { expression: "* * * 1-10 1 *", kind: "cron", timezone: "UTC" },
      Date.parse("2025-01-01T00:00:00.000Z"),
      Date.parse("2025-12-31T00:00:00.000Z"),
      "run-once"
    );
    expect(due.toDispatch).toBe(Date.parse("2025-01-10T23:59:59.000Z"));
    expect(due.skipped).toHaveLength(100);
    expect(due.skipped.at(-1)).toBe(Date.parse("2025-01-10T23:59:58.000Z"));
    expect(due.nextDueAt).toBe(Date.parse("2026-01-01T00:00:00.000Z"));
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
        const firstFiber = yield* Effect.forkChild(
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
    expect((await run(inner.getCursor("accepted")))?.nextDueAt).toBe(2000);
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
          Effect.andThen(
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
            : Effect.andThen(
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
