import {
  cancelJob,
  claimRun,
  enqueueJob,
  type RunOutcome,
} from "@foundry/queue";
import { nodeQueueOptions } from "@foundry/queue/node";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
  memoryStore,
  openRunOf,
  run,
  until,
  withQueue,
} from "../helpers/queue";

const work = { name: "work" } as const;

const complete = (output: string | null = null): RunOutcome => ({
  kind: "complete",
  output,
});

describe("cancellation finalizers, union capacity, startup pools, and lossless tombstones", () => {
  it("cancel holds limit-1 capacity until the cancelled handler finalizer finishes, locally and across peer queues", async () => {
    const store = await memoryStore();
    const events: string[] = [];
    const started = await Effect.runPromise(Deferred.make<void>());
    const cleanupEntered = await Effect.runPromise(Deferred.make<void>());
    const releaseCleanup = await Effect.runPromise(Deferred.make<void>());

    await run(
      withQueue(
        store,
        {
          pools: [{ limit: 1, name: "solo", state: "active" }],
          syncIntervalMs: 50,
        },
        (first) =>
          withQueue(
            store,
            {
              pools: [{ limit: 1, name: "solo", state: "active" }],
              syncIntervalMs: 50,
            },
            (second) =>
              Effect.gen(function* () {
                const handler = ({
                  job,
                }: {
                  readonly job: { readonly input: unknown };
                }) =>
                  job.input === "first"
                    ? Effect.andThen(
                        Deferred.succeed(started, undefined),
                        Effect.never
                      ).pipe(
                        Effect.onInterrupt(() =>
                          Effect.gen(function* () {
                            events.push("cleanup-entered");
                            yield* Deferred.succeed(cleanupEntered, undefined);
                            yield* Deferred.await(releaseCleanup);
                            events.push("cleanup-finished");
                          })
                        )
                      )
                    : Effect.sync(() => {
                        events.push("second-started");
                        return complete("second");
                      });

                yield* first.register("work", handler);
                yield* second.register("work", handler);

                const job1 = yield* first.submit({
                  handler: work,
                  input: "first",
                  pool: "solo",
                });
                const job2 = yield* second.submit({
                  handler: work,
                  input: "second",
                  pool: "solo",
                });
                yield* Deferred.await(started);

                const cancelling = yield* Effect.forkChild(
                  first.cancel(job1.id, "stop")
                );
                yield* Deferred.await(cleanupEntered);
                yield* TestClock.adjust(500);
                expect(
                  events,
                  "second job must not start while first handler finalizer is still running"
                ).toEqual(["cleanup-entered"]);

                yield* Deferred.succeed(releaseCleanup, undefined);
                yield* Fiber.join(cancelling);
                yield* TestClock.adjust(500);
                yield* second.awaitJob(job2.id);
              })
          )
      )
    );

    expect(events).toEqual([
      "cleanup-entered",
      "cleanup-finished",
      "second-started",
    ]);
  });

  it("interrupting a cancel caller returns promptly while still interrupting the handler and settling the job cancelled", async () => {
    const store = await memoryStore();
    const started = await Effect.runPromise(Deferred.make<void>());
    const cleanupEntered = await Effect.runPromise(Deferred.make<void>());
    const releaseCleanup = await Effect.runPromise(Deferred.make<void>());

    const result = await run(
      withQueue(store, { defaultLimit: 1, syncIntervalMs: 0 }, (queue) =>
        Effect.gen(function* () {
          yield* queue.register("work", () =>
            Effect.andThen(
              Deferred.succeed(started, undefined),
              Effect.never
            ).pipe(
              Effect.onInterrupt(() =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(cleanupEntered, undefined);
                  yield* Deferred.await(releaseCleanup);
                })
              )
            )
          );
          const job = yield* queue.submit({ handler: work });
          yield* Deferred.await(started);

          const cancelFiber = yield* Effect.forkChild(
            queue.cancel(job.id, "caller-timed-out")
          );
          yield* Deferred.await(cleanupEntered);
          yield* Fiber.interrupt(cancelFiber);

          yield* Deferred.succeed(releaseCleanup, undefined);
          const settled = yield* queue.awaitJob(job.id);
          yield* until(
            Effect.map(
              queue.pools,
              (pools) =>
                (pools.find((pool) => pool.name === "default")?.active ?? 0) ===
                0
            ),
            "slot released after background cancellation completes"
          );
          return settled;
        })
      )
    );

    expect(result.state).toMatchObject({
      kind: "cancelled",
      reason: "caller-timed-out",
    });
  });

  it("union capacity counts a local finalizing slot together with a remote running run on a limit-2 pool", async () => {
    const store = await memoryStore();
    const events: string[] = [];
    const started = await Effect.runPromise(Deferred.make<void>());
    const cleanupEntered = await Effect.runPromise(Deferred.make<void>());
    const releaseCleanup = await Effect.runPromise(Deferred.make<void>());

    await run(
      withQueue(
        store,
        {
          pools: [{ limit: 2, name: "pair", state: "active" }],
          syncIntervalMs: 50,
        },
        (queue) =>
          Effect.gen(function* () {
            yield* queue.register("work", ({ job }) => {
              if (job.input === "local-1") {
                return Effect.andThen(
                  Deferred.succeed(started, undefined),
                  Effect.never
                ).pipe(
                  Effect.onInterrupt(() =>
                    Effect.gen(function* () {
                      events.push("local-1-cleanup-entered");
                      yield* Deferred.succeed(cleanupEntered, undefined);
                      yield* Deferred.await(releaseCleanup);
                      events.push("local-1-cleanup-finished");
                    })
                  )
                );
              }
              return Effect.sync(() => {
                events.push(`started:${String(job.input)}`);
                return complete("ok");
              });
            });

            const local1 = yield* queue.submit({
              handler: work,
              input: "local-1",
              pool: "pair",
            });
            yield* Deferred.await(started);

            yield* enqueueJob(store, {
              handler: { name: "remote" },
              pool: "pair",
            });
            const remoteClaim = yield* claimRun(store, {
              handlerNames: ["remote"],
              pool: "pair",
            });
            expect(remoteClaim, "remote worker claims slot 2").toBeDefined();

            const queued = yield* queue.submit({
              handler: work,
              input: "queued-3",
              pool: "pair",
            });

            // Remote cancels local1 in the store while its local finalizer blocks:
            // store now has only 1 running run (remoteClaim), while local queue holds 1 finalizing slot (local1).
            yield* cancelJob(store, local1.id, "remote-cancel");
            yield* TestClock.adjust(50);
            yield* Deferred.await(cleanupEntered);
            yield* TestClock.adjust(200);

            expect(
              events,
              "queued-3 must not start while local-1 finalizer + remote run occupy both slots"
            ).toEqual(["local-1-cleanup-entered"]);

            yield* Deferred.succeed(releaseCleanup, undefined);
            yield* queue.awaitJob(queued.id);
          })
      )
    );

    expect(events).toEqual([
      "local-1-cleanup-entered",
      "local-1-cleanup-finished",
      "started:queued-3",
    ]);
  });

  it("persists unconfigured Queue startup pools so stateless workers agree on pool limits without clobbering existing rows", async () => {
    const store = await memoryStore();
    await run(
      Effect.gen(function* () {
        yield* store.commit({
          pools: [{ limit: 4, name: "existing", state: "active" }],
        });
        yield* withQueue(
          store,
          {
            pools: [
              { limit: 2, name: "startup-wide", state: "active" },
              { limit: 1, name: "existing", state: "active" },
            ],
          },
          () => Effect.void
        );
        for (let index = 0; index < 3; index += 1) {
          yield* enqueueJob(store, { handler: work, pool: "startup-wide" });
        }
        const first = yield* claimRun(store, { pool: "startup-wide" });
        const second = yield* claimRun(store, { pool: "startup-wide" });
        const third = yield* claimRun(store, { pool: "startup-wide" });
        const pools = new Map(
          (yield* store.listPools).map((pool) => [pool.name, pool])
        );
        expect(first, "first claim in startup-wide").toBeDefined();
        expect(second, "second claim in startup-wide").toBeDefined();
        expect(third, "third claim blocked at limit 2").toBeUndefined();
        expect(
          pools.get("existing")?.limit,
          "pre-existing stored pool row preserved"
        ).toBe(4);
      })
    );
  });

  it("closed queue tombstones survive 5,000 subsequent queue closures so orphaned active leases still recover promptly", async () => {
    const store = await memoryStore();
    const result = await run(
      Effect.gen(function* () {
        const orphanJob = yield* withQueue(
          store,
          nodeQueueOptions({ leaseHeartbeatMs: 0, leaseTtlMs: 30_000 }),
          (first) =>
            Effect.gen(function* () {
              const started = yield* Deferred.make<void>();
              yield* first.register("work", () =>
                Effect.andThen(
                  Deferred.succeed(started, undefined),
                  Effect.never
                )
              );
              const submitted = yield* first.submit({ handler: work });
              yield* Deferred.await(started);
              return submitted;
            })
        );
        const orphanRunId = yield* openRunOf(store, orphanJob.id);

        for (let index = 0; index < 5000; index += 1) {
          yield* withQueue(
            store,
            nodeQueueOptions({
              leaseHeartbeatMs: 0,
              leaseTtlMs: 30_000,
              syncIntervalMs: 0,
            }),
            () => Effect.void
          );
        }

        const summary = yield* withQueue(store, nodeQueueOptions(), (peer) =>
          peer.recover()
        );
        return { orphanRunId, summary };
      })
    );

    expect(result.summary.interrupted).toEqual([result.orphanRunId]);
  });
});
