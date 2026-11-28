import {
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  TestClock,
  TestContext,
} from "effect";
import { afterEach, describe, expect, it } from "vitest";
import {
  claimRun,
  enqueueJob,
  type JobId,
  Queue,
  type RunId,
  recoverExpiredLeases,
  renewLease,
  settleRun,
  yieldRun,
} from "../index";
import { QueueStore, type QueueStoreService } from "../store/index";
import { makeMemoryQueueStore } from "../store/memory";
import { makeSqliteQueueStore } from "../store/sqlite";
import { closeDatabases, openDatabase } from "./helpers/sqlite";

afterEach(closeDatabases);

const inTestClock = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(effect.pipe(Effect.provide(TestContext.TestContext)));

describe("Queue cloud-readiness fixes", () => {
  it.each(["memory", "sqlite"] as const)(
    "filters and orders runs via RunFilter bounds and lease_expires_at in %s store",
    async (kind) => {
      const store =
        kind === "sqlite"
          ? makeSqliteQueueStore({
              database: await openDatabase(),
              scope: `queue-filter-${kind}`,
            })
          : await Effect.runPromise(makeMemoryQueueStore);

      const res = await inTestClock(
        Effect.gen(function* () {
          yield* enqueueJob(store, {
            delayMs: 500,
            handler: { name: "h" },
            pool: "p1",
          });
          yield* enqueueJob(store, {
            delayMs: 100,
            handler: { name: "h" },
            pool: "p1",
          });
          yield* enqueueJob(store, {
            delayMs: 50,
            handler: { name: "h" },
            pool: "p2",
          });

          const dueP1 = yield* store.listRuns({
            availableBefore: 200,
            limit: 1,
            orderBy: "availableAt",
            pool: "p1",
            state: "queued",
          });
          yield* TestClock.adjust(Duration.millis(150));
          const claimed = yield* claimRun(store, {
            leaseTtlMs: 100,
            pool: "p1",
            scanLimit: 10,
          });
          expect(claimed).toBeDefined();
          if (!claimed) {
            return { dueP1, expired: [], renewed: undefined };
          }
          const renewed = yield* renewLease(
            store,
            claimed.run.id,
            claimed.lease,
            { leaseTtlMs: 300 }
          );
          yield* TestClock.adjust(Duration.millis(400));
          const expired = yield* recoverExpiredLeases(store, { limit: 10 });
          return { dueP1, expired, renewed };
        })
      );

      expect(res.dueP1).toHaveLength(1);
      expect(res.renewed?.expiresAt).toBe(450);
      expect(res.expired).toHaveLength(1);
    }
  );

  it("skips background watermark polling when store.capabilities.watermark is false", async () => {
    const inner = await Effect.runPromise(makeMemoryQueueStore);
    let watermarkCalls = 0;
    const noWatermarkStore: QueueStoreService = {
      ...inner,
      capabilities: { watermark: false },
      watermark: Effect.sync(() => {
        watermarkCalls += 1;
        return 0;
      }),
    };
    const layer = Queue.layer({ syncIntervalMs: 10 }).pipe(
      Layer.provide(Layer.succeed(QueueStore, noWatermarkStore))
    );
    await inTestClock(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Queue;
          yield* TestClock.adjust(Duration.millis(50));
        }).pipe(Effect.provide(layer))
      )
    );
    expect(watermarkCalls).toBe(0);
  });

  it("heartbeats leases in dispatcher and aborts handler signal if lease is lost", async () => {
    const store = await Effect.runPromise(makeMemoryQueueStore);
    const layer = Queue.layer({
      leaseHeartbeatMs: 50,
      leaseTtlMs: 120,
      syncIntervalMs: 0,
    }).pipe(Layer.provide(Layer.succeed(QueueStore, store)));

    const result = await inTestClock(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* Queue;
          const started = yield* Deferred.make<void>();
          const aborted = yield* Deferred.make<boolean>();
          yield* queue.register("work", (ctx) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              ctx.signal.addEventListener("abort", () => {
                Effect.runFork(Deferred.succeed(aborted, true));
              });
              yield* Deferred.await(aborted);
              return { kind: "complete" as const, output: "aborted" };
            })
          );
          const job = yield* queue.submit({ handler: { name: "work" } });
          yield* Deferred.await(started);

          yield* TestClock.adjust(Duration.millis(150));
          const [running] = yield* store.listRuns({ jobId: job.id });
          const extendedExpiry =
            running?.state.kind === "running"
              ? running.state.lease.expiresAt
              : undefined;

          if (running?.state.kind === "running") {
            yield* settleRun(
              store,
              running.id,
              running.state.lease,
              Exit.succeed({ kind: "complete", output: "stolen" })
            );
          }
          yield* TestClock.adjust(Duration.millis(60));
          return {
            aborted: yield* Deferred.await(aborted),
            extendedExpiry,
          };
        }).pipe(Effect.provide(layer))
      )
    );

    expect(result.extendedExpiry).toBeGreaterThan(120);
    expect(result.aborted).toBe(true);
  });

  it("interrupts an Effect.never handler on lease loss and releases its capacity slot", async () => {
    const store = await Effect.runPromise(makeMemoryQueueStore);
    const layer = Queue.layer({
      leaseHeartbeatMs: 50,
      leaseTtlMs: 120,
      pools: [{ limit: 1, name: "solo", state: "active" }],
      syncIntervalMs: 0,
    }).pipe(Layer.provide(Layer.succeed(QueueStore, store)));

    const secondFinished = await inTestClock(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* Queue;
          const firstStarted = yield* Deferred.make<void>();
          const secondDone = yield* Deferred.make<boolean>();
          yield* queue.register("hang", () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(firstStarted, undefined);
              return yield* Effect.never;
            })
          );
          yield* queue.register("next", () =>
            Effect.as(Deferred.succeed(secondDone, true), {
              kind: "complete" as const,
              output: "ok",
            })
          );
          const first = yield* queue.submit({
            handler: { name: "hang" },
            pool: "solo",
          });
          yield* Deferred.await(firstStarted);
          yield* queue.submit({ handler: { name: "next" }, pool: "solo" });

          const [running] = yield* store.listRuns({ jobId: first.id });
          if (running?.state.kind === "running") {
            yield* settleRun(
              store,
              running.id,
              running.state.lease,
              Exit.succeed({ kind: "complete", output: "stolen" })
            );
          }
          yield* TestClock.adjust(Duration.millis(60));
          return yield* Deferred.await(secondDone);
        }).pipe(Effect.provide(layer))
      )
    );
    expect(secondFinished).toBe(true);
  });

  it.each(["memory", "sqlite"] as const)(
    "keyset-paginates claimRun past 260 ineligible jobs and recoverExpiredLeases past skipped runs in %s store",
    async (kind) => {
      const store =
        kind === "sqlite"
          ? makeSqliteQueueStore({
              database: await openDatabase(),
              scope: `queue-page-${kind}`,
            })
          : await Effect.runPromise(makeMemoryQueueStore);

      const res = await inTestClock(
        Effect.gen(function* () {
          for (let i = 0; i < 260; i += 1) {
            yield* enqueueJob(store, { handler: { name: "other" } });
          }
          const mine = yield* enqueueJob(store, { handler: { name: "mine" } });
          const claimed = yield* claimRun(store, {
            handlerNames: ["mine"],
            leaseTtlMs: 100,
          });

          const orphanRuns = [1, 2, 3].map((n) => ({
            attempt: 1,
            id: `rn-orphan-${n}` as RunId,
            jobId: `jb-missing-${n}` as JobId,
            pool: "default",
            revision: 1,
            startedAt: 0,
            state: {
              kind: "running" as const,
              lease: {
                claimedAt: 0,
                expiresAt: 10 + n,
                owner: {
                  host: "h",
                  instanceId: "i",
                  pid: 1,
                  started: null,
                },
              },
            },
          }));
          yield* store.commit({ runs: orphanRuns });
          yield* TestClock.adjust(Duration.millis(200));
          const recovered = yield* recoverExpiredLeases(store, { limit: 2 });
          return { claimedJobId: claimed?.job.id, mineId: mine.id, recovered };
        })
      );

      expect(res.claimedJobId).toBe(res.mineId);
      expect(res.recovered).toHaveLength(1);
    }
  );

  it("re-queues cooperatively via yield outcome and stateless yieldRun without incrementing attempt", async () => {
    const store = await Effect.runPromise(makeMemoryQueueStore);
    const res = await inTestClock(
      Effect.gen(function* () {
        const job = yield* enqueueJob(store, {
          handler: { name: "coop" },
        });
        const first = yield* claimRun(store, { handlerNames: ["coop"] });
        if (first === undefined) {
          throw new Error("expected first claim");
        }
        const yielded = yield* yieldRun(store, first.run.id, first.lease, {
          checkpoint: { step: 1 },
          delayMs: 50,
        });
        const beforeDelay = yield* claimRun(store, { handlerNames: ["coop"] });
        yield* TestClock.adjust(Duration.millis(50));
        const second = yield* claimRun(store, { handlerNames: ["coop"] });
        if (second === undefined) {
          throw new Error("expected second claim");
        }
        yield* settleRun(
          store,
          second.run.id,
          second.lease,
          Exit.succeed({ kind: "complete", output: "done" })
        );
        return {
          beforeDelay,
          job: yield* store.getJob(job.id),
          secondAttempt: second.run.attempt,
          secondCheckpoint: second.run.checkpoint,
          yielded,
        };
      })
    );

    expect(res.yielded).toBe(true);
    expect(res.beforeDelay).toBeUndefined();
    expect(res.secondAttempt).toBe(1);
    expect(res.secondCheckpoint).toEqual({ step: 1 });
    expect(res.job?.state).toMatchObject({ kind: "complete", output: "done" });
  });
});
