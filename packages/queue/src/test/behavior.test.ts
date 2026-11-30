import { thisProcess } from "@foundry/lib/node/process-identity";
import {
  claimRun,
  enqueueJob,
  type JobId,
  nextWakeAt,
  type QueueEvent,
  type Run,
  type RunId,
  type RunOutcome,
  recoverExpiredLeases,
  StoreError,
  settleRun,
} from "@foundry/queue";
import { createQueueClient } from "@foundry/queue/client";
import { nodeQueueOptions } from "@foundry/queue/node";
import { QueueStore, type QueueStoreService } from "@foundry/queue/store";
import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import {
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Ref,
  Stream,
  TestClock,
} from "effect";
import { describe, expect, it } from "vitest";
import {
  jobIn,
  memoryStore,
  openRunOf,
  run,
  runsOf,
  until,
  withQueue,
} from "./helpers/queue";
import { libsqlDatabases } from "./helpers/sqlite";

const sqlite = libsqlDatabases("memory");

const stores: readonly (readonly [string, () => Promise<QueueStoreService>])[] =
  [
    ["memory", memoryStore],
    [
      "sqlite",
      async () =>
        makeSqliteQueueStore({ database: await sqlite.open(), scope: "queue" }),
    ],
  ];

const work = { name: "work" } as const;

const complete = (output: string | null = null): RunOutcome => ({
  kind: "complete",
  output,
});

const asking = (): Effect.Effect<RunOutcome> =>
  Effect.succeed({
    kind: "suspended",
    suspension: {
      key: "approval",
      kind: "human",
      reason: "ok?",
      request: null,
    },
  });

const dead = { pid: 1, started: "gone" } as const;
const alive = { pid: 2, started: "here" } as const;

const owner = { instanceId: "w-1", pid: 1, started: "now" } as const;

const runningRun = (id: RunId, jobId: JobId, expiresAt?: number): Run => ({
  attempt: 1,
  id,
  jobId,
  pool: "default",
  revision: 1,
  state: {
    kind: "running",
    lease: {
      claimedAt: 0,
      ...(expiresAt === undefined ? {} : { expiresAt }),
      owner,
    },
  },
});

const queuedRun = (id: RunId, jobId: JobId, availableAt: number): Run => ({
  attempt: 1,
  id,
  jobId,
  pool: "default",
  revision: 1,
  state: { availableAt, kind: "queued", queuedAt: 0 },
});

describe("races between queues", () => {
  it("two queues resolving one suspension settle it once and refuse the loser", async () => {
    const store = await memoryStore();
    const suspended = await run(
      withQueue(store, {}, (queue) =>
        Effect.gen(function* () {
          yield* queue.register("work", asking);
          const job = yield* queue.submit({ handler: work });
          yield* jobIn(queue, job.id, "suspended");
          const [suspension] = yield* queue.listSuspensions();
          return suspension ?? (yield* Effect.dieMessage("not suspended"));
        })
      )
    );
    const bothRead = await Effect.runPromise(Deferred.make<void>());
    const reads = await Effect.runPromise(Ref.make(0));
    const gated: QueueStoreService = {
      ...store,
      commit: (write) =>
        Effect.zipRight(Deferred.await(bothRead), store.commit(write)),
      getSuspension: (id) =>
        Effect.tap(store.getSuspension(id), () =>
          Effect.flatMap(
            Ref.updateAndGet(reads, (n) => n + 1),
            (n) =>
              n >= 2 ? Deferred.succeed(bothRead, undefined) : Effect.void
          )
        ),
    };
    const resolver = (value: string) =>
      withQueue(gated, {}, (queue) =>
        Effect.either(queue.resolveSuspension(suspended.id, value))
      );
    const outcomes = await run(
      Effect.all([resolver("first"), resolver("second")], {
        concurrency: "unbounded",
      })
    );
    expect(
      outcomes.map((outcome) =>
        outcome._tag === "Left" ? outcome.left._tag : "resolved"
      )
    ).toEqual(
      expect.arrayContaining(["resolved", "SuspensionAlreadySettledError"])
    );
    expect((await run(store.getSuspension(suspended.id)))?.revision).toBe(1);
  });

  it("two workers claiming one run at once leave it claimed once", async () => {
    const store = await memoryStore();
    const job = await run(enqueueJob(store, { handler: work }));
    const bothRead = await Effect.runPromise(Deferred.make<void>());
    const reads = await Effect.runPromise(Ref.make(0));
    const gated: QueueStoreService = {
      ...store,
      getJob: (id) =>
        Effect.zipRight(
          Effect.flatMap(
            Ref.updateAndGet(reads, (n) => n + 1),
            (n) =>
              n >= 2 ? Deferred.succeed(bothRead, undefined) : Effect.void
          ),
          Effect.zipRight(Deferred.await(bothRead), store.getJob(id))
        ),
    };
    const claims = await run(
      Effect.all([claimRun(gated), claimRun(gated)], {
        concurrency: "unbounded",
      })
    );
    expect(claims.filter((claim) => claim !== undefined)).toHaveLength(1);
    expect((await run(runsOf(store, job.id))).map((r) => r.revision)).toEqual([
      1,
    ]);
  });

  it("refuses a removal whose runs another queue removed after it read them", async () => {
    const store = await memoryStore();
    const read = await Effect.runPromise(Deferred.make<void>());
    const removed = await Effect.runPromise(Deferred.make<void>());
    const stale: QueueStoreService = {
      ...store,
      listSuspensions: (filter) =>
        Effect.zipRight(
          Effect.zipRight(
            Deferred.succeed(read, undefined),
            Deferred.await(removed)
          ),
          store.listSuspensions(filter)
        ),
    };
    const outcome = await run(
      withQueue(store, {}, (first) =>
        withQueue(stale, {}, (second) =>
          Effect.gen(function* () {
            yield* first.register("work", () => Effect.succeed(complete()));
            const job = yield* first.submit({ handler: work });
            yield* first.awaitJob(job.id);
            const late = yield* Effect.fork(
              Effect.either(second.deleteJob(job.id))
            );
            yield* Deferred.await(read);
            yield* first.deleteJob(job.id);
            yield* Deferred.succeed(removed, undefined);
            const result = yield* Fiber.join(late);
            return result._tag === "Left" ? result.left._tag : "removed";
          })
        )
      )
    );
    expect(outcome).toBe("JobNotFoundError");
  });

  it("a job removed by another queue while awaited fails as removed", async () => {
    const store = await memoryStore();
    const result = await run(
      withQueue(store, {}, (owning) =>
        Effect.gen(function* () {
          const events = yield* owning.subscribe;
          const gate = yield* Deferred.make<void>();
          yield* owning.register("work", () =>
            Effect.as(Deferred.await(gate), complete("done"))
          );
          const job = yield* owning.submit({ handler: work });
          return yield* withQueue(store, {}, (watcher) =>
            Effect.gen(function* () {
              const waiting = yield* Effect.fork(
                Effect.flip(watcher.awaitJob(job.id))
              );
              yield* TestClock.adjust(0);
              yield* Deferred.succeed(gate, undefined);
              yield* owning.awaitJob(job.id);
              yield* owning.deleteJob(job.id);
              yield* TestClock.adjust(500);
              const removed = yield* Fiber.join(waiting);
              const [removal] = yield* Stream.runCollect(
                Stream.take(
                  Stream.filter(
                    events,
                    (
                      event
                    ): event is Extract<QueueEvent, { type: "job.removed" }> =>
                      event.type === "job.removed"
                  ),
                  1
                )
              );
              return { removal, removed };
            })
          );
        })
      )
    );
    expect(result.removed._tag).toBe("JobRemovedError");
    expect(result.removal?.job.state.kind).toBe("complete");
    expect(result.removal?.runIds).toHaveLength(1);
  });

  it("sync reloads pool changes another queue persisted while keeping local startup overrides", async () => {
    const store = await memoryStore();
    const result = await run(
      Effect.gen(function* () {
        yield* withQueue(store, {}, (seed) =>
          seed.configurePool({ limit: 4, name: "local", state: "active" })
        );
        return yield* withQueue(
          store,
          { pools: [{ limit: 1, name: "local", state: "active" }] },
          (peer) =>
            withQueue(store, {}, (admin) =>
              Effect.gen(function* () {
                const started = yield* Ref.make(0);
                yield* peer.register("work", () =>
                  Effect.as(
                    Ref.update(started, (n) => n + 1),
                    complete("ok")
                  )
                );
                yield* admin.configurePool({
                  limit: 1,
                  name: "shared",
                  state: "paused",
                });
                yield* store.commit({
                  pools: [{ limit: 0, name: "local", state: "active" }],
                });
                yield* TestClock.adjust(500);
                const submitted = yield* peer.submit({
                  handler: work,
                  pool: "shared",
                });
                const whilePaused = yield* Ref.get(started);
                const local = (yield* peer.pools).find(
                  (pool) => pool.name === "local"
                );
                yield* admin.configurePool({
                  limit: 1,
                  name: "shared",
                  state: "active",
                });
                yield* TestClock.adjust(500);
                yield* peer.awaitJob(submitted.id);
                return {
                  afterResume: yield* Ref.get(started),
                  localLimit: local?.limit,
                  whilePaused,
                };
              })
            )
        );
      })
    );
    expect(result).toEqual({ afterResume: 1, localLimit: 1, whilePaused: 0 });
  });
});

describe("a store that refuses writes", () => {
  it("a settlement refused once is retried, so drain ends with the job complete and the handler run once", async () => {
    const store = await memoryStore();
    let refused = false;
    const flaky: QueueStoreService = {
      ...store,
      commit: (write) =>
        Effect.suspend(() => {
          if (
            !refused &&
            write.runs?.some((each) => each.state.kind === "complete")
          ) {
            refused = true;
            return Effect.fail(new StoreError({ cause: "disk full" }));
          }
          return store.commit(write);
        }),
    };
    const result = await run(
      withQueue(flaky, {}, (queue) =>
        Effect.gen(function* () {
          let calls = 0;
          yield* queue.register("work", () =>
            Effect.sync(() => {
              calls += 1;
              return complete(String(calls));
            })
          );
          const job = yield* queue.submit({ handler: work });
          const draining = yield* Effect.fork(queue.drain());
          yield* TestClock.adjust(1000);
          yield* Fiber.join(draining);
          return { calls, job: yield* queue.getJob(job.id) };
        })
      )
    );
    expect(result.calls).toBe(1);
    expect(result.job?.state).toMatchObject({ kind: "complete", output: "1" });
  });

  it("a settlement the store keeps refusing is given up, leaving the run running for recovery", async () => {
    const store = await memoryStore();
    const refusing: QueueStoreService = {
      ...store,
      commit: (write) =>
        write.runs?.some((each) => each.state.kind === "complete")
          ? Effect.fail(new StoreError({ cause: "moved" }))
          : store.commit(write),
    };
    const result = await run(
      withQueue(refusing, {}, (queue) =>
        Effect.gen(function* () {
          yield* queue.register("work", () => Effect.succeed(complete()));
          const job = yield* queue.submit({ handler: work });
          const draining = yield* Effect.fork(queue.drain());
          yield* TestClock.adjust(10_000);
          yield* Fiber.join(draining);
          return {
            pools: yield* queue.pools,
            runs: yield* queue.listRuns({ jobId: job.id }),
          };
        })
      )
    );
    expect(result.runs.map((each) => each.state.kind)).toEqual(["running"]);
    expect(result.pools).toEqual([]);
  });

  it("a plain async handler persists the checkpoint it awaits and sees a refused save as a rejection", async () => {
    const store = await memoryStore();
    const client = createQueueClient({
      store: Layer.succeed(QueueStore, {
        ...store,
        commit: (write) =>
          write.runs?.some((each) => each.checkpoint === "refused")
            ? Effect.fail(new StoreError({ cause: "refused" }))
            : store.commit(write),
      }),
    });
    try {
      await client.register("work", async (context) => {
        await context.saveCheckpoint("kept");
        const refusal = await Promise.resolve(
          context.saveCheckpoint("refused")
        ).then(
          () => "saved",
          (error: unknown) =>
            error instanceof StoreError ? error._tag : "other"
        );
        return complete(refusal);
      });
      const job = await client.submit({ handler: work });
      await client.drain();
      const [saved] = await client.listRuns({ jobId: job.id });
      expect(saved?.checkpoint).toBe("kept");
      expect((await client.getJob(job.id))?.state).toMatchObject({
        kind: "complete",
        output: "StoreError",
      });
    } finally {
      await client.dispose();
    }
  });

  it("a dispatch scan that fails after a submit keeps the job and starts it on the loop's retry", async () => {
    const store = await memoryStore();
    let failures = 2;
    const flaky: QueueStoreService = {
      ...store,
      listRuns: (filter) =>
        Effect.suspend(() => {
          if (failures > 0 && filter?.state === "queued") {
            failures -= 1;
            return Effect.fail(new StoreError({ cause: "transient scan" }));
          }
          return store.listRuns(filter);
        }),
    };
    const result = await run(
      withQueue(flaky, {}, (queue) =>
        Effect.gen(function* () {
          yield* queue.register("work", () => Effect.succeed(complete("ok")));
          const job = yield* queue.submit({ handler: work });
          yield* until(
            Effect.zipRight(
              TestClock.adjust(1000),
              Effect.map(
                queue.getJob(job.id),
                (found) => found?.state.kind === "complete"
              )
            ),
            "started on the loop's retry"
          );
          return yield* queue.awaitJob(job.id);
        })
      )
    );
    expect(result.state).toMatchObject({ kind: "complete", output: "ok" });
  });

  it("a run whose resolutions cannot be read when it starts fails with a store error", async () => {
    const store = await memoryStore();
    const failing: QueueStoreService = {
      ...store,
      listSuspensions: (filter) =>
        filter?.state === "resolved"
          ? Effect.fail(new StoreError({ cause: "suspensions down" }))
          : store.listSuspensions(filter),
    };
    const job = await run(
      withQueue(failing, {}, (queue) =>
        Effect.gen(function* () {
          yield* queue.register("work", () => Effect.succeed(complete()));
          const submitted = yield* queue.submit({ handler: work });
          return yield* queue.awaitJob(submitted.id);
        })
      )
    );
    expect(job.state).toMatchObject({
      error: { name: "store" },
      kind: "failed",
    });
  });

  it("a lease renewal the store refuses is retried on the next heartbeat without aborting the run", async () => {
    const store = await memoryStore();
    let refusals = 1;
    const flaky: QueueStoreService = {
      ...store,
      commit: (write) =>
        Effect.suspend(() => {
          const renewal =
            (write.events ?? []).length === 0 &&
            (write.runs ?? []).some((each) => each.state.kind === "running");
          if (renewal && refusals > 0) {
            refusals -= 1;
            return Effect.fail(new StoreError({ cause: "busy" }));
          }
          return store.commit(write);
        }),
    };
    const result = await run(
      withQueue(flaky, { leaseTtlMs: 90, syncIntervalMs: 0 }, (queue) =>
        Effect.gen(function* () {
          const signals: AbortSignal[] = [];
          yield* queue.register("long", ({ signal }) =>
            Effect.zipRight(
              Effect.sync(() => signals.push(signal)),
              Effect.never
            )
          );
          const job = yield* queue.submit({ handler: { name: "long" } });
          yield* until(
            Effect.sync(() => signals.length === 1),
            "started"
          );
          yield* TestClock.adjust(30);
          yield* TestClock.adjust(30);
          yield* until(
            Effect.map(
              runsOf(queue, job.id),
              ([each]) =>
                each?.state.kind === "running" &&
                each.state.lease.expiresAt === 150
            ),
            "renewed on the second beat"
          );
          return { aborted: signals[0]?.aborted, refusals };
        })
      )
    );
    expect(result).toEqual({ aborted: false, refusals: 0 });
  });

  it("a claim whose suspension read fails leaves the run queued and the job pending", async () => {
    const store = await memoryStore();
    const failing: QueueStoreService = {
      ...store,
      listSuspensions: () =>
        Effect.fail(new StoreError({ cause: new Error("suspensions down") })),
    };
    const outcome = await run(
      Effect.gen(function* () {
        const job = yield* enqueueJob(store, { handler: work });
        const exit = yield* Effect.exit(
          claimRun(failing, { handlerNames: ["work"] })
        );
        return {
          exit,
          job: yield* store.getJob(job.id),
          runs: yield* store.listRuns({ jobId: job.id }),
        };
      })
    );
    expect(Exit.isFailure(outcome.exit)).toBe(true);
    expect(outcome.runs.map((each) => each.state.kind)).toEqual(["queued"]);
    expect(outcome.job?.state.kind).toBe("pending");
  });

  it("a store whose watermark stops answering leaves the queue running its own work", async () => {
    const store = await memoryStore();
    let reads = 0;
    const flaky: QueueStoreService = {
      ...store,
      watermark: Effect.suspend(() => {
        reads += 1;
        return reads === 1
          ? store.watermark
          : Effect.fail(new StoreError({ cause: "watermark gone" }));
      }),
    };
    const job = await run(
      withQueue(flaky, {}, (queue) =>
        Effect.gen(function* () {
          yield* queue.register("work", () => Effect.succeed(complete("ok")));
          yield* TestClock.adjust(1000);
          const submitted = yield* queue.submit({ handler: work });
          return yield* queue.awaitJob(submitted.id);
        })
      )
    );
    expect(job.state).toMatchObject({ kind: "complete", output: "ok" });
  });

  it("a store without a watermark builds a shared queue that never polls it and leaves runs unowned", async () => {
    const store = await memoryStore();
    const blind: QueueStoreService = {
      ...store,
      capabilities: { watermark: false },
      watermark: Effect.fail(new StoreError({ cause: "no watermark" })),
    };
    const runs = await run(
      withQueue(blind, { ownership: "shared" }, (queue) =>
        Effect.gen(function* () {
          yield* queue.register("work", () => Effect.succeed(complete()));
          const job = yield* queue.submit({ delayMs: 60_000, handler: work });
          yield* TestClock.adjust(5000);
          return yield* queue.listRuns({ jobId: job.id });
        })
      )
    );
    expect(runs.map((each) => each.state)).toEqual([
      { availableAt: 60_000, kind: "queued", queuedAt: 0 },
    ]);
  });
});

describe("data written outside the queue", () => {
  it("cancelling a pending suspension its run is not suspended on cancels that suspension alone", async () => {
    const store = await memoryStore();
    await run(
      store.commit({
        jobs: [
          {
            createdAt: 0,
            handler: work,
            id: "jb-1",
            input: null,
            links: {},
            policy: {},
            pool: "default",
            state: { kind: "pending" },
          },
        ],
        runs: [queuedRun("rn-1", "jb-1", 60_000)],
        suspensions: [
          {
            id: "su-1",
            key: "approval",
            kind: "human",
            reason: "stale",
            request: null,
            revision: 0,
            runId: "rn-1",
            state: { createdAt: 0, kind: "pending" },
          },
        ],
      })
    );
    const result = await run(
      withQueue(store, {}, (queue) =>
        Effect.gen(function* () {
          const cancelled = yield* queue.cancelSuspension("su-1", "withdrawn");
          return { cancelled, run: yield* queue.getRun("rn-1") };
        })
      )
    );
    expect(result.cancelled.state).toMatchObject({
      kind: "cancelled",
      reason: "withdrawn",
    });
    expect(result.run?.state.kind).toBe("queued");
  });

  it("a job stored by an older version with a backoff kind this one does not know retries at once", async () => {
    const store = await memoryStore();
    await run(
      store.commit({
        jobs: [
          {
            createdAt: 0,
            handler: work,
            id: "jb-legacy",
            input: null,
            links: {},
            policy: {
              retry: { backoff: { kind: "legacy" } as never, maxAttempts: 2 },
            },
            pool: "default",
            state: { kind: "pending" },
          },
        ],
        runs: [queuedRun("rn-legacy", "jb-legacy", 0)],
      })
    );
    const runs = await run(
      withQueue(store, {}, (queue) =>
        Effect.gen(function* () {
          yield* queue.register("work", ({ run: attempt }) =>
            attempt.attempt === 1
              ? Effect.fail({ message: "once", name: "Error" })
              : Effect.succeed(complete("retried"))
          );
          yield* queue.awaitJob("jb-legacy");
          return yield* runsOf(queue, "jb-legacy");
        })
      )
    );
    expect(runs.map((each) => each.state.kind)).toEqual(["failed", "complete"]);
    expect(runs[1]?.state.kind === "complete" && runs[1].startedAt).toBe(0);
  });

  it.each(stores)(
    "ordered run lists skip runs without the ordering key and sort ascending on the %s store",
    async (_, open) => {
      const store = await open();
      const lists = await run(
        Effect.gen(function* () {
          yield* store.commit({
            runs: [
              runningRun("rn-no-exp", "jb-1"),
              runningRun("rn-lease-later", "jb-2", 2000),
              runningRun("rn-lease-sooner", "jb-3", 1000),
              queuedRun("rn-due-later", "jb-4", 2000),
              queuedRun("rn-due-sooner", "jb-5", 1000),
            ],
          });
          const ids = (runs: readonly Run[]) => runs.map((each) => each.id);
          return {
            available: ids(yield* store.listRuns({ orderBy: "availableAt" })),
            availableAfter: ids(
              yield* store.listRuns({
                after: { availableAt: 1000, id: "rn-due-sooner" },
                orderBy: "availableAt",
              })
            ),
            dueBy: ids(
              yield* store.listRuns({
                availableBefore: 1500,
                limit: 5,
                state: "queued",
              })
            ),
            expired: ids(
              yield* store.listRuns({
                leaseExpiredBefore: 1500,
                state: "running",
              })
            ),
            lease: ids(
              yield* store.listRuns({
                orderBy: "leaseExpiresAt",
                state: "running",
              })
            ),
            leaseAfter: ids(
              yield* store.listRuns({
                after: { id: "rn-lease-sooner", leaseExpiresAt: 1000 },
                orderBy: "leaseExpiresAt",
              })
            ),
            none: ids(yield* store.listRuns({ limit: 0 })),
            pool: ids(yield* store.listRuns({ pool: "elsewhere" })),
          };
        })
      );
      expect(lists).toEqual({
        available: ["rn-due-sooner", "rn-due-later"],
        availableAfter: ["rn-due-later"],
        dueBy: ["rn-due-sooner"],
        expired: ["rn-lease-sooner"],
        lease: ["rn-lease-sooner", "rn-lease-later"],
        leaseAfter: ["rn-lease-later"],
        none: [],
        pool: [],
      });
    }
  );

  it.each(stores)(
    "a claim pages past 260 runs other workers handle to reach its own, and a bounded scan stops short, on the %s store",
    async (_, open) => {
      const store = await open();
      const result = await run(
        Effect.gen(function* () {
          for (let index = 0; index < 260; index += 1) {
            yield* enqueueJob(store, { handler: { name: "other" } });
          }
          yield* TestClock.adjust(1);
          const mine = yield* enqueueJob(store, { handler: { name: "mine" } });
          const bounded = yield* claimRun(store, {
            handlerNames: ["mine"],
            scanLimit: 64,
          });
          const claimed = yield* claimRun(store, { handlerNames: ["mine"] });
          return { bounded, claimed: claimed?.job.id, mine: mine.id };
        })
      );
      expect(result.bounded).toBeUndefined();
      expect(result.claimed).toBe(result.mine);
    }
  );

  it.each(stores)(
    "lease recovery stops at its limit and passes over runs whose job is gone on the %s store",
    async (_, open) => {
      const store = await open();
      const recovered = await run(
        Effect.gen(function* () {
          const job = yield* enqueueJob(store, { handler: work });
          const claimed = yield* claimRun(store, { leaseTtlMs: 100 });
          yield* store.commit({
            runs: [1, 2, 3].map((n) =>
              runningRun(`rn-orphan-${n}`, `jb-missing-${n}`, 10 + n)
            ),
          });
          const limited = yield* recoverExpiredLeases(store, {
            limit: 1,
            now: 200,
          });
          const rest = yield* recoverExpiredLeases(store, { now: 200 });
          return {
            claimed: claimed?.run.id,
            job: yield* store.getJob(job.id),
            limited,
            rest,
          };
        })
      );
      expect(recovered.limited).toEqual([recovered.claimed]);
      expect(recovered.rest).toEqual([]);
      expect(recovered.job?.state.kind).toBe("failed");
    }
  );

  it.each(stores)(
    "the next wake pages past 260 runs in a paused pool to reach one it can run on the %s store",
    async (_, open) => {
      const store = await open();
      const wake = await run(
        Effect.gen(function* () {
          yield* store.commit({
            pools: [{ limit: 4, name: "paused", state: "paused" }],
          });
          for (let index = 0; index < 260; index += 1) {
            yield* enqueueJob(store, {
              delayMs: 1000,
              handler: work,
              pool: "paused",
            });
          }
          const onlyPaused = yield* nextWakeAt(store);
          yield* enqueueJob(store, {
            delayMs: 5000,
            handler: work,
            pool: "unconfigured",
          });
          return { onlyPaused, wakeAt: yield* nextWakeAt(store) };
        })
      );
      expect(wake).toEqual({ onlyPaused: undefined, wakeAt: 5000 });
    }
  );
});

describe("recovery and retirement", () => {
  it("recovery trusts a process is alive unless told otherwise, by the queue's options or per call", async () => {
    const store = await memoryStore();
    const foreign = { pid: 999_999, started: "foreign" } as const;
    const summary = await run(
      Effect.gen(function* () {
        yield* withQueue(store, { identity: foreign }, (queue) =>
          Effect.gen(function* () {
            const started = yield* Deferred.make<void>();
            yield* queue.register("work", () =>
              Effect.zipRight(
                Deferred.succeed(started, undefined),
                Effect.never
              )
            );
            yield* queue.submit({ handler: work });
            yield* Deferred.await(started);
          })
        );
        const conservative = yield* withQueue(store, {}, (queue) =>
          queue.recover()
        );
        return yield* withQueue(
          store,
          { isOwnerGone: (gone) => gone.started === foreign.started },
          (queue) =>
            Effect.gen(function* () {
              const overridden = yield* queue.recover({
                isOwnerGone: () => false,
              });
              const recovered = yield* queue.recover();
              return { conservative, overridden, recovered };
            })
        );
      })
    );
    expect(summary.conservative.interrupted).toEqual([]);
    expect(summary.overridden.interrupted).toEqual([]);
    expect(summary.recovered.interrupted).toHaveLength(1);
  });

  it("recovery interrupts runs whose owner is gone, retries them, and adopts their queued runs", async () => {
    const store = await memoryStore();
    const result = await run(
      Effect.gen(function* () {
        const before = yield* withQueue(
          store,
          { defaultLimit: Number.POSITIVE_INFINITY, identity: dead },
          (queue) =>
            Effect.gen(function* () {
              let running = 0;
              yield* queue.register("work", () =>
                Effect.zipRight(
                  Effect.sync(() => {
                    running += 1;
                  }),
                  Effect.never
                )
              );
              const retried = yield* queue.submit({
                handler: work,
                policy: { retry: { maxAttempts: 2 } },
              });
              const failed = yield* queue.submit({ handler: work });
              const delayed = yield* queue.submit({
                delayMs: 60_000,
                handler: work,
              });
              yield* until(
                Effect.sync(() => running === 2),
                "both running"
              );
              return { delayed, failed, retried };
            })
        );
        return yield* withQueue(store, { identity: alive }, (queue) =>
          Effect.gen(function* () {
            yield* queue.register("work", () =>
              Effect.succeed(complete("redone"))
            );
            const summary = yield* queue.recover({
              isOwnerGone: (gone) => gone.started === dead.started,
            });
            yield* TestClock.adjust(60_000);
            return {
              delayed: yield* queue.awaitJob(before.delayed.id),
              failed: yield* queue.awaitJob(before.failed.id),
              retried: yield* queue.awaitJob(before.retried.id),
              retriedRuns: yield* runsOf(queue, before.retried.id),
              summary,
            };
          })
        );
      })
    );
    expect(result.summary.interrupted).toHaveLength(2);
    expect(result.summary.adopted).toHaveLength(2);
    expect(result.retriedRuns.map((each) => each.state.kind)).toEqual([
      "interrupted",
      "complete",
    ]);
    expect(result.retried.state).toMatchObject({ output: "redone" });
    expect(result.failed.state).toMatchObject({
      error: { name: "interrupted" },
      kind: "failed",
    });
    expect(result.delayed.state.kind).toBe("complete");
  });

  it("abandoning a running run that another, dead queue drove fails it without retry", async () => {
    const store = await memoryStore();
    const result = await run(
      Effect.gen(function* () {
        const job = yield* withQueue(store, { identity: dead }, (queue) =>
          Effect.gen(function* () {
            const started = yield* Deferred.make<void>();
            yield* queue.register("work", () =>
              Effect.zipRight(
                Deferred.succeed(started, undefined),
                Effect.never
              )
            );
            const submitted = yield* queue.submit({
              handler: work,
              policy: { retry: { maxAttempts: 3 } },
              runId: "rn-chosen",
            });
            yield* Deferred.await(started);
            return submitted;
          })
        );
        return yield* withQueue(store, { identity: alive }, (queue) =>
          Effect.gen(function* () {
            const abandoned = yield* queue.abandon("rn-chosen", {
              message: "its process exited",
              name: "Interrupted",
            });
            return { abandoned, job: yield* queue.getJob(job.id) };
          })
        );
      })
    );
    expect(result.abandoned.state).toMatchObject({
      error: { message: "its process exited" },
      kind: "failed",
      retryable: false,
    });
    expect(result.job?.state).toMatchObject({
      kind: "failed",
      lastRunId: "rn-chosen",
    });
  });

  it("closing a queue starts none of its queued runs", async () => {
    const store = await memoryStore();
    const started: unknown[] = [];
    await run(
      withQueue(store, {}, (queue) =>
        Effect.gen(function* () {
          yield* queue.register("work", (context) =>
            Effect.zipRight(
              Effect.sync(() => started.push(context.job.input)),
              Effect.never
            )
          );
          yield* queue.submit({ handler: work, input: "first" });
          yield* queue.submit({ handler: work, input: "second" });
          yield* until(
            Effect.sync(() => started.length === 1),
            "first runs"
          );
        })
      )
    );
    const runs = await run(store.listRuns());
    expect(started).toEqual(["first"]);
    expect(runs.map((each) => each.state.kind).sort()).toEqual([
      "queued",
      "running",
    ]);
  });

  it("retry and resumed runs are left unowned for any live queue to pick up", async () => {
    const store = await memoryStore();
    const runs = await run(
      withQueue(store, {}, (queue) =>
        Effect.gen(function* () {
          yield* queue.register("work", (context) => {
            if (context.job.input === "flaky") {
              return Effect.fail({ message: "boom", name: "Error" });
            }
            return context.resolutions.has("approval")
              ? Effect.succeed(complete("resumed"))
              : asking();
          });
          const flaky = yield* queue.submit({
            handler: work,
            input: "flaky",
            policy: {
              retry: {
                backoff: { delayMs: 60_000, kind: "fixed" },
                maxAttempts: 2,
              },
            },
          });
          const asked = yield* queue.submit({ handler: work });
          yield* jobIn(queue, asked.id, "suspended");
          yield* until(
            Effect.map(runsOf(queue, flaky.id), (all) => all.length === 2),
            "retry queued"
          );
          yield* queue.pause;
          const [suspension] = yield* queue.listSuspensions({
            state: "pending",
          });
          yield* queue.resolveSuspension(suspension?.id ?? "su-none", true);
          return [
            ...(yield* queue.listRuns({ jobId: flaky.id })),
            ...(yield* queue.listRuns({ jobId: asked.id })),
          ].filter((each) => each.state.kind === "queued");
        })
      )
    );
    expect(runs).toHaveLength(2);
    for (const each of runs) {
      expect(each.state).not.toHaveProperty("owner");
    }
  });

  it("retiring refuses new top-level work, runs the children of its running parents itself, and hands queued runs to a successor", async () => {
    const result = await run(
      withQueue(await memoryStore(), { defaultLimit: 1 }, (queue) =>
        Effect.gen(function* () {
          const gate = yield* Deferred.make<void>();
          yield* queue.register("work", (context) =>
            Effect.gen(function* () {
              if (context.job.input !== "parent") {
                return complete();
              }
              yield* Deferred.await(gate);
              const child = yield* Effect.orDie(
                queue.submit({
                  handler: work,
                  links: { parentRunId: context.run.id },
                })
              );
              return complete(child.id);
            })
          );
          const parent = yield* queue.submit({
            handler: work,
            input: "parent",
          });
          const queued = yield* queue.submit({ handler: work, input: "later" });
          const events = yield* queue.subscribe;
          const handOver = yield* Effect.fork(
            Stream.runHead(
              Stream.filter(events, (event) => event.type === "run.handed_over")
            )
          );
          const handedOver = yield* queue.retire(alive);
          const refused = yield* Effect.flip(queue.submit({ handler: work }));
          yield* Deferred.succeed(gate, undefined);
          const settled = yield* queue.awaitJob(parent.id);
          const child =
            settled.state.kind === "complete" ? settled.state.output : null;
          return {
            childJob: yield* queue.awaitJob(child as JobId),
            handedOver,
            handOver: yield* Fiber.join(handOver),
            queued: yield* queue.listRuns({ jobId: queued.id }),
            refused,
          };
        })
      )
    );
    expect(result.refused._tag).toBe("QueueRetiringError");
    expect(result.childJob.state.kind).toBe("complete");
    expect(result.handedOver).toEqual(result.queued.map((each) => each.id));
    expect(result.queued[0]?.state).toMatchObject({
      kind: "queued",
      owner: alive,
    });
    expect(result.handOver._tag).toBe("Some");
  });

  it("retiring keeps the queued children of a running parent and finishes them, handing over only other queued runs", async () => {
    const result = await run(
      withQueue(await memoryStore(), {}, (queue) =>
        Effect.gen(function* () {
          const spawned = yield* Deferred.make<readonly JobId[]>();
          const childGate = yield* Deferred.make<void>();
          yield* queue.configurePool({ limit: 1, name: "b", state: "active" });
          yield* queue.register("work", (context) =>
            Effect.gen(function* () {
              if (context.job.input === "child") {
                yield* Deferred.await(childGate);
                return complete();
              }
              if (context.job.input !== "parent") {
                return complete();
              }
              const children = yield* Effect.all(
                [0, 1].map(() =>
                  Effect.orDie(
                    queue.submit({
                      handler: work,
                      input: "child",
                      links: { parentRunId: context.run.id },
                      pool: "b",
                    })
                  )
                )
              );
              yield* Deferred.succeed(
                spawned,
                children.map((each) => each.id)
              );
              for (const each of children) {
                yield* Effect.orDie(queue.awaitJob(each.id));
              }
              return complete();
            })
          );
          const parent = yield* queue.submit({
            handler: work,
            input: "parent",
            pool: "a",
          });
          const children = yield* Deferred.await(spawned);
          const later = yield* queue.submit({
            handler: work,
            input: "later",
            pool: "b",
          });
          const handedOver = yield* queue.retire(alive);
          yield* Deferred.succeed(childGate, undefined);
          return {
            childJobs: yield* Effect.all(
              children.map((id) => queue.awaitJob(id))
            ),
            handedOver,
            later: yield* queue.listRuns({ jobId: later.id }),
            settled: yield* queue.awaitJob(parent.id),
          };
        })
      )
    );
    expect(result.settled.state.kind).toBe("complete");
    expect(result.childJobs.map((job) => job.state.kind)).toEqual([
      "complete",
      "complete",
    ]);
    expect(result.handedOver).toEqual(result.later.map((each) => each.id));
  });

  it("a retiring queue starts none of the runs it hands to its own process", async () => {
    const self = thisProcess();
    const runs = await run(
      withQueue(
        await memoryStore(),
        nodeQueueOptions({ defaultLimit: 1 }),
        (queue) =>
          Effect.gen(function* () {
            const gate = yield* Deferred.make<void>();
            yield* queue.register("work", (context) =>
              context.job.input === "first"
                ? Effect.as(Deferred.await(gate), complete())
                : Effect.succeed(complete())
            );
            const first = yield* queue.submit({
              handler: work,
              input: "first",
            });
            const later = yield* queue.submit({
              handler: work,
              input: "later",
            });
            yield* queue.retire(self);
            yield* Deferred.succeed(gate, undefined);
            yield* queue.awaitJob(first.id);
            yield* queue.drainUntilIdle();
            return yield* queue.listRuns({ jobId: later.id });
          })
      )
    );
    expect(runs.map((each) => each.state)).toMatchObject([
      { kind: "queued", owner: self },
    ]);
  });
});

describe("leases and idling", () => {
  it("recovery frees the local slot and interrupts the local fiber of an expired lease, even without store sync", async () => {
    const result = await run(
      withQueue(
        await memoryStore(),
        {
          defaultLimit: 1,
          leaseHeartbeatMs: 0,
          leaseTtlMs: 10,
          syncIntervalMs: 0,
        },
        (queue) =>
          Effect.gen(function* () {
            const started = yield* Deferred.make<void>();
            yield* queue.register("hang", () =>
              Effect.zipRight(
                Deferred.succeed(started, undefined),
                Effect.never
              )
            );
            yield* queue.register("fast", () => Effect.succeed(complete("ok")));
            yield* queue.submit({ handler: { name: "hang" } });
            yield* Deferred.await(started);
            yield* TestClock.adjust(20);
            const summary = yield* queue.recover();
            const pools = yield* queue.pools;
            const next = yield* queue.submit({ handler: { name: "fast" } });
            return { done: yield* queue.awaitJob(next.id), pools, summary };
          })
      )
    );
    expect(result.summary.interrupted).toHaveLength(1);
    expect(
      result.pools.find((pool) => pool.name === "default")?.active ?? 0
    ).toBe(0);
    expect(result.done.state).toMatchObject({ kind: "complete", output: "ok" });
  });

  it("a handler that never yields is interrupted when its lease is lost and its slot is freed", async () => {
    const store = await memoryStore();
    const finished = await run(
      withQueue(
        store,
        {
          leaseHeartbeatMs: 50,
          leaseTtlMs: 120,
          pools: [{ limit: 1, name: "solo", state: "active" }],
          syncIntervalMs: 0,
        },
        (queue) =>
          Effect.gen(function* () {
            const started = yield* Deferred.make<void>();
            yield* queue.register("hang", () =>
              Effect.zipRight(
                Deferred.succeed(started, undefined),
                Effect.never
              )
            );
            yield* queue.register("next", () => Effect.succeed(complete("ok")));
            const first = yield* queue.submit({
              handler: { name: "hang" },
              pool: "solo",
            });
            yield* Deferred.await(started);
            const next = yield* queue.submit({
              handler: { name: "next" },
              pool: "solo",
            });
            const [running] = yield* store.listRuns({ jobId: first.id });
            if (running?.state.kind === "running") {
              yield* settleRun(
                store,
                running.id,
                running.state.lease,
                Exit.succeed(complete("stolen"))
              );
            }
            yield* TestClock.adjust(60);
            return yield* queue.awaitJob(next.id);
          })
      )
    );
    expect(finished.state.kind).toBe("complete");
  });

  it("drainUntilIdle waits for retried and spawned jobs, and its grace period interrupts what is stuck without pausing admission", async () => {
    const store = await memoryStore();
    const result = await run(
      withQueue(store, { defaultLimit: 1 }, (queue) =>
        Effect.gen(function* () {
          const completed: string[] = [];
          let flakyAttempts = 0;
          yield* queue.register("parent", () =>
            Effect.as(
              Effect.orDie(
                queue.submit({ handler: { name: "child" }, input: "spawned" })
              ),
              complete("parent")
            )
          );
          yield* queue.register("child", ({ job }) =>
            Effect.suspend(() => {
              if (job.input === "flaky" && flakyAttempts === 0) {
                flakyAttempts += 1;
                return Effect.fail({ message: "once", name: "Error" });
              }
              completed.push(String(job.input));
              return Effect.succeed(complete("child"));
            })
          );
          yield* queue.register("hang", () => Effect.never);
          yield* enqueueJob(store, { handler: { name: "unregistered" } });
          yield* queue.submit({ handler: { name: "parent" } });
          yield* queue.submit({
            handler: { name: "child" },
            input: "flaky",
            policy: {
              retry: {
                backoff: { delayMs: 20, kind: "fixed" },
                maxAttempts: 2,
              },
            },
          });
          const idle = yield* Effect.fork(queue.drainUntilIdle());
          yield* until(
            Effect.sync(() => completed.length === 1),
            "spawned child ran"
          );
          yield* TestClock.adjust(20);
          yield* Fiber.join(idle);
          const stuck = yield* queue.submit({ handler: { name: "hang" } });
          const grace = yield* Effect.fork(queue.drainUntilIdle(100));
          yield* TestClock.adjust(100);
          yield* Fiber.join(grace);
          const after = yield* queue.submit({
            handler: { name: "child" },
            input: "after",
          });
          return {
            after: (yield* queue.awaitJob(after.id)).state.kind,
            completed: [...completed].sort(),
            stuck: (yield* queue.getJob(stuck.id))?.state.kind,
          };
        })
      )
    );
    expect(result).toEqual({
      after: "complete",
      completed: ["after", "flaky", "spawned"],
      stuck: "failed",
    });
  });

  it("abandoning a run another worker claimed fails it", async () => {
    const store = await memoryStore();
    const state = await run(
      withQueue(store, {}, (queue) =>
        Effect.gen(function* () {
          const job = yield* enqueueJob(store, { handler: work });
          yield* claimRun(store);
          return (yield* queue.abandon(yield* openRunOf(queue, job.id), {
            message: "gone",
            name: "Lost",
          })).state.kind;
        })
      )
    );
    expect(state).toBe("failed");
  });
});
