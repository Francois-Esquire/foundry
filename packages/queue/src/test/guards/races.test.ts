import {
  claimRun,
  type ErrorShape,
  enqueueJob,
  type QueueEvent,
  type RunOutcome,
  StoreError,
  settleRun,
} from "@foundry/queue";
import { createQueueClient } from "@foundry/queue/client";
import { QueueStore, type QueueStoreService } from "@foundry/queue/store";
import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import { Deferred, Effect, Exit, Fiber, Layer, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
  jobIn,
  memoryStore,
  run,
  runsOf,
  until,
  withQueue,
} from "../helpers/queue";
import { libsqlDatabases } from "../helpers/sqlite";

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
          return suspension ?? (yield* Effect.die(new Error("not suspended")));
        })
      )
    );
    const bothRead = await Effect.runPromise(Deferred.make<void>());
    const reads = await Effect.runPromise(Ref.make(0));
    const gated: QueueStoreService = {
      ...store,
      commit: (write) =>
        Effect.andThen(Deferred.await(bothRead), store.commit(write)),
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
        Effect.result(queue.resolveSuspension(suspended.id, value))
      );
    const outcomes = await run(
      Effect.all([resolver("first"), resolver("second")], {
        concurrency: "unbounded",
      })
    );
    expect(
      outcomes.map((outcome) =>
        outcome._tag === "Failure" ? outcome.failure._tag : "resolved"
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
        Effect.andThen(
          Effect.flatMap(
            Ref.updateAndGet(reads, (n) => n + 1),
            (n) =>
              n >= 2 ? Deferred.succeed(bothRead, undefined) : Effect.void
          ),
          Effect.andThen(Deferred.await(bothRead), store.getJob(id))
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
        Effect.andThen(
          Effect.andThen(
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
            const late = yield* Effect.forkChild(
              Effect.result(second.deleteJob(job.id))
            );
            yield* Deferred.await(read);
            yield* first.deleteJob(job.id);
            yield* Deferred.succeed(removed, undefined);
            const result = yield* Fiber.join(late);
            return result._tag === "Failure" ? result.failure._tag : "removed";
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
              const waiting = yield* Effect.forkChild(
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

  it.each(stores)(
    "two queues sharing the %s store enforce a limit-1 pool even when racing on commit",
    async (_, open) => {
      const store = await open();
      const gate = await Effect.runPromise(Deferred.make<void>());
      let active = 0;
      let peak = 0;
      let started = 0;
      let armed = false;
      const bothRead = await Effect.runPromise(Deferred.make<void>());
      const reads = await Effect.runPromise(Ref.make(0));
      const racing: QueueStoreService = {
        ...store,
        getJob: (id) =>
          Effect.suspend(() => {
            if (!armed) {
              return store.getJob(id);
            }
            return Effect.andThen(
              Effect.flatMap(
                Ref.updateAndGet(reads, (n) => n + 1),
                (n) =>
                  n >= 2 ? Deferred.succeed(bothRead, undefined) : Effect.void
              ),
              Effect.andThen(Deferred.await(bothRead), store.getJob(id))
            );
          }),
      };
      const result = await run(
        withQueue(
          racing,
          { pools: [{ limit: 1, name: "solo", state: "active" }] },
          (first) =>
            withQueue(
              racing,
              { pools: [{ limit: 1, name: "solo", state: "active" }] },
              (second) =>
                Effect.gen(function* () {
                  yield* first.configurePool({
                    limit: 1,
                    name: "solo",
                    state: "active",
                  });
                  for (const queue of [first, second]) {
                    yield* queue.register("work", () =>
                      Effect.gen(function* () {
                        started += 1;
                        active += 1;
                        peak = Math.max(peak, active);
                        yield* Deferred.await(gate);
                        active -= 1;
                        return complete("ok");
                      })
                    );
                  }
                  armed = true;
                  const [jobA, jobB] = yield* Effect.all(
                    [
                      first.submit({ handler: work, pool: "solo" }),
                      second.submit({ handler: work, pool: "solo" }),
                    ],
                    { concurrency: "unbounded" }
                  );
                  yield* until(
                    Effect.sync(() => started >= 1),
                    "first job starts"
                  );
                  armed = false;
                  const runningBeforeRelease = (yield* store.listRuns({
                    pool: "solo",
                    state: "running",
                  })).length;
                  yield* Deferred.succeed(gate, undefined);
                  yield* first.awaitJob(jobA.id);
                  yield* TestClock.adjust(500);
                  yield* second.awaitJob(jobB.id);
                  return { peak, runningBeforeRelease };
                })
            )
        )
      );
      expect(result).toEqual({ peak: 1, runningBeforeRelease: 1 });
    }
  );

  it.each(stores)(
    "stateless workers racing on limit-1, unconfigured, and wide pools on the %s store uphold capacity without spurious misses",
    async (_, open) => {
      const store = await open();
      await run(
        Effect.gen(function* () {
          yield* store.commit({
            pools: [
              { limit: 1, name: "solo", state: "active" },
              { limit: 8, name: "wide", state: "active" },
            ],
          });
          yield* enqueueJob(store, { handler: work, pool: "solo" });
          yield* enqueueJob(store, { handler: work, pool: "solo" });

          const makeGated = (parties: number) =>
            Effect.gen(function* () {
              const barrier = yield* Deferred.make<void>();
              const count = yield* Ref.make(0);
              const wrapped: QueueStoreService = {
                ...store,
                getJob: (id) =>
                  Effect.andThen(
                    Effect.flatMap(
                      Ref.updateAndGet(count, (n) => n + 1),
                      (n) =>
                        n >= parties
                          ? Deferred.succeed(barrier, undefined)
                          : Effect.void
                    ),
                    Effect.andThen(Deferred.await(barrier), store.getJob(id))
                  ),
              };
              return wrapped;
            });

          const gatedSolo = yield* makeGated(2);
          const soloClaims = yield* Effect.all(
            [
              claimRun(gatedSolo, { pool: "solo" }),
              claimRun(gatedSolo, { pool: "solo" }),
            ],
            { concurrency: "unbounded" }
          );
          expect(
            soloClaims.filter((claim) => claim !== undefined),
            "at most one claim succeeds in configured limit-1 pool"
          ).toHaveLength(1);
          expect(
            yield* store.listRuns({ pool: "solo", state: "running" }),
            "one running run in solo pool"
          ).toHaveLength(1);

          yield* enqueueJob(store, { handler: work, pool: "unconfigured" });
          yield* enqueueJob(store, { handler: work, pool: "unconfigured" });
          const gatedUnconfigured = yield* makeGated(2);
          const unconfiguredClaims = yield* Effect.all(
            [
              claimRun(gatedUnconfigured, { pool: "unconfigured" }),
              claimRun(gatedUnconfigured, { pool: "unconfigured" }),
            ],
            { concurrency: "unbounded" }
          );
          const wonUnconfigured = unconfiguredClaims.filter(
            (claim) => claim !== undefined
          );
          expect(
            wonUnconfigured,
            "racing unconfigured pool honors default limit 1"
          ).toHaveLength(1);
          if (wonUnconfigured[0] !== undefined) {
            yield* settleRun(
              store,
              wonUnconfigured[0].run.id,
              wonUnconfigured[0].lease,
              Exit.succeed(complete("done"))
            );
          }
          expect(
            yield* claimRun(store, { pool: "unconfigured" }),
            "next unconfigured claim succeeds once slot frees"
          ).toBeDefined();

          for (let index = 0; index < 8; index += 1) {
            yield* enqueueJob(store, { handler: work, pool: "wide" });
          }
          const gatedWide = yield* makeGated(8);
          const wideClaims = yield* Effect.all(
            Array.from({ length: 8 }, () =>
              claimRun(gatedWide, { pool: "wide" })
            ),
            { concurrency: "unbounded" }
          );
          const wideRunIds = new Set(
            wideClaims.flatMap((claim) => (claim ? [claim.run.id] : []))
          );
          expect(
            wideRunIds.size,
            "all 8 concurrent workers claim distinct runs without exhausting conflict retries"
          ).toBe(8);
        })
      );
    }
  );

  it("cancelling a running job interrupts its fiber before starting the next queued job in a limit-1 pool", async () => {
    const store = await memoryStore();
    const order: string[] = [];
    await run(
      withQueue(store, { defaultLimit: 1 }, (queue) =>
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          yield* queue.register("work", ({ job, signal }) =>
            job.input === "first"
              ? Effect.callback<RunOutcome>(() => {
                  signal.addEventListener("abort", () => {
                    order.push("first-aborted");
                  });
                  Deferred.doneUnsafe(started, Exit.void);
                })
              : Effect.sync(() => {
                  order.push("second-started");
                  return complete("second");
                })
          );
          const first = yield* queue.submit({ handler: work, input: "first" });
          const second = yield* queue.submit({
            handler: work,
            input: "second",
          });
          yield* Deferred.await(started);
          yield* queue.cancel(first.id, "stop");
          yield* queue.awaitJob(second.id);
        })
      )
    );
    expect(order, "cancelled fiber aborts before next run starts").toEqual([
      "first-aborted",
      "second-started",
    ]);
  });

  it("cancel racing a retryable failure leaves the job cancelled with no resurrected retry run", async () => {
    const store = await memoryStore();
    const result = await run(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        let injectedRetry = false;
        const racing: QueueStoreService = {
          ...store,
          listRuns: (filter) =>
            Effect.gen(function* () {
              const runs = yield* store.listRuns(filter);
              if (
                !injectedRetry &&
                filter?.jobId !== undefined &&
                runs.some((each) => each.state.kind === "running")
              ) {
                injectedRetry = true;
                const running = runs.find(
                  (each) => each.state.kind === "running"
                );
                if (running?.state.kind === "running") {
                  yield* Effect.orDie(
                    settleRun(
                      store,
                      running.id,
                      running.state.lease,
                      Exit.fail({ message: "raced failure", name: "Error" })
                    )
                  );
                }
              }
              return runs;
            }),
        };

        return yield* withQueue(racing, { syncIntervalMs: 0 }, (queue) =>
          Effect.gen(function* () {
            yield* queue.register("work", ({ run: attempt }) =>
              attempt.attempt === 1
                ? Effect.andThen(
                    Deferred.succeed(started, undefined),
                    Effect.never
                  )
                : Effect.succeed(complete("resurrected"))
            );
            const job = yield* queue.submit({
              handler: work,
              policy: {
                retry: {
                  backoff: { delayMs: 100, kind: "fixed" },
                  maxAttempts: 3,
                },
              },
            });
            yield* Deferred.await(started);
            yield* queue.cancel(job.id, "stop");
            yield* TestClock.adjust(500);
            return {
              job: yield* store.getJob(job.id),
              runs: yield* runsOf(store, job.id),
            };
          })
        );
      })
    );

    expect(result.job?.state, "job ends cancelled").toMatchObject({
      kind: "cancelled",
      reason: "stop",
    });
    expect(
      result.runs.some(
        (each) =>
          each.state.kind === "queued" ||
          each.state.kind === "running" ||
          each.state.kind === "complete"
      ),
      "no retry run left open or completed"
    ).toBe(false);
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
          const draining = yield* Effect.forkChild(queue.drain());
          yield* TestClock.adjust(1000);
          yield* Fiber.join(draining);
          return { calls, job: yield* queue.getJob(job.id) };
        })
      )
    );
    expect(result.calls).toBe(1);
    expect(result.job).toMatchObject({
      state: { kind: "complete", output: "1" },
    });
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
          const draining = yield* Effect.forkChild(queue.drain());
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
            Effect.andThen(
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
            Effect.andThen(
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

describe("handler timeouts", () => {
  it("preserves handler errors tagged TimeoutError before the deadline while still failing true timeouts", async () => {
    const store = await memoryStore();
    const entered = await Effect.runPromise(Deferred.make<void>());
    let timedOutSignal: AbortSignal | undefined;
    const upstreamError = {
      _tag: "TimeoutError",
      message: "upstream timed out",
      name: "UpstreamTimeout",
    } as ErrorShape;

    const result = await run(
      withQueue(store, {}, (queue) =>
        Effect.gen(function* () {
          yield* queue.register("upstream-timeout", () =>
            Effect.fail(upstreamError)
          );
          yield* queue.register("hang", ({ signal }) => {
            timedOutSignal = signal;
            return Effect.andThen(
              Deferred.succeed(entered, undefined),
              Effect.never
            );
          });

          const immediate = yield* queue.submit({
            handler: { name: "upstream-timeout" },
            policy: { timeoutMs: 10_000 },
          });
          const settledImmediate = yield* queue.awaitJob(immediate.id);
          const immediateRuns = yield* runsOf(queue, immediate.id);

          const slow = yield* queue.submit({
            handler: { name: "hang" },
            policy: { timeoutMs: 10_000 },
          });
          yield* Deferred.await(entered);
          yield* TestClock.adjust(10_000);
          const settledSlow = yield* queue.awaitJob(slow.id);

          return { immediateRuns, settledImmediate, settledSlow };
        })
      )
    );

    expect(
      result.settledImmediate.state,
      "preserves source error on job"
    ).toMatchObject({
      error: {
        message: "upstream timed out",
        name: "UpstreamTimeout",
      },
      kind: "failed",
    });
    expect(
      result.immediateRuns[0]?.state,
      "preserves source error on run"
    ).toMatchObject({
      error: {
        message: "upstream timed out",
        name: "UpstreamTimeout",
      },
      kind: "failed",
    });
    expect(
      result.settledSlow.state,
      "maps configured deadline expiry"
    ).toMatchObject({
      error: {
        message: "run exceeded 10000ms",
        name: "timeout",
      },
      kind: "failed",
    });
    expect(timedOutSignal?.aborted, "true timeout aborts handler signal").toBe(
      true
    );
  });
});
