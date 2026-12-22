import { thisProcess } from "@foundry/lib/node/process-identity";
import { claimRun, Queue, type RunOutcome, settleRun } from "@foundry/queue";
import { makeMemoryQueueStore } from "@foundry/queue/store/memory";
import {
  type Cadence,
  type DispatchRequest,
  dueOccurrences,
  durationMs,
  evaluateDueSchedules,
  nextDue,
  type Occurrence,
  type OccurrenceId,
  parseEvery,
  pauseSchedule,
  recordSettlement,
  registerSchedule,
  resumeSchedule,
  ScheduleDispatch,
  type ScheduleError,
  type ScheduleEvent,
  Scheduler,
  triggerScheduleNow,
  unregisterSchedule,
  validateCadence,
} from "@foundry/scheduling";
import { createSchedulerClient } from "@foundry/scheduling/client";
import {
  createNodeSchedulerClient,
  nodeSchedulerLayer,
} from "@foundry/scheduling/node";
import {
  QueueDispatchLayer,
  statelessQueueDispatch,
} from "@foundry/scheduling/queue";
import {
  ScheduleStore,
  type ScheduleStoreService,
} from "@foundry/scheduling/store";
import {
  MemoryScheduleStore,
  makeMemoryScheduleStore,
} from "@foundry/scheduling/store/memory";
import {
  makeSqliteScheduleStore,
  SqliteScheduleStore,
} from "@foundry/scheduling/store/sqlite";
import { describeScheduleStore } from "@foundry/scheduling/testing";
import {
  Context,
  Deferred,
  Effect,
  Exit,
  Layer,
  Ref,
  Result,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
  dueSchedules,
  fakeDispatch,
  inTestContext,
  soonestDue,
  startScheduler,
  target,
} from "./helpers/scheduler";
import { libsqlDatabases } from "./helpers/sqlite";

const sqlite = libsqlDatabases("memory");
const files = libsqlDatabases("file");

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
        scope: "scheduling",
      }),
  ],
];

const every = (everyMs: number) => ({ everyMs, kind: "interval" }) as const;

const FRIDAY_REPORT = Date.parse("1970-01-02T14:30:00.000Z");
const MONDAY = Date.parse("1970-01-05T15:00:00.000Z");
const MONDAY_REPORT = Date.parse("1970-01-05T14:30:00.000Z");
const NEXT_FRIDAY_REPORT = Date.parse("1970-01-09T14:30:00.000Z");
const QUARTER_FIRST = Date.parse("1970-01-01T00:15:00.000Z");
const QUARTER = 15 * 60_000;

const inOrder = (requests: readonly DispatchRequest[]) =>
  [...requests]
    .sort(
      (one, other) =>
        one.scheduledFor - other.scheduledFor ||
        one.idempotencyKey.localeCompare(other.idempotencyKey)
    )
    .map((request) => request.idempotencyKey);

const sortedIds = (schedules: readonly { readonly id: string }[]) =>
  schedules.map((schedule) => schedule.id).sort();

describe.each(stores)("a fleet of schedules on the %s store", (_, open) => {
  it("is registered, run, reshaped, carried over a restart, and removed", async () => {
    const store = await open();
    await inTestContext(
      Effect.gen(function* () {
        const dispatch = yield* fakeDispatch;
        let counter = 0;
        const options = {
          maxOccurrencesPerSchedule: 3,
          nextEventId: () => {
            counter += 1;
            return `ev-${counter}`;
          },
          settlePollMs: 250,
        };
        const seen = yield* Ref.make<readonly ScheduleEvent[]>([]);
        const lastRemoval = yield* Deferred.make<void>();

        yield* Effect.scoped(
          Effect.gen(function* () {
            const scheduler = yield* startScheduler(
              store,
              dispatch.layer,
              options
            );
            const events = yield* scheduler.subscribe;
            yield* Effect.forkScoped(
              Stream.runForEach(events, (event) =>
                Effect.andThen(
                  Ref.update(seen, (all) => [...all, event]),
                  event.type === "schedule.removed" &&
                    event.scheduleId === "launch"
                    ? Deferred.succeed(lastRemoval, undefined)
                    : Effect.void
                )
              )
            );

            yield* scheduler.register({
              cadence: every(1000),
              id: "heartbeat",
              overlap: "allow",
              target,
            });
            const sync = yield* scheduler.register({
              cadence: every(1000),
              id: "sync",
              target,
            });
            yield* scheduler.register({
              cadence: every(1000),
              id: "replace",
              overlap: "cancel-previous",
              target,
            });
            yield* scheduler.register({
              cadence: { at: 2500, kind: "once" },
              id: "launch",
              target,
            });
            yield* scheduler.register({
              cadence: {
                afterSettleMs: 1000,
                initialDelayMs: 500,
                kind: "delay",
              },
              id: "poll",
              target,
            });
            yield* scheduler.register({
              cadence: {
                hour: 9,
                kind: "calendar",
                minute: 30,
                timezone: "America/New_York",
                weekdays: ["mon", "fri"],
              },
              id: "report",
              target,
            });
            yield* scheduler.register({
              cadence: {
                expression: "*/15 * * * *",
                kind: "cron",
                timezone: "UTC",
              },
              id: "quarter",
              target,
            });
            yield* scheduler.register({
              cadence: every(1000),
              id: "strict",
              misfire: "skip",
              state: "paused",
              target,
            });
            yield* scheduler.register({
              cadence: every(1000),
              id: "dormant",
              state: "paused",
              target,
            });

            expect(sync, "defaults filled in").toEqual({
              cadence: every(1000),
              createdAt: 0,
              id: "sync",
              misfire: "run-once",
              overlap: "skip",
              state: "active",
              target,
            });
            expect(sortedIds(yield* scheduler.list), "all listed").toEqual([
              "dormant",
              "heartbeat",
              "launch",
              "poll",
              "quarter",
              "replace",
              "report",
              "strict",
              "sync",
            ]);
            expect(yield* scheduler.get("sync"), "read back").toEqual(sync);
            const firstDue = yield* Effect.forEach(
              ["heartbeat", "launch", "poll", "report", "quarter", "strict"],
              (id) =>
                Effect.map(scheduler.cursor(id), (cursor) => cursor?.nextDueAt)
            );
            expect(firstDue, "first due times").toEqual([
              1000,
              2500,
              500,
              FRIDAY_REPORT,
              QUARTER_FIRST,
              1000,
            ]);
            expect(yield* scheduler.tickWithNext, "nothing due yet").toEqual({
              decided: [],
              soonest: 500,
            });

            yield* TestClock.adjust(1500);
            expect(
              inOrder(yield* Ref.get(dispatch.submitted)),
              "first second"
            ).toEqual([
              "poll:500",
              "heartbeat:1000",
              "replace:1000",
              "sync:1000",
            ]);
            expect(yield* scheduler.cursor("poll"), "delay waits").toEqual({
              activeJobId: "job:poll:500",
              lastScheduledFor: 500,
              nextDueAt: null,
              scheduleId: "poll",
            });

            yield* dispatch.settle("job:sync:1000", "complete");
            yield* dispatch.settle("job:poll:500", "complete", 1200);
            yield* TestClock.adjust(1500);
            expect(
              inOrder(yield* Ref.get(dispatch.submitted)),
              "three seconds"
            ).toEqual([
              "poll:500",
              "heartbeat:1000",
              "replace:1000",
              "sync:1000",
              "heartbeat:2000",
              "replace:2000",
              "sync:2000",
              "poll:2200",
              "launch:2500",
              "heartbeat:3000",
              "replace:3000",
            ]);
            expect(
              yield* Ref.get(dispatch.cancelled),
              "superseded jobs"
            ).toEqual(["job:replace:1000", "job:replace:2000"]);
            expect(
              yield* scheduler.latestOccurrence("sync"),
              "overlap skipped"
            ).toEqual({
              id: "sync:3000",
              scheduledFor: 3000,
              scheduleId: "sync",
              state: { at: 3000, kind: "skipped", reason: "overlap" },
            });
            expect(yield* scheduler.cursor("sync"), "sync cursor").toEqual({
              activeJobId: "job:sync:2000",
              lastScheduledFor: 3000,
              lastSettledAt: 1500,
              nextDueAt: 4000,
              scheduleId: "sync",
            });
            expect(yield* scheduler.cursor("launch"), "once spent").toEqual({
              activeJobId: "job:launch:2500",
              lastScheduledFor: 2500,
              nextDueAt: null,
              scheduleId: "launch",
            });
            expect(
              yield* scheduler.cursor("poll"),
              "delay after settle"
            ).toEqual({
              activeJobId: "job:poll:2200",
              lastScheduledFor: 2200,
              lastSettledAt: 1200,
              nextDueAt: null,
              scheduleId: "poll",
            });
            expect(
              yield* store.getOccurrence("replace:1000"),
              "cancelled job settled"
            ).toMatchObject({
              state: { kind: "settled", outcome: "cancelled" },
            });

            yield* scheduler.resume("dormant");
            yield* scheduler.resume("strict");
            yield* scheduler.tick;
            expect(
              inOrder(yield* Ref.get(dispatch.submitted)).filter(
                (key) => key.startsWith("dormant") || key.startsWith("strict")
              ),
              "resumed after misses"
            ).toEqual(["dormant:3000"]);
            expect(
              (yield* store.listOccurrences({ scheduleId: "strict" })).map(
                (occurrence) => occurrence.state
              ),
              "misfire skip"
            ).toEqual(
              [1000, 2000, 3000].map(() => ({
                at: 3000,
                kind: "skipped",
                reason: "misfire",
              }))
            );
            expect(yield* scheduler.cursor("strict"), "strict cursor").toEqual({
              lastScheduledFor: 3000,
              nextDueAt: 4000,
              scheduleId: "strict",
            });

            expect(
              yield* scheduler.triggerNow("report"),
              "triggered by hand"
            ).toEqual({
              id: "report:3000",
              scheduledFor: 3000,
              scheduleId: "report",
              state: {
                dispatchedAt: 3000,
                jobId: "job:report:3000",
                kind: "dispatched",
              },
            });
            expect(
              (yield* scheduler.triggerNow("report")).state,
              "triggered twice"
            ).toEqual({ at: 3000, kind: "skipped", reason: "already-claimed" });

            const digest = { handler: { name: "digest" }, input: null };
            expect(
              yield* scheduler.register({
                cadence: {
                  expression: "*/15 * * * *",
                  kind: "cron",
                  timezone: "UTC",
                },
                id: "quarter",
                target: digest,
              }),
              "same cadence, new target"
            ).toMatchObject({ createdAt: 0, target: digest });
            expect(
              yield* scheduler.cursor("quarter"),
              "same cadence keeps its cursor"
            ).toEqual({ nextDueAt: QUARTER_FIRST, scheduleId: "quarter" });
            expect((yield* scheduler.pause("sync")).state, "paused").toBe(
              "paused"
            );
            expect(
              yield* scheduler.register({
                cadence: every(5000),
                id: "sync",
                target: digest,
              }),
              "new cadence"
            ).toEqual({
              ...sync,
              cadence: every(5000),
              state: "paused",
              target: digest,
            });
            expect(
              yield* scheduler.cursor("sync"),
              "new cadence restarts its cursor"
            ).toEqual({
              activeJobId: "job:sync:2000",
              lastScheduledFor: 3000,
              lastSettledAt: 1500,
              nextDueAt: 8000,
              scheduleId: "sync",
            });

            for (const id of [
              "heartbeat",
              "replace",
              "dormant",
              "strict",
              "launch",
            ]) {
              yield* scheduler.unregister(id);
            }
            expect(sortedIds(yield* scheduler.list), "after removal").toEqual([
              "poll",
              "quarter",
              "report",
              "sync",
            ]);
            expect(
              yield* Effect.all([
                scheduler.get("heartbeat"),
                scheduler.cursor("heartbeat"),
                scheduler.latestOccurrence("heartbeat"),
              ]),
              "removed schedule"
            ).toEqual([undefined, undefined, undefined]);
            yield* dispatch.settle("job:report:3000", "complete");
            yield* Deferred.await(lastRemoval);
          })
        );

        const types = new Set(
          (yield* Ref.get(seen)).map((event) => event.type)
        );
        expect([...types].sort(), "every kind of event").toEqual([
          "occurrence.claimed",
          "occurrence.dispatched",
          "occurrence.settled",
          "occurrence.skipped",
          "schedule.paused",
          "schedule.registered",
          "schedule.removed",
          "schedule.resumed",
        ]);
        expect(
          new Set((yield* Ref.get(seen)).map((event) => event.id)).size,
          "event ids"
        ).toBe((yield* Ref.get(seen)).length);

        yield* TestClock.setTime(MONDAY);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const scheduler = yield* startScheduler(
              store,
              dispatch.layer,
              options
            );
            yield* scheduler.tick;
            expect(
              (yield* store.listOccurrences({ scheduleId: "report" })).map(
                (occurrence) => [occurrence.scheduledFor, occurrence.state.kind]
              ),
              "report after the weekend"
            ).toEqual([
              [3000, "settled"],
              [FRIDAY_REPORT, "skipped"],
              [MONDAY_REPORT, "dispatched"],
            ]);
            expect(yield* scheduler.cursor("report"), "report cursor").toEqual({
              activeJobId: `job:report:${MONDAY_REPORT}`,
              lastScheduledFor: MONDAY_REPORT,
              lastSettledAt: 3000,
              nextDueAt: NEXT_FRIDAY_REPORT,
              scheduleId: "report",
            });
            expect(
              (yield* store.listOccurrences({ scheduleId: "quarter" })).map(
                (occurrence) => [occurrence.scheduledFor, occurrence.state.kind]
              ),
              "quarter keeps its newest misses"
            ).toEqual([
              [MONDAY - 3 * QUARTER, "skipped"],
              [MONDAY - 2 * QUARTER, "skipped"],
              [MONDAY - QUARTER, "skipped"],
              [MONDAY, "dispatched"],
            ]);
            expect(
              (yield* scheduler.cursor("quarter"))?.nextDueAt,
              "quarter next"
            ).toBe(MONDAY + QUARTER);
            expect(
              inOrder(yield* Ref.get(dispatch.submitted)).filter((key) =>
                key.startsWith("sync:")
              ),
              "paused sync stays quiet"
            ).toEqual(["sync:1000", "sync:2000"]);

            yield* dispatch.settle("job:poll:2200", "complete", MONDAY + 100);
            yield* TestClock.adjust(1100);
            expect(yield* scheduler.cursor("poll"), "delay resumes").toEqual({
              activeJobId: `job:poll:${MONDAY + 1100}`,
              lastScheduledFor: MONDAY + 1100,
              lastSettledAt: MONDAY + 100,
              nextDueAt: null,
              scheduleId: "poll",
            });

            for (const schedule of yield* scheduler.list) {
              yield* scheduler.unregister(schedule.id);
            }
            expect(yield* scheduler.list, "all removed").toEqual([]);
            expect(
              yield* store.listOccurrences(),
              "no occurrences left"
            ).toEqual([]);
          })
        );
      })
    );
  });
});

describe.each(stores)("a serverless worker on the %s store", (_, open) => {
  it("registers, evaluates on each alarm, records settlements, and cleans up", async () => {
    const store = await open();
    const dispatch = await Effect.runPromise(fakeDispatch);
    let counter = 0;
    const nextEventId = () => {
      counter += 1;
      return `ev-${counter}`;
    };
    const evaluate = (now: number, signal?: AbortSignal) =>
      Effect.runPromise(
        evaluateDueSchedules({
          dispatch: dispatch.service,
          nextEventId,
          now,
          settlePollMs: 250,
          store,
          ...(signal === undefined ? {} : { signal }),
        })
      );
    const run = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.runPromise(effect);
    const decided = (result: { readonly decided: readonly Occurrence[] }) =>
      result.decided.map((occurrence) => [
        occurrence.id,
        occurrence.state.kind,
      ]);

    await run(
      registerSchedule(
        store,
        { cadence: every(1000), id: "sync", target },
        { nextEventId, now: 0 }
      )
    );
    await run(
      registerSchedule(
        store,
        { cadence: { at: 1500, kind: "once" }, id: "launch", target },
        { now: 0 }
      )
    );
    await run(
      registerSchedule(
        store,
        { cadence: { afterSettleMs: 5000, kind: "delay" }, id: "poll", target },
        { now: 0 }
      )
    );
    await run(
      registerSchedule(
        store,
        {
          cadence: { hour: 2, kind: "calendar", minute: 0, timezone: "UTC" },
          id: "nightly",
          state: "paused",
          target,
        },
        { now: 0 }
      )
    );
    for (const index of [0, 1, 2]) {
      await run(
        registerSchedule(
          store,
          { cadence: every(100), id: `idle-${index}`, state: "paused", target },
          { now: index * 10 }
        )
      );
    }

    expect(await run(soonestDue(store)), "soonest").toBe(1000);
    expect(await run(soonestDue(store, 1000)), "soonest after").toBe(1500);
    expect(await evaluate(500), "nothing due").toEqual({
      decided: [],
      errors: [],
      soonest: 1000,
    });
    expect(
      (await run(pauseSchedule(store, "sync", { now: 600 }))).state,
      "paused"
    ).toBe("paused");
    expect(
      (await run(resumeSchedule(store, "sync", { now: 700 }))).state,
      "resumed"
    ).toBe("active");

    const first = await evaluate(1000);
    expect(decided(first), "first alarm").toEqual([
      ["sync:1000", "dispatched"],
    ]);
    expect(first.soonest, "poll while open").toBe(1250);
    expect(decided(await evaluate(1250)), "open job").toEqual([]);

    expect(
      await run(
        recordSettlement(store, "sync:1000", "complete", {
          nextEventId,
          settledAt: 1400,
        })
      ),
      "settled"
    ).toEqual({
      id: "sync:1000",
      scheduledFor: 1000,
      scheduleId: "sync",
      state: {
        jobId: "job:sync:1000",
        kind: "settled",
        outcome: "complete",
        settledAt: 1400,
      },
    });
    expect(
      await run(recordSettlement(store, "sync:1000", "failed")),
      "settled twice"
    ).toBeUndefined();
    expect(
      await run(recordSettlement(store, "nowhere:1", "complete")),
      "unknown occurrence"
    ).toBeUndefined();
    expect(await run(store.getCursor("sync")), "cursor after settle").toEqual({
      lastScheduledFor: 1000,
      lastSettledAt: 1400,
      nextDueAt: 2000,
      scheduleId: "sync",
    });

    expect(decided(await evaluate(2000)), "second alarm").toEqual([
      ["launch:1500", "dispatched"],
      ["sync:2000", "dispatched"],
    ]);
    expect(
      (
        await run(
          triggerScheduleNow(store, dispatch.service, "nightly", {
            nextEventId,
            now: 2100,
          })
        )
      ).state,
      "paused, triggered"
    ).toEqual({
      dispatchedAt: 2100,
      jobId: "job:nightly:2100",
      kind: "dispatched",
    });
    expect(
      (
        await run(
          triggerScheduleNow(store, dispatch.service, "launch", { now: 2200 })
        )
      ).state,
      "triggered while open"
    ).toEqual({ at: 2200, kind: "skipped", reason: "overlap" });
    await run(Ref.set(dispatch.failNext, 1));
    expect(
      (
        await run(
          Effect.flip(
            triggerScheduleNow(store, dispatch.service, "idle-0")
          ).pipe(Effect.provide(TestClock.layer()))
        )
      )._tag,
      "trigger while dispatch is down"
    ).toBe("DispatchError");
    expect(
      await run(store.listOccurrences({ scheduleId: "idle-0" })),
      "failed trigger leaves no claim"
    ).toEqual([]);

    await run(recordSettlement(store, "sync:2000", "complete", { now: 2500 }));
    expect(decided(await evaluate(5000)), "late alarm").toEqual([
      ["sync:3000", "skipped"],
      ["sync:4000", "skipped"],
      ["sync:5000", "dispatched"],
      ["poll:5000", "dispatched"],
    ]);

    await run(unregisterSchedule(store, "sync", { now: 5500 }));
    await run(
      recordSettlement(store, "launch:1500", "complete", { now: 5500 })
    );
    await run(
      recordSettlement(store, "nightly:2100", "cancelled").pipe(
        Effect.provide(TestClock.layer())
      )
    );
    await run(dispatch.settle("job:poll:5000", "complete", 6000));
    const settled = await evaluate(6500);
    expect(decided(settled), "delay settled").toEqual([]);
    expect(settled.soonest, "delay next").toBe(11_000);
    expect(await run(store.getCursor("poll")), "delay cursor").toEqual({
      lastScheduledFor: 5000,
      lastSettledAt: 6000,
      nextDueAt: 11_000,
      scheduleId: "poll",
    });

    expect(
      await evaluate(11_000, AbortSignal.abort()),
      "aborted alarm"
    ).toEqual({ decided: [], errors: [], soonest: undefined });
    expect(decided(await evaluate(11_000)), "delay again").toEqual([
      ["poll:11000", "dispatched"],
    ]);

    for (const schedule of await run(store.listSchedules)) {
      await run(unregisterSchedule(store, schedule.id));
    }
    expect(await run(store.listSchedules), "all removed").toEqual([]);
    expect(
      await run(dueSchedules(store, Number.MAX_SAFE_INTEGER)),
      "nothing due"
    ).toEqual([]);
  });
});

describe("a caller asking for something the scheduler refuses", () => {
  it("names each refusal and stores nothing", async () => {
    const result = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const dispatch = yield* fakeDispatch;
        const scheduler = yield* startScheduler(store, dispatch.layer);
        const register = (cadence: unknown, extra: object = {}) =>
          scheduler.register({
            cadence: cadence as Cadence,
            id: "bad",
            target,
            ...extra,
          });
        const delay = { afterSettleMs: 1000, kind: "delay" } as const;
        const daily = { hour: 9, kind: "calendar", minute: 0, timezone: "UTC" };
        const refusals: readonly (readonly [
          string,
          Effect.Effect<unknown, ScheduleError>,
        ])[] = [
          ["zero interval", register(every(0))],
          ["fractional interval", register(every(1.5))],
          [
            "endless once",
            register({ at: Number.POSITIVE_INFINITY, kind: "once" }),
          ],
          ["hour 24", register({ ...daily, hour: 24 })],
          ["minute 60", register({ ...daily, minute: 60 })],
          ["no weekdays", register({ ...daily, weekdays: [] })],
          ["unknown weekday", register({ ...daily, weekdays: ["someday"] })],
          ["blank timezone", register({ ...daily, timezone: " " })],
          [
            "unknown timezone",
            register({ ...daily, timezone: "Mars/Olympus" }),
          ],
          [
            "bad cron",
            register({
              expression: "99 * * * *",
              kind: "cron",
              timezone: "UTC",
            }),
          ],
          ["zero delay", register({ afterSettleMs: 0, kind: "delay" })],
          [
            "negative initial delay",
            register({ ...delay, initialDelayMs: -1 }),
          ],
          ["delay allowing overlap", register(delay, { overlap: "allow" })],
          [
            "delay cancelling previous",
            register(delay, { overlap: "cancel-previous" }),
          ],
          ["delay skipping misfires", register(delay, { misfire: "skip" })],
          ["unknown cadence", register({ kind: "fortnightly" })],
          ["pause unknown", scheduler.pause("missing")],
          ["resume unknown", scheduler.resume("missing")],
          ["unregister unknown", scheduler.unregister("missing")],
          ["trigger unknown", scheduler.triggerNow("missing")],
          ["stateless pause unknown", pauseSchedule(store, "missing")],
          [
            "stateless trigger unknown",
            triggerScheduleNow(store, dispatch.service, "missing"),
          ],
        ];
        const refused = yield* Effect.forEach(refusals, ([label, attempt]) =>
          Effect.map(Effect.flip(attempt), (error) => [label, error._tag])
        );
        return {
          refused,
          schedules: yield* scheduler.list,
          unparsed: [parseEvery("soon"), parseEvery("0s")].map(
            Result.isFailure
          ),
        };
      })
    );
    const invalid = "InvalidCadenceError";
    const missing = "ScheduleNotFoundError";
    expect(result.refused, "refusals").toEqual([
      ["zero interval", invalid],
      ["fractional interval", invalid],
      ["endless once", invalid],
      ["hour 24", invalid],
      ["minute 60", invalid],
      ["no weekdays", invalid],
      ["unknown weekday", invalid],
      ["blank timezone", invalid],
      ["unknown timezone", invalid],
      ["bad cron", invalid],
      ["zero delay", invalid],
      ["negative initial delay", invalid],
      ["delay allowing overlap", invalid],
      ["delay cancelling previous", invalid],
      ["delay skipping misfires", invalid],
      ["unknown cadence", invalid],
      ["pause unknown", missing],
      ["resume unknown", missing],
      ["unregister unknown", missing],
      ["trigger unknown", missing],
      ["stateless pause unknown", missing],
      ["stateless trigger unknown", missing],
    ]);
    expect(result.schedules, "nothing stored").toEqual([]);
    expect(result.unparsed, "durations refused").toEqual([true, true]);
    expect(
      () => nextDue({ kind: "fortnightly" } as unknown as Cadence, 0),
      "unknown cadence has no due time"
    ).toThrow(TypeError);
  });
});

describe("a caller working out due times", () => {
  it("reads due times and catch-up decisions from the cadence helpers", () => {
    const weekdays: Cadence = {
      hour: 9,
      kind: "calendar",
      minute: 30,
      timezone: "America/New_York",
      weekdays: ["mon", "fri"],
    };
    const quarter: Cadence = {
      expression: "*/15 * * * *",
      kind: "cron",
      timezone: "UTC",
    };
    const at = Date.parse;
    expect(
      nextDue(weekdays, at("2026-01-07T12:00:00.000Z")),
      "calendar from a Wednesday"
    ).toBe(at("2026-01-09T14:30:00.000Z"));
    expect(
      nextDue(weekdays, at("2026-01-09T14:30:00.000Z")),
      "calendar from its own time"
    ).toBe(at("2026-01-12T14:30:00.000Z"));
    expect(
      nextDue(quarter, at("2026-01-07T10:15:00.000Z")),
      "cron strictly after"
    ).toBe(at("2026-01-07T10:30:00.000Z"));
    expect(
      [1000, 2000].map((after) => nextDue({ at: 2000, kind: "once" }, after)),
      "once, then spent"
    ).toEqual([2000, null]);
    expect(
      nextDue({ afterSettleMs: 300, kind: "delay" }, 1000),
      "delay after settle"
    ).toBe(1300);
    expect(
      dueOccurrences(every(1000), 6000, 5999, "run-once"),
      "not yet due"
    ).toEqual({ nextDueAt: 6000, skipped: [], toDispatch: null });
    expect(
      dueOccurrences(every(1000), 1000, 3500, "run-once"),
      "run-once catch-up"
    ).toEqual({ nextDueAt: 4000, skipped: [1000, 2000], toDispatch: 3000 });
    expect(
      dueOccurrences(every(1000), 1000, 3500, "skip"),
      "skip catch-up"
    ).toEqual({
      nextDueAt: 4000,
      skipped: [1000, 2000, 3000],
      toDispatch: null,
    });
    expect(parseEvery("5m"), "parsed").toEqual(
      Result.succeed({ everyMs: 300_000, kind: "interval" })
    );
    expect(
      [durationMs("90 s"), durationMs("1d"), durationMs("soon")],
      "durations"
    ).toEqual([90_000, 86_400_000, undefined]);
    expect(
      Effect.runSync(validateCadence(quarter)),
      "valid cadence returned"
    ).toEqual(quarter);
  });
});

describe.each(stores)("two schedulers sharing the %s store", (_, open) => {
  it("dispatch each due time once and see each other's changes", async () => {
    const store = await open();
    const result = await inTestContext(
      Effect.gen(function* () {
        const dispatch = yield* fakeDispatch;
        const options = { claimTtlMs: 60_000 };
        const one = yield* startScheduler(store, dispatch.layer, options);
        const other = yield* startScheduler(store, dispatch.layer, options);
        yield* one.register({
          cadence: every(1000),
          id: "fanout",
          overlap: "allow",
          target,
        });
        yield* other.register({ cadence: every(1000), id: "solo", target });
        yield* one.register({
          cadence: { at: 1500, kind: "once" },
          id: "launch",
          target,
        });
        yield* TestClock.adjust(3000);
        const racing = inOrder(yield* Ref.get(dispatch.submitted));
        yield* other.pause("fanout");
        yield* TestClock.adjust(1000);
        return {
          afterPause: inOrder(yield* Ref.get(dispatch.submitted)),
          racing,
          seen: (yield* one.get("fanout"))?.state,
        };
      })
    );
    expect(result.racing, "each due time once").toEqual([
      "fanout:1000",
      "solo:1000",
      "launch:1500",
      "fanout:2000",
      "fanout:3000",
    ]);
    expect(result.afterPause, "paused by the other").toEqual(result.racing);
    expect(result.seen, "pause seen by both").toBe("paused");
  });
});

describe("a dispatcher outage", () => {
  it("is reported by a manual tick while the loop keeps the schedule due", async () => {
    const result = await inTestContext(
      Effect.gen(function* () {
        const dispatch = yield* fakeDispatch;
        const scheduler = yield* startScheduler(
          yield* makeMemoryScheduleStore,
          dispatch.layer,
          { retryDelayMs: 60_000 }
        );
        yield* scheduler.register({
          cadence: { at: 1000, kind: "once" },
          id: "launch",
          state: "paused",
          target,
        });
        yield* TestClock.adjust(1000);
        yield* Ref.set(dispatch.failNext, 2);
        yield* scheduler.resume("launch");
        const failure = yield* Effect.flip(scheduler.tick);
        return {
          cursor: yield* scheduler.cursor("launch"),
          failure: failure._tag,
          latest: yield* scheduler.latestOccurrence("launch"),
        };
      })
    );
    expect(result.failure, "tick reports it").toBe("DispatchError");
    expect(result.cursor?.nextDueAt, "still due").toBe(1000);
    expect(result.latest, "claim released").toBeUndefined();
  });
});

describe("a host restarted over its database file", () => {
  it("takes over the claim its earlier run left and carries on", async () => {
    const first = await files.open();
    const result = await inTestContext(
      Effect.gen(function* () {
        const dispatch = yield* fakeDispatch;
        const hung = Layer.succeed(
          ScheduleDispatch,
          ScheduleDispatch.of({
            ...dispatch.service,
            submit: () => Effect.never,
          })
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const scheduler = yield* startScheduler(
              makeSqliteScheduleStore({ database: first, scope: "host" }),
              hung
            );
            yield* scheduler.register({
              cadence: { at: 1000, kind: "once" },
              id: "launch",
              target,
            });
            yield* scheduler.register({
              cadence: every(5000),
              id: "sync",
              target,
            });
            yield* TestClock.adjust(1000);
          })
        );
        const database = yield* Effect.promise(() => files.reopen(first));
        const store = makeSqliteScheduleStore({ database, scope: "host" });
        const left = yield* store.getOccurrence("launch:1000");
        const scheduler = yield* startScheduler(store, dispatch.layer);
        yield* scheduler.tick;
        yield* TestClock.adjust(4000);
        return {
          cursor: yield* scheduler.cursor("launch"),
          left: left?.state.kind,
          submitted: inOrder(yield* Ref.get(dispatch.submitted)),
        };
      })
    );
    expect(result.left, "claim left by the stopped run").toBe("claimed");
    expect(result.submitted, "after restart").toEqual([
      "launch:1000",
      "sync:5000",
    ]);
    expect(result.cursor, "taken over").toEqual({
      activeJobId: "job:launch:1000",
      lastScheduledFor: 1000,
      nextDueAt: null,
      scheduleId: "launch",
    });
  });
});

describe("schedules feeding a queue", () => {
  it("submit jobs, follow them to complete, failed, and cancelled, and keep suspended ones open", async () => {
    const layer = Scheduler.layer({ settlePollMs: 100 }).pipe(
      Layer.provide(QueueDispatchLayer),
      Layer.provideMerge(MemoryScheduleStore),
      Layer.provideMerge(Queue.memory())
    );
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* Queue;
          const scheduler = yield* Scheduler;
          yield* queue.register("ok", () =>
            Effect.succeed<RunOutcome>({ kind: "complete", output: "done" })
          );
          yield* queue.register("bail", () =>
            Effect.succeed<RunOutcome>({
              error: { message: "nope", name: "Error" },
              kind: "bailed",
            })
          );
          yield* queue.register("wait", () =>
            Effect.succeed<RunOutcome>({
              kind: "suspended",
              suspension: {
                key: "ok",
                kind: "human",
                reason: "confirm",
                request: null,
              },
            })
          );
          const at = (handler: string, pool?: string) => ({
            handler: { name: handler },
            input: null,
            policy: { retry: { maxAttempts: 1 } },
            ...(pool === undefined ? {} : { pool }),
          });
          yield* scheduler.register({
            cadence: { at: 1000, kind: "once" },
            id: "complete",
            target: at("ok", "reports"),
          });
          yield* scheduler.register({
            cadence: { at: 1000, kind: "once" },
            id: "fail",
            target: at("bail"),
          });
          yield* scheduler.register({
            cadence: every(1000),
            id: "replace",
            overlap: "cancel-previous",
            target: at("wait"),
          });
          yield* TestClock.adjust(2500);
          const store = yield* ScheduleStore;
          const outcome = (id: OccurrenceId) =>
            Effect.map(store.getOccurrence(id), (occurrence) =>
              occurrence?.state.kind === "settled"
                ? occurrence.state.outcome
                : occurrence?.state.kind
            );
          return {
            jobs: (yield* queue.listJobs()).map((job) => [
              job.links.triggerId,
              job.policy.idempotencyKey,
              job.pool,
              job.state.kind,
            ]),
            outcomes: yield* Effect.all([
              outcome("complete:1000"),
              outcome("fail:1000"),
              outcome("replace:1000"),
              outcome("replace:2000"),
            ]),
          };
        })
      ).pipe(Effect.provide(layer), Effect.provide(TestClock.layer()))
    );
    expect(result.outcomes, "settled outcomes").toEqual([
      "complete",
      "failed",
      "cancelled",
      "dispatched",
    ]);
    expect(result.jobs, "queue jobs").toEqual([
      ["complete", "complete:1000", "reports", "complete"],
      ["fail", "fail:1000", "default", "failed"],
      ["replace", "replace:1000", "default", "cancelled"],
      ["replace", "replace:2000", "default", "suspended"],
    ]);
  });

  it("let a worker without daemons dispatch into a queue store and cancel superseded jobs", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const queueStore = yield* makeMemoryQueueStore;
        const dispatch = statelessQueueDispatch(queueStore);
        yield* registerSchedule(
          store,
          { cadence: every(1000), id: "sync", target },
          { now: 0 }
        );
        yield* registerSchedule(
          store,
          {
            cadence: every(1000),
            id: "supersede",
            overlap: "cancel-previous",
            target: { handler: { name: "other" }, input: null },
          },
          { now: 0 }
        );
        const first = yield* evaluateDueSchedules({
          dispatch,
          now: 1000,
          store,
        });
        const claimed = yield* claimRun(queueStore, { handlerNames: ["sync"] });
        if (claimed !== undefined) {
          yield* settleRun(
            queueStore,
            claimed.run.id,
            claimed.lease,
            Exit.succeed({ kind: "complete", output: "ok" })
          );
        }
        const second = yield* evaluateDueSchedules({
          dispatch,
          now: 2000,
          store,
        });
        return {
          decided: [...first.decided, ...second.decided].map((occurrence) => [
            occurrence.id,
            occurrence.state.kind,
          ]),
          jobs: (yield* queueStore.listJobs()).map((job) => [
            job.policy.idempotencyKey,
            job.state.kind,
          ]),
        };
      }).pipe(Effect.provide(TestClock.layer()))
    );
    expect(result.decided, "decided").toEqual([
      ["sync:1000", "dispatched"],
      ["supersede:1000", "dispatched"],
      ["sync:2000", "dispatched"],
      ["supersede:2000", "dispatched"],
    ]);
    expect(result.jobs, "jobs").toEqual([
      ["sync:1000", "complete"],
      ["supersede:1000", "cancelled"],
      ["sync:2000", "pending"],
      ["supersede:2000", "pending"],
    ]);
  });
});

describe("an app using the promise client", () => {
  it("manages schedules, hears events, and survives a failing listener", async () => {
    const dispatch = await Effect.runPromise(fakeDispatch);
    const client = createSchedulerClient({ dispatch: dispatch.layer });
    const heard: ScheduleEvent["type"][] = [];
    const removed = new Promise<void>((resolve) => {
      client.subscribe((event) => {
        heard.push(event.type);
        if (event.type === "schedule.removed") {
          resolve();
        }
      });
    });
    const stopFailing = client.subscribe(() => {
      throw new Error("listener broke");
    });
    try {
      const links = {
        agentId: "ag-report",
        runId: "rn-report",
        sessionId: "se-report",
        source: "automation",
        tags: { definition: "weekly" },
      };
      const registered = await client.register({
        cadence: every(3_600_000),
        id: "report",
        links,
        state: "paused",
        target,
      });
      expect(registered.links, "registered links").toEqual(links);
      expect(await client.list(), "listed").toEqual([registered]);
      expect(await client.get("report"), "read").toEqual(registered);
      const triggered = await client.triggerNow("report");
      expect(triggered.state.kind, "triggered").toBe("dispatched");
      expect(await client.latestOccurrence("report"), "latest").toEqual(
        triggered
      );
      expect((await client.cursor("report"))?.activeJobId, "active job").toBe(
        `job:${triggered.id}`
      );
      const resumed = await client.resume("report");
      expect(resumed.state, "resumed").toBe("active");
      expect(resumed.links, "resumed keeps links").toEqual(links);
      const paused = await client.pause("report");
      expect(paused.state, "paused").toBe("paused");
      expect(paused.links, "paused keeps links").toEqual(links);
      expect(await client.tick(), "tick").toEqual([]);
      expect((await client.tickWithNext()).decided, "tick with next").toEqual(
        []
      );
      await expect(
        client.register({ cadence: every(0), id: "bad", target }),
        "refused"
      ).rejects.toMatchObject({ _tag: "InvalidCadenceError" });
      stopFailing();
      await client.unregister("report");
      await removed;
      expect(heard, "events in order").toEqual([
        "schedule.registered",
        "occurrence.claimed",
        "occurrence.dispatched",
        "schedule.resumed",
        "schedule.paused",
        "schedule.removed",
      ]);
    } finally {
      await client.dispose();
    }
  });
});

describe("a Node host", () => {
  it("claims as this process over SQLite and takes over a claim from an earlier process with its pid", async () => {
    const dispatch = await Effect.runPromise(fakeDispatch);
    const client = createNodeSchedulerClient({
      dispatch: dispatch.layer,
      store: SqliteScheduleStore({
        database: await sqlite.open(),
        scope: "node",
      }),
    });
    try {
      const claimed = new Promise<Occurrence>((resolve) => {
        client.subscribe((event) => {
          if (event.type === "occurrence.claimed") {
            resolve(event.occurrence);
          }
        });
      });
      await client.register({
        cadence: every(3_600_000),
        id: "report",
        state: "paused",
        target,
      });
      await client.triggerNow("report");
      expect((await claimed).state, "claimed by this process").toMatchObject({
        lease: { owner: { pid: process.pid, started: thisProcess().started } },
      });
    } finally {
      await client.dispose();
    }

    const portable = createNodeSchedulerClient({ dispatch: dispatch.layer });
    try {
      expect(await portable.list(), "default store").toEqual([]);
    } finally {
      await portable.dispose();
    }

    const earlier = { pid: process.pid, started: "an earlier boot" };
    const submitted = await inTestContext(
      Effect.gen(function* () {
        const store = yield* makeMemoryScheduleStore;
        const fresh = yield* fakeDispatch;
        const context = yield* Layer.build(
          nodeSchedulerLayer({ settlePollMs: 100 }).pipe(
            Layer.provide(fresh.layer),
            Layer.provide(Layer.succeed(ScheduleStore, store))
          )
        );
        const scheduler = Context.get(context, Scheduler);
        yield* scheduler.register({
          cadence: { at: 1000, kind: "once" },
          id: "launch",
          target,
        });
        yield* store.claim({
          id: "launch:1000",
          scheduledFor: 1000,
          scheduleId: "launch",
          state: {
            claimedAt: 0,
            kind: "claimed",
            lease: { claimedAt: 0, owner: earlier },
          },
        });
        yield* TestClock.adjust(1000);
        return inOrder(yield* Ref.get(fresh.submitted));
      })
    );
    expect(submitted, "taken over").toEqual(["launch:1000"]);
  });
});

describeScheduleStore("MemoryScheduleStore", () =>
  Effect.runPromise(makeMemoryScheduleStore)
);

for (const [location, databases] of [
  ["memory", sqlite],
  ["file", files],
] as const) {
  describeScheduleStore(
    `SqliteScheduleStore on libSQL (${location})`,
    async () =>
      makeSqliteScheduleStore({
        database: await databases.open(),
        scope: "conformance",
      })
  );
}
