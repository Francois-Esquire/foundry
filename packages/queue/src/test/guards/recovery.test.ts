import { thisProcess } from "@foundry/lib/node/process-identity";
import {
  claimRun,
  enqueueJob,
  type JobId,
  nextWakeAt,
  type Run,
  type RunId,
  type RunOutcome,
  recoverExpiredLeases,
  settleRun,
} from "@foundry/queue";
import { nodeQueueOptions } from "@foundry/queue/node";
import type { QueueStoreService } from "@foundry/queue/store";
import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import { Deferred, Effect, Exit, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
  jobIn,
  memoryStore,
  openRunOf,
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
    expect(runs.map((each) => [each.attempt, each.state.kind])).toEqual([
      [2, "complete"],
    ]);
    expect(runs[0]?.startedAt).toBe(0);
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
              Effect.andThen(Deferred.succeed(started, undefined), Effect.never)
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
                Effect.andThen(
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
    expect(result.summary.adopted).toHaveLength(1);
    expect(
      result.retriedRuns.map((each) => [each.attempt, each.state.kind])
    ).toEqual([[2, "complete"]]);
    expect(result.retried.state).toMatchObject({ output: "redone" });
    expect(result.failed.state).toMatchObject({
      error: { name: "interrupted" },
      kind: "failed",
    });
    expect(result.delayed.state.kind).toBe("complete");
  });

  it("a gone queue's queued run is left to whichever queue has its handler", async () => {
    const store = await memoryStore();
    const result = await run(
      Effect.gen(function* () {
        const { id } = yield* withQueue(store, { identity: dead }, (queue) =>
          Effect.gen(function* () {
            yield* queue.register("work", () => Effect.succeed(complete()));
            yield* queue.pause;
            return yield* queue.submit({ handler: work });
          })
        );
        return yield* withQueue(store, { identity: alive }, (able) =>
          Effect.gen(function* () {
            yield* able.register("work", () =>
              Effect.succeed(complete("done elsewhere"))
            );
            const isOwnerGone = (gone: { readonly started: string | null }) =>
              gone.started === dead.started;
            const summaries = yield* withQueue(
              store,
              { identity: alive, isOwnerGone },
              (unable) => Effect.all([unable.recover(), unable.recover()])
            );
            yield* until(
              Effect.andThen(
                TestClock.adjust(500),
                Effect.map(
                  able.getJob(id),
                  (job) => job?.state.kind === "complete"
                )
              ),
              "run by the queue that can"
            );
            return { job: yield* able.awaitJob(id), summaries };
          })
        );
      })
    );
    expect(result.summaries, "released once, never adopted").toEqual([
      { adopted: [], interrupted: [], released: [expect.any(String)] },
      { adopted: [], interrupted: [] },
    ]);
    expect(result.job.state).toMatchObject({ output: "done elsewhere" });
  });

  it("abandoning a running run that another, dead queue drove fails it without retry", async () => {
    const store = await memoryStore();
    const result = await run(
      Effect.gen(function* () {
        const job = yield* withQueue(store, { identity: dead }, (queue) =>
          Effect.gen(function* () {
            const started = yield* Deferred.make<void>();
            yield* queue.register("work", () =>
              Effect.andThen(Deferred.succeed(started, undefined), Effect.never)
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
            Effect.andThen(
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
            Effect.map(runsOf(queue, flaky.id), (all) =>
              all.some(
                (each) => each.attempt === 2 && each.state.kind === "queued"
              )
            ),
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
          const handOver = yield* Effect.forkChild(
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
              Effect.andThen(Deferred.succeed(started, undefined), Effect.never)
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
              Effect.andThen(Deferred.succeed(started, undefined), Effect.never)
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
          const idle = yield* Effect.forkChild(queue.drainUntilIdle());
          yield* until(
            Effect.sync(() => completed.length === 1),
            "spawned child ran"
          );
          yield* TestClock.adjust(20);
          yield* Fiber.join(idle);
          const stuck = yield* queue.submit({ handler: { name: "hang" } });
          const grace = yield* Effect.forkChild(queue.drainUntilIdle(100));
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

  it("draining waits for a displaced first attempt even when the same queue starts its retry under the same run id", async () => {
    const store = await memoryStore();
    const result = await run(
      withQueue(
        store,
        {
          defaultLimit: 2,
          leaseHeartbeatMs: 0,
          leaseTtlMs: 10,
          syncIntervalMs: 0,
        },
        (queue) =>
          Effect.gen(function* () {
            const firstStarted = yield* Deferred.make<void>();
            const firstInterrupted = yield* Deferred.make<void>();
            const releaseFirst = yield* Deferred.make<void>();
            let firstDone = false;
            let drained = false;

            yield* queue.register("work", ({ run: current }) =>
              current.attempt === 1
                ? Effect.andThen(
                    Deferred.succeed(firstStarted, undefined),
                    Effect.never
                  ).pipe(
                    Effect.onInterrupt(() =>
                      Effect.gen(function* () {
                        yield* Deferred.succeed(firstInterrupted, undefined);
                        yield* Deferred.await(releaseFirst);
                        firstDone = true;
                      })
                    )
                  )
                : Effect.succeed(complete("retried"))
            );
            yield* queue.register("nudge", () =>
              Effect.succeed(complete("nudged"))
            );

            const runBody = Effect.gen(function* () {
              const job = yield* queue.submit({
                handler: work,
                policy: { retry: { maxAttempts: 2 } },
              });
              yield* Deferred.await(firstStarted);
              const firstRunId = yield* openRunOf(queue, job.id);

              yield* TestClock.adjust(20);
              const recovered = yield* recoverExpiredLeases(store, { now: 20 });
              expect(recovered, "remote recovery requeues the run").toEqual([
                firstRunId,
              ]);

              const nudged = yield* queue.submit({
                handler: { name: "nudge" },
              });
              const settled = yield* queue.awaitJob(job.id);
              yield* queue.awaitJob(nudged.id);

              const drainFiber = yield* Effect.forkChild(
                queue.drain().pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      drained = true;
                    })
                  )
                )
              );
              yield* TestClock.adjust(10);
              const drainedWhileActive = drained;
              const activeWhileFinalizing =
                (yield* queue.pools).find((pool) => pool.name === "default")
                  ?.active ?? 0;

              expect(
                drainedWhileActive,
                "drain does not finish while attempt 1 is still active"
              ).toBe(false);
              expect(
                activeWhileFinalizing,
                "pool still counts the finalizing first attempt"
              ).toBe(1);

              yield* Deferred.await(firstInterrupted);
              yield* Deferred.succeed(releaseFirst, undefined);
              yield* Fiber.join(drainFiber);

              return {
                activeAfterDrain:
                  (yield* queue.pools).find((pool) => pool.name === "default")
                    ?.active ?? 0,
                drained,
                firstDone,
                firstRunId,
                runs: yield* runsOf(queue, job.id),
                settled,
              };
            });

            return yield* Effect.ensuring(
              runBody,
              Deferred.succeed(releaseFirst, undefined)
            );
          })
      )
    );

    expect(result.firstDone, "first attempt finished cleanup").toBe(true);
    expect(result.drained, "drain finishes once attempt 1 exits").toBe(true);
    expect(result.activeAfterDrain, "pool is empty after drain").toBe(0);
    expect(result.settled.state).toMatchObject({
      kind: "complete",
      output: "retried",
      runId: result.firstRunId,
    });
    expect(
      result.runs.map((each) => [each.id, each.attempt, each.state.kind])
    ).toEqual([[result.firstRunId, 2, "complete"]]);
  });

  it("cancelling stops a stale first attempt whose retry is queued, one another worker now holds, and one whose retry this queue would otherwise start", async () => {
    const staleAttempt = async (claimedElsewhere: boolean) => {
      const elsewhereStore = await memoryStore();
      return await run(
        withQueue(
          elsewhereStore,
          {
            defaultLimit: 2,
            leaseHeartbeatMs: 0,
            leaseTtlMs: 10,
            syncIntervalMs: 0,
          },
          (queue) =>
            Effect.gen(function* () {
              const started = yield* Deferred.make<void>();
              let interrupted = false;
              yield* queue.register("work", () =>
                Effect.andThen(
                  Deferred.succeed(started, undefined),
                  Effect.never
                ).pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      interrupted = true;
                    })
                  )
                )
              );
              const job = yield* queue.submit({
                handler: work,
                policy: { retry: { maxAttempts: 2 } },
              });
              yield* Deferred.await(started);
              yield* TestClock.adjust(20);
              yield* recoverExpiredLeases(elsewhereStore, { now: 20 });
              const claimed = claimedElsewhere
                ? yield* claimRun(elsewhereStore, { leaseTtlMs: 1000 })
                : undefined;
              yield* queue.cancel(job.id);
              const interruptedOnCancel = interrupted;
              yield* queue.drain();
              return {
                active:
                  (yield* queue.pools).find((pool) => pool.name === "default")
                    ?.active ?? 0,
                claimedAttempt: claimed?.run.attempt,
                interruptedOnCancel,
                job: (yield* queue.getJob(job.id))?.state.kind,
              };
            })
        )
      );
    };
    expect(await staleAttempt(false)).toEqual({
      active: 0,
      claimedAttempt: undefined,
      interruptedOnCancel: true,
      job: "cancelled",
    });
    expect(await staleAttempt(true)).toEqual({
      active: 0,
      claimedAttempt: 2,
      interruptedOnCancel: true,
      job: "cancelled",
    });

    const hereStore = await memoryStore();
    const retriedHere = await run(
      withQueue(
        hereStore,
        {
          defaultLimit: 2,
          leaseHeartbeatMs: 0,
          leaseTtlMs: 10,
          syncIntervalMs: 0,
        },
        (queue) =>
          Effect.gen(function* () {
            const started = yield* Deferred.make<void>();
            const cleaning = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const attempts: number[] = [];
            yield* queue.register("work", ({ run: current }) => {
              attempts.push(current.attempt);
              return Effect.andThen(
                Deferred.succeed(started, undefined),
                Effect.never
              ).pipe(
                Effect.onInterrupt(() =>
                  Effect.andThen(
                    Deferred.succeed(cleaning, undefined),
                    Deferred.await(release)
                  )
                )
              );
            });
            yield* queue.register("nudge", () =>
              Effect.succeed(complete("nudged"))
            );
            const body = Effect.gen(function* () {
              const job = yield* queue.submit({
                handler: work,
                policy: { retry: { maxAttempts: 2 } },
              });
              yield* Deferred.await(started);
              const cancelling = yield* Effect.forkChild(queue.cancel(job.id));
              yield* Deferred.await(cleaning);
              yield* TestClock.adjust(20);
              yield* recoverExpiredLeases(hereStore, { now: 20 });
              const nudged = yield* queue.submit({
                handler: { name: "nudge" },
              });
              yield* queue.awaitJob(nudged.id);
              yield* Deferred.succeed(release, undefined);
              yield* Fiber.join(cancelling);
              yield* queue.drain();
              return {
                active:
                  (yield* queue.pools).find((pool) => pool.name === "default")
                    ?.active ?? 0,
                attempts,
                job: (yield* queue.getJob(job.id))?.state.kind,
              };
            });
            return yield* Effect.ensuring(
              body,
              Deferred.succeed(release, undefined)
            );
          })
      )
    );
    expect(retriedHere).toEqual({
      active: 0,
      attempts: [1],
      job: "cancelled",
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
