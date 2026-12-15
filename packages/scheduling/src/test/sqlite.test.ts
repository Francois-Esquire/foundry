import {
  type Occurrence,
  registerSchedule,
  type Schedule,
  type ScheduleEvent,
} from "@foundry/scheduling";
import { makeSqliteScheduleStore } from "@foundry/scheduling/store/sqlite";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { dueSchedules, target } from "./helpers/scheduler";
import { libsqlDatabases } from "./helpers/sqlite";

const memory = libsqlDatabases("memory");
const files = libsqlDatabases("file");

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const schedule: Schedule = {
  cadence: { expression: "0 9 * * *", kind: "cron", timezone: "UTC" },
  createdAt: 0,
  id: "nightly",
  misfire: "run-once",
  overlap: "skip",
  state: "active",
  target,
};

const claimed = (owner: number): Occurrence => ({
  id: "nightly:1000",
  scheduledFor: 1000,
  scheduleId: "nightly",
  state: {
    claimedAt: 1000,
    kind: "claimed",
    lease: { claimedAt: 1000, owner: { pid: owner, started: null } },
  },
});

describe("a SQLite schedule store", () => {
  it("hands each commit's events to onCommit and keeps its records for the next connection", async () => {
    const database = await files.open();
    const committed: ScheduleEvent["type"][] = [];
    const store = makeSqliteScheduleStore({
      database,
      onCommit: async (transaction, write) => {
        expect(transaction, "transaction given").toBeDefined();
        committed.push(...(write.events ?? []).map((event) => event.type));
      },
      scope: "alpha",
    });
    await run(
      registerSchedule(
        store,
        { cadence: schedule.cadence, id: "nightly", target },
        { now: 0 }
      )
    );
    await run(store.claim(claimed(1)));
    const reopened = makeSqliteScheduleStore({
      database: await files.reopen(database),
      scope: "alpha",
    });
    expect(
      await run(
        Effect.all({
          occurrences: reopened.listOccurrences(),
          schedules: reopened.listSchedules,
        })
      ),
      "after reopening"
    ).toEqual({ occurrences: [claimed(1)], schedules: [schedule] });
    expect(committed, "events seen by onCommit").toEqual([
      "schedule.registered",
    ]);
  });

  it("refuses to be called from inside its own onCommit hook", async () => {
    const database = await memory.open();
    const store = makeSqliteScheduleStore({
      database,
      onCommit: async () => {
        await run(store.listSchedules);
      },
      scope: "alpha",
    });
    const failure = await run(
      Effect.flip(store.commit({ schedules: [schedule] }))
    );
    expect(failure._tag, "reentry refused").toBe("StoreError");
    expect(await run(store.listSchedules), "nothing written").toEqual([]);
  });

  it("lets one of two stores on one database win a racing claim", async () => {
    const database = await memory.open();
    const one = makeSqliteScheduleStore({ database, scope: "alpha" });
    const other = makeSqliteScheduleStore({ database, scope: "alpha" });
    const wins = await run(
      Effect.all([one.claim(claimed(1)), other.claim(claimed(2))], {
        concurrency: "unbounded",
      })
    );
    expect(wins.filter(Boolean), "one winner").toHaveLength(1);
    expect(
      (await run(one.getOccurrence("nightly:1000")))?.state,
      "winner stored"
    ).toMatchObject({ lease: { owner: { pid: wins[0] ? 1 : 2 } } });
  });

  it("opens write transactions with immediate behavior and serializes exclusive claims", async () => {
    const behaviors: (string | undefined)[] = [];
    const base = await memory.open();
    const instrumented = new Proxy(base, {
      get(targetDb, prop, receiver) {
        if (prop === "transaction") {
          return (
            work: Parameters<typeof base.transaction>[0],
            config?: Parameters<typeof base.transaction>[1]
          ) => {
            behaviors.push(config?.behavior);
            return base.transaction(work, config);
          };
        }
        return Reflect.get(targetDb, prop, receiver);
      },
    });
    const store = makeSqliteScheduleStore({
      database: instrumented,
      scope: "alpha",
    });
    await run(store.commit({ schedules: [schedule] }));
    const second: Occurrence = {
      ...claimed(2),
      id: "nightly:2000",
      scheduledFor: 2000,
    };
    const wins = await run(
      Effect.all(
        [
          store.claim(claimed(1), undefined, true),
          store.claim(second, undefined, true),
        ],
        { concurrency: "unbounded" }
      )
    );
    expect(wins.filter(Boolean), "single exclusive claim").toHaveLength(1);
    const winner = wins[0] ? claimed(1) : second;
    await run(
      store.releaseClaim(
        winner.id,
        winner.state.kind === "claimed"
          ? winner.state.lease.owner
          : { pid: 1, started: null }
      )
    );
    expect(behaviors.length, "recorded transactions").toBeGreaterThanOrEqual(4);
    expect(behaviors, "all write transactions use immediate").toEqual(
      behaviors.map(() => "immediate")
    );
  });

  it("keeps stores in different scopes on one database apart", async () => {
    const database = await memory.open();
    const alpha = makeSqliteScheduleStore({ database, scope: "alpha" });
    const beta = makeSqliteScheduleStore({ database, scope: "beta" });
    await run(alpha.commit({ schedules: [schedule] }));
    expect(
      await run(
        Effect.all([
          alpha.claim(claimed(1)),
          beta.claim(claimed(1)),
          beta.listSchedules,
          beta.getSchedule("nightly"),
        ])
      )
    ).toEqual([true, true, [], undefined]);
  });

  it("writes and removes many schedules under a small parameter budget", async () => {
    const store = makeSqliteScheduleStore({
      database: await memory.open(),
      maxParameters: 8,
      scope: "alpha",
    });
    const many = Array.from({ length: 40 }, (_, index) => ({
      ...schedule,
      id: `s-${String(index).padStart(2, "0")}`,
    }));
    await run(
      store.commit({
        cursors: many.map((s) => ({ nextDueAt: 1000, scheduleId: s.id })),
        schedules: many,
      })
    );
    expect((await run(store.listSchedules)).length, "all written").toBe(40);
    expect((await run(dueSchedules(store, 1000))).length, "all due").toBe(40);
    const expectedOccurrences = Array.from({ length: 20 }, (_, index) => ({
      id: `s-00:${(index + 1) * 1000}` as const,
      occurrence: null,
    }));
    const newOccurrences: Occurrence[] = expectedOccurrences.map(
      ({ id }, index) => ({
        id,
        scheduledFor: (index + 1) * 1000,
        scheduleId: "s-00",
        state: { at: 20_000, kind: "skipped", reason: "misfire" },
      })
    );
    await run(
      store.commit({
        expectedOccurrences,
        occurrences: newOccurrences,
      })
    );
    const conflict = await run(
      Effect.flip(
        store.commit({
          expectedOccurrences,
          occurrences: newOccurrences,
        })
      )
    );
    expect(conflict._tag, "batched expectedOccurrences detects conflict").toBe(
      "CursorConflictError"
    );
    await run(store.commit({ removed: many.map((s) => s.id) }));
    expect(await run(store.listSchedules), "all removed").toEqual([]);
  });
});
