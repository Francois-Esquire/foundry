import {
  claimRun,
  enqueueJob,
  type Job,
  Queue,
  type QueueEvent,
  type Run,
  type RunOutcome,
} from "@foundry/queue";
import type { QueueWrite } from "@foundry/queue/store";
import {
  makeSqliteQueueStore,
  SqliteQueueStore,
} from "@foundry/queue/store/sqlite";
import { sql } from "drizzle-orm";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, test } from "vitest";
import { run, until, withQueue } from "./helpers/queue";
import { libsqlDatabases } from "./helpers/sqlite";

const memory = libsqlDatabases("memory");
const files = libsqlDatabases("file");

const work = { name: "work" } as const;

const job = (
  id: Job["id"],
  state: Job["state"] = { kind: "pending" }
): Job => ({
  createdAt: 0,
  handler: work,
  id,
  input: null,
  links: {},
  policy: {},
  pool: "default",
  state,
});

const cancelledRun = (id: Run["id"]): Run => ({
  attempt: 1,
  id,
  jobId: "jb-1",
  pool: "default",
  revision: 1,
  state: { cancelledAt: 0, kind: "cancelled" },
});

const queuedRun: Run = {
  attempt: 1,
  id: "rn-1",
  jobId: "jb-1",
  pool: "default",
  revision: 0,
  state: { availableAt: 0, kind: "queued", queuedAt: 0 },
};

describe("SqliteQueueStore", () => {
  test("refuses an empty scope and a parameter limit below one", async () => {
    const database = await memory.open();
    expect(() => makeSqliteQueueStore({ database, scope: "" })).toThrow(
      RangeError
    );
    expect(() =>
      makeSqliteQueueStore({ database, maxParameters: 0, scope: "s" })
    ).toThrow(RangeError);
  });

  test("a queue's jobs, runs, and pools survive reopening the database file", async () => {
    const database = await files.open();
    const events: QueueEvent["type"][] = [];
    const settled = await run(
      withQueue(
        makeSqliteQueueStore({
          database,
          onCommit: async (_transaction, write) => {
            events.push(...(write.events ?? []).map((event) => event.type));
          },
          scope: "alpha",
        }),
        {},
        (queue) =>
          Effect.gen(function* () {
            yield* queue.register("work", () =>
              Effect.succeed<RunOutcome>({ kind: "complete", output: { n: 1 } })
            );
            yield* queue.configurePool({
              limit: Number.POSITIVE_INFINITY,
              name: "wide",
              state: "paused",
            });
            const submitted = yield* queue.submit({
              handler: work,
              policy: { idempotencyKey: "once" },
            });
            return yield* queue.awaitJob(submitted.id);
          })
      )
    );
    const reopened = makeSqliteQueueStore({
      database: await files.reopen(database),
      scope: "alpha",
    });
    const read = await run(
      Effect.all({
        job: reopened.getJob(settled.id),
        keyed: reopened.listJobs({ idempotencyKey: "once" }),
        pools: reopened.listPools,
        runs: reopened.listRuns({ jobId: settled.id, state: "complete" }),
      })
    );
    expect(read.job).toEqual(settled);
    expect(read.keyed).toEqual([settled]);
    expect(read.runs).toHaveLength(1);
    expect(read.pools).toEqual([
      { limit: Number.POSITIVE_INFINITY, name: "wide", state: "paused" },
    ]);
    expect(events).toEqual([
      "job.submitted",
      "run.queued",
      "run.started",
      "run.completed",
      "job.settled",
    ]);
  });

  test("a commit whose onCommit hook fails writes nothing, and a refused commit never calls it", async () => {
    const database = await memory.open();
    const failing = makeSqliteQueueStore({
      database,
      onCommit: () => Promise.reject(new Error("outbox down")),
      scope: "alpha",
    });
    let hooked = 0;
    const counting = makeSqliteQueueStore({
      database,
      onCommit: async () => {
        hooked += 1;
      },
      scope: "alpha",
    });
    const write: QueueWrite = { jobs: [job("jb-1")], runs: [queuedRun] };
    const outcome = await run(
      Effect.gen(function* () {
        const failed = yield* Effect.flip(failing.commit(write));
        const empty = yield* Effect.all([
          counting.listJobs(),
          counting.listRuns(),
          counting.watermark,
        ]);
        yield* counting.commit(write);
        const conflict = yield* Effect.flip(
          counting.commit({
            expected: { runs: [{ id: queuedRun.id, revision: null }] },
            runs: [{ ...queuedRun, revision: 1 }],
          })
        );
        return { conflict, empty, failed };
      })
    );
    expect(outcome.failed._tag).toBe("StoreError");
    expect(outcome.empty).toEqual([[], [], 0]);
    expect(outcome.conflict._tag).toBe("WriteConflictError");
    expect(hooked).toBe(1);
  });

  test("calling the store from inside its own onCommit hook is refused", async () => {
    const database = await memory.open();
    const holder: { store?: ReturnType<typeof makeSqliteQueueStore> } = {};
    holder.store = makeSqliteQueueStore({
      database,
      onCommit: async () => {
        if (holder.store !== undefined) {
          await Effect.runPromise(holder.store.listJobs());
        }
      },
      scope: "alpha",
    });
    const error = await run(
      Effect.flip(holder.store.commit({ jobs: [job("jb-1")] }))
    );
    expect(error._tag).toBe("StoreError");
    expect(error.cause).toMatchObject({
      _tag: "StoreError",
      cause: expect.objectContaining({
        message: expect.stringContaining("own transaction"),
      }),
    });
    expect(await run(holder.store.listJobs())).toEqual([]);
  });

  test("stores in different scopes on one database never see or delete each other's records", async () => {
    const database = await memory.open();
    const alpha = makeSqliteQueueStore({ database, scope: "alpha" });
    const beta = makeSqliteQueueStore({ database, scope: "beta" });
    const records: QueueWrite = {
      jobs: [{ ...job("jb-1"), policy: { idempotencyKey: "k" } }],
      runEntries: [{ body: { note: "scoped" }, entryId: "e-1", runId: "rn-1" }],
      runs: [cancelledRun("rn-1")],
      suspensions: [
        {
          id: "su-1",
          key: "approval",
          kind: "human",
          reason: "sign-off",
          request: null,
          revision: 1,
          runId: "rn-1",
          state: { cancelledAt: 0, kind: "cancelled" },
        },
      ],
    };
    const contents = (store: typeof alpha) =>
      Effect.map(
        Effect.all([
          store.listJobs({ idempotencyKey: "k" }),
          store.listRuns(),
          store.listSuspensions(),
          store.listRunEntries("rn-1"),
        ]),
        (lists) => lists.map((list) => list.length)
      );
    const after = await run(
      Effect.gen(function* () {
        yield* alpha.commit(records);
        const betaBefore = yield* contents(beta);
        yield* beta.commit(records);
        yield* alpha.commit({
          deleteJobs: ["jb-1"],
          deleteRuns: ["rn-1"],
          deleteSuspensions: ["su-1"],
        });
        return {
          alpha: yield* contents(alpha),
          beta: yield* contents(beta),
          betaBefore,
        };
      })
    );
    expect(after).toEqual({
      alpha: [0, 0, 0, 0],
      beta: [1, 1, 1, 1],
      betaBefore: [0, 0, 0, 0],
    });
  });

  test.each([
    ["the default parameter limit", undefined, 40_000],
    ["a small parameter limit", 16, 50],
  ] as const)(
    "a commit writes and deletes more records than one statement can bind under %s",
    async (_, maxParameters, count) => {
      const store = makeSqliteQueueStore({
        database: await memory.open(),
        ...(maxParameters === undefined ? {} : { maxParameters }),
        scope: "bulk",
      });
      const runs = Array.from({ length: count }, (_unused, index) =>
        cancelledRun(`rn-${index}`)
      );
      const counted = await run(
        Effect.gen(function* () {
          yield* store.commit({
            expected: {
              runs: runs.map((each) => ({ id: each.id, revision: null })),
            },
            runs,
          });
          const written = (yield* store.listRuns()).length;
          yield* store.commit({ deleteRuns: runs.map((each) => each.id) });
          return { left: (yield* store.listRuns()).length, written };
        })
      );
      expect(counted).toEqual({ left: 0, written: count });
    }
  );

  test("a store without a watermark never raises one, and a queue on it still runs work", async () => {
    const store = makeSqliteQueueStore({
      database: await memory.open(),
      scope: "quiet",
      watermark: false,
    });
    const result = await run(
      withQueue(store, {}, (queue) =>
        Effect.gen(function* () {
          yield* queue.register("work", () =>
            Effect.succeed<RunOutcome>({ kind: "complete", output: "ran" })
          );
          const submitted = yield* queue.submit({ handler: work });
          return {
            capabilities: store.capabilities,
            job: yield* queue.awaitJob(submitted.id),
            watermark: yield* store.watermark,
          };
        })
      )
    );
    expect(result.capabilities).toEqual({ watermark: false });
    expect(result.job.state).toMatchObject({ output: "ran" });
    expect(result.watermark).toBe(0);
  });

  test("a queue on another connection to the same file notices the job a worker settled", async () => {
    const database = await files.open();
    const watching = Queue.layer().pipe(
      Layer.provide(
        SqliteQueueStore({ database: files.connect(database), scope: "shared" })
      )
    );
    const seen = await run(
      Effect.scoped(
        Effect.gen(function* () {
          const watcher = yield* Queue;
          return yield* withQueue(
            makeSqliteQueueStore({ database, scope: "shared" }),
            {},
            (worker) =>
              Effect.gen(function* () {
                yield* worker.register("work", () =>
                  Effect.succeed<RunOutcome>({
                    kind: "complete",
                    output: "from worker",
                  })
                );
                const submitted = yield* worker.submit({ handler: work });
                const waiting = yield* Effect.forkChild(
                  watcher.awaitJob(submitted.id)
                );
                yield* worker.awaitJob(submitted.id);
                yield* until(
                  Effect.andThen(
                    TestClock.adjust(500),
                    Effect.map(
                      Effect.sync(() => waiting.pollUnsafe()),
                      (exit) => exit !== undefined
                    )
                  ),
                  "the watcher notices"
                );
                return yield* Fiber.join(waiting);
              })
          );
        }).pipe(Effect.provide(watching))
      )
    );
    expect(seen.state).toMatchObject({
      kind: "complete",
      output: "from worker",
    });
  });

  test("two workers on separate connections racing for one run leave it claimed once", async () => {
    const database = await files.open();
    const first = makeSqliteQueueStore({ database, scope: "race" });
    const second = makeSqliteQueueStore({
      database: files.connect(database),
      scope: "race",
    });
    const claims = await run(
      Effect.gen(function* () {
        const queued = yield* enqueueJob(first, { handler: work });
        const results = yield* Effect.all(
          [claimRun(first), claimRun(second)].map((claim) =>
            Effect.result(claim)
          ),
          { concurrency: "unbounded" }
        );
        return {
          results,
          runs: yield* first.listRuns({ jobId: queued.id }),
        };
      })
    );
    const claimed = claims.results.filter(
      (result) => result._tag === "Success" && result.success !== undefined
    );
    expect(claimed).toHaveLength(1);
    const loser = claims.results.find(
      (result) => !(result._tag === "Success" && result.success !== undefined)
    );
    expect(["StoreError", "nothing"]).toContain(
      loser?._tag === "Failure" ? loser.failure._tag : "nothing"
    );
    expect(claims.runs.map((each) => each.state.kind)).toEqual(["running"]);
  });

  test("two workers on separate connections racing for a limit-1 pool never exceed limit 1", async () => {
    const database = await files.open();
    const first = makeSqliteQueueStore({ database, scope: "pool-race" });
    const second = makeSqliteQueueStore({
      database: files.connect(database),
      scope: "pool-race",
    });
    const outcome = await run(
      Effect.gen(function* () {
        yield* first.commit({
          pools: [{ limit: 1, name: "solo", state: "active" }],
        });
        yield* enqueueJob(first, { handler: work, pool: "solo" });
        yield* enqueueJob(first, { handler: work, pool: "solo" });
        const results = yield* Effect.all(
          [
            claimRun(first, { pool: "solo" }),
            claimRun(second, { pool: "solo" }),
          ].map((claim) => Effect.result(claim)),
          { concurrency: "unbounded" }
        );
        return {
          results,
          running: yield* first.listRuns({ pool: "solo", state: "running" }),
        };
      })
    );
    const claimed = outcome.results.filter(
      (result) => result._tag === "Success" && result.success !== undefined
    );
    expect(claimed).toHaveLength(1);
    const loser = outcome.results.find(
      (result) => !(result._tag === "Success" && result.success !== undefined)
    );
    expect(["StoreError", "nothing"]).toContain(
      loser?._tag === "Failure" ? loser.failure._tag : "nothing"
    );
    expect(outcome.running).toHaveLength(1);
  });

  test("SQLite UNIQUE constraint violations map to WriteConflictError while NOT NULL violations stay StoreError", async () => {
    const database = await memory.open();
    await database.run(
      sql`CREATE UNIQUE INDEX queue_jobs_unique_state_test ON queue_jobs (scope, state)`
    );
    const store = makeSqliteQueueStore({ database, scope: "constraints" });
    const uniqueConflict = await run(
      Effect.gen(function* () {
        yield* store.commit({ jobs: [job("jb-1")] });
        return yield* Effect.flip(store.commit({ jobs: [job("jb-2")] }));
      })
    );
    expect(uniqueConflict._tag).toBe("WriteConflictError");

    const notNullFailure = await run(
      Effect.flip(
        store.commit({
          jobs: [
            {
              ...job("jb-bad"),
              state: { kind: undefined as never },
            },
          ],
        })
      )
    );
    expect(notNullFailure._tag).toBe("StoreError");
  });
});
