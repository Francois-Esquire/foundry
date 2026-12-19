import type { JsonValue } from "@foundry/lib/json";
import {
  cancelJob,
  cancelSuspension,
  claimRun,
  deleteJob,
  enqueueJob,
  nextWakeAt,
  type RunHandler,
  type RunOutcome,
  recoverExpiredLeases,
  renewLease,
  resolveSuspension,
  saveRunCheckpoint,
  settleRun,
  yieldRun,
} from "@foundry/queue";
import type { QueueStoreService } from "@foundry/queue/store";
import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import { Clock, Deferred, Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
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

const complete = (output: JsonValue): RunOutcome => ({
  kind: "complete",
  output,
});

const build: RunHandler = ({ job }) => Effect.succeed(complete(job.input));

const handler = (name: string) => ({ name });

describe.each(stores)("stateless workers on the %s store", (_, open) => {
  it("enqueue, claim, checkpoint, renew, yield, suspend, settle, recover, and clean up without a queue", async () => {
    const store = await open();
    const worker = { instanceId: "worker-1", pid: 1, started: "w" } as const;
    const other = { instanceId: "worker-2", pid: 2, started: "x" } as const;
    const interrupted = Exit.interrupt();
    await run(
      Effect.gen(function* () {
        yield* store.commit({
          pools: [
            { limit: 1, name: "serial", state: "active" },
            { limit: 2, name: "frozen", state: "paused" },
          ],
        });
        const agent = yield* enqueueJob(store, {
          handler: handler("agent"),
          input: { step: 1 },
          policy: {
            idempotencyKey: "agent-1",
            retry: { backoff: { delayMs: 500, kind: "fixed" }, maxAttempts: 2 },
          },
        });
        expect(
          (yield* enqueueJob(store, {
            handler: handler("agent"),
            policy: { idempotencyKey: "agent-1" },
          })).id,
          "idempotent enqueue"
        ).toBe(agent.id);
        const theirs = yield* enqueueJob(
          store,
          { handler: handler("agent") },
          { owner: other }
        );
        const delayed = yield* enqueueJob(store, {
          delayMs: 1000,
          handler: handler("report"),
          pool: "serial",
        });
        const serialA = yield* enqueueJob(store, {
          handler: handler("report"),
          pool: "serial",
        });
        const serialB = yield* enqueueJob(store, {
          handler: handler("report"),
          pool: "serial",
        });
        const frozen = yield* enqueueJob(store, {
          handler: handler("report"),
          pool: "frozen",
        });

        expect(
          yield* claimRun(store, { handlerNames: ["missing"] }),
          "no handler matches"
        ).toBeUndefined();
        expect(
          yield* claimRun(store, { pool: "unconfigured" }),
          "an empty unconfigured pool"
        ).toBeUndefined();
        expect(
          yield* nextWakeAt(store, { pool: "serial" }),
          "wake for the due serial runs"
        ).toBe(0);
        expect(
          yield* recoverExpiredLeases(store),
          "no leases to recover"
        ).toEqual([]);
        expect(
          yield* claimRun(store, { pool: "frozen" }),
          "paused pool"
        ).toBeUndefined();
        const first = yield* claimRun(store, {
          handlerNames: ["agent"],
          leaseTtlMs: 3000,
          owner: worker,
        });
        if (first === undefined) {
          return yield* Effect.die(new Error("nothing claimed"));
        }
        expect(first.job.id, "claims its own work, not another's").toBe(
          agent.id
        );
        expect(first.lease, "lease").toEqual({
          claimedAt: 0,
          expiresAt: 3000,
          generation: 1,
          owner: worker,
        });
        expect(first.job.state.kind, "claimed job active").toBe("active");

        yield* TestClock.adjust(1000);
        expect(
          yield* saveRunCheckpoint(
            store,
            first.run.id,
            first.lease,
            { cursor: 1 },
            { leaseTtlMs: 3000 }
          ),
          "checkpoint saved"
        ).toBe(true);
        expect(
          yield* saveRunCheckpoint(store, first.run.id, first.lease, {
            cursor: 1,
          }),
          "checkpoint saved without extending"
        ).toBe(true);
        expect(
          (yield* store.getRun(first.run.id))?.state,
          "checkpoint extends the lease"
        ).toMatchObject({ lease: { expiresAt: 4000 } });
        const renewed = yield* renewLease(store, first.run.id, first.lease, {
          leaseTtlMs: 10_000,
        });
        expect(renewed?.expiresAt, "lease renewed").toBe(11_000);
        expect(
          yield* renewLease(store, first.run.id, first.lease, {
            leaseTtlMs: 0,
          }),
          "renewing without a ttl keeps the lease"
        ).toEqual(renewed);
        const stolen = { ...first.lease, owner: other };
        expect(
          yield* renewLease(store, first.run.id, stolen, { leaseTtlMs: 10 }),
          "renewing a lease it does not hold"
        ).toBeUndefined();

        expect(
          yield* yieldRun(store, first.run.id, first.lease, {
            checkpoint: { cursor: 2 },
            delayMs: 50,
          }),
          "yielded"
        ).toBe(true);
        expect(
          yield* yieldRun(store, first.run.id, first.lease),
          "yielding twice"
        ).toBe(false);
        expect(
          (yield* store.getJob(agent.id))?.state.kind,
          "yielded job pending"
        ).toBe("pending");
        expect(
          yield* claimRun(store, { handlerNames: ["agent"], owner: worker }),
          "yielded run waits for delay"
        ).toBeUndefined();
        yield* TestClock.adjust(50);
        const second = yield* claimRun(store, {
          handlerNames: ["agent"],
          owner: worker,
        });
        if (second === undefined) {
          return yield* Effect.die(new Error("yielded run not reclaimed"));
        }
        expect(
          [
            second.run.id,
            second.run.attempt,
            second.run.checkpoint,
            second.run.startedAt,
          ],
          "same run resumes from its checkpoint, keeping its start"
        ).toEqual([first.run.id, 1, { cursor: 2 }, 0]);

        expect(
          yield* settleRun(
            store,
            second.run.id,
            second.lease,
            Exit.succeed({
              kind: "suspended",
              suspension: {
                key: "approval",
                kind: "human",
                reason: "sign-off",
                request: null,
              },
            })
          ),
          "suspended"
        ).toBe(true);
        expect(
          (yield* store.getJob(agent.id))?.state.kind,
          "job suspended"
        ).toBe("suspended");
        expect(
          yield* claimRun(store, { handlerNames: ["agent"], owner: worker }),
          "nothing to claim while suspended"
        ).toBeUndefined();
        const [question] = yield* store.listSuspensions({
          runId: second.run.id,
        });
        if (question === undefined) {
          return yield* Effect.die(new Error("no suspension"));
        }
        yield* resolveSuspension(store, question.id, { approved: true });
        const blind = yield* claimRun(store, {
          handlerNames: ["agent"],
          includeResolutions: false,
          owner: worker,
        });
        expect(blind?.resolutions.size, "resolutions left out").toBe(0);
        if (blind === undefined) {
          return yield* Effect.die(new Error("resumed run not claimed"));
        }
        yield* yieldRun(store, blind.run.id, blind.lease, { owner: worker });
        const third = yield* claimRun(store, {
          handlerNames: ["agent"],
          owner: worker,
        });
        if (third === undefined) {
          return yield* Effect.die(new Error("owned run not reclaimed"));
        }
        expect(third.resolutions.get("approval"), "resolution read").toEqual({
          approved: true,
        });
        yield* settleRun(
          store,
          third.run.id,
          third.lease,
          Exit.fail({ message: "transient", name: "Error" })
        );
        const failedAt = yield* Clock.currentTimeMillis;
        expect(
          yield* claimRun(store, { handlerNames: ["agent"], owner: worker }),
          "retry not yet due"
        ).toBeUndefined();

        yield* cancelJob(store, theirs.id, "not ours");
        const serial = yield* claimRun(store, {
          leaseTtlMs: 60_000,
          owner: worker,
          pool: "serial",
        });
        if (serial === undefined) {
          return yield* Effect.die(new Error("serial run not claimed"));
        }
        const serialJobs = [serialA.id, serialB.id, delayed.id];
        expect(serialJobs, "serial claims a due run").toContain(serial.job.id);
        expect(
          yield* claimRun(store, { pool: "serial" }),
          "serial pool at its limit"
        ).toBeUndefined();
        expect(yield* nextWakeAt(store), "wake for the retry").toBe(
          failedAt + 500
        );
        expect(
          yield* nextWakeAt(store, { pool: "serial" }),
          "wake for the serial lease"
        ).toBe(failedAt + 60_000);
        expect(
          yield* nextWakeAt(store, { pool: "frozen" }),
          "no wake for a paused pool"
        ).toBeUndefined();

        yield* TestClock.adjust(500);
        const retry = yield* claimRun(store, {
          handlerNames: ["agent"],
          owner: worker,
        });
        if (retry === undefined) {
          return yield* Effect.die(new Error("retry not claimed"));
        }
        expect(
          [retry.run.attempt, retry.run.checkpoint],
          "retry keeps the checkpoint"
        ).toEqual([2, { cursor: 2 }]);
        yield* settleRun(
          store,
          retry.run.id,
          retry.lease,
          Exit.succeed({ kind: "complete", output: "done" })
        );
        expect(
          (yield* store.getJob(agent.id))?.state,
          "agent complete"
        ).toMatchObject({ kind: "complete", output: "done" });
        expect(
          yield* settleRun(
            store,
            retry.run.id,
            retry.lease,
            Exit.succeed({ kind: "complete", output: "again" })
          ),
          "settling twice"
        ).toBe(false);
        expect(
          yield* saveRunCheckpoint(store, retry.run.id, retry.lease, 1),
          "checkpoint after settling"
        ).toBe(false);

        yield* TestClock.adjust(60_000);
        expect(
          yield* recoverExpiredLeases(store),
          "expired serial lease"
        ).toEqual([serial.run.id]);
        expect(
          (yield* store.getJob(serial.job.id))?.state,
          "expired job failed"
        ).toMatchObject({
          error: { message: "lease expired" },
          kind: "failed",
        });

        const next = yield* claimRun(store, { owner: worker, pool: "serial" });
        if (next === undefined) {
          return yield* Effect.die(new Error("next serial not claimed"));
        }
        expect(serialJobs, "next serial run").toContain(next.job.id);
        expect(
          yield* settleRun(store, next.run.id, next.lease, interrupted),
          "interrupted exit"
        ).toBe(true);
        expect(
          (yield* store.getRun(next.run.id))?.state.kind,
          "run interrupted"
        ).toBe("interrupted");
        const last = serialJobs.find(
          (id) => id !== serial.job.id && id !== next.job.id
        );
        if (last === undefined) {
          return yield* Effect.die(new Error("no serial job left"));
        }
        yield* cancelJob(store, yield* openRunOf(store, last), "skip");
        yield* cancelJob(store, last, "already");
        expect(
          (yield* store.getJob(last))?.state,
          "cancelled by run id"
        ).toMatchObject({ kind: "cancelled", reason: "skip" });

        yield* store.commit({
          pools: [{ limit: 2, name: "frozen", state: "active" }],
        });
        const thawed = yield* claimRun(store, { pool: "frozen" });
        expect(thawed?.job.id, "thawed pool claims").toBe(frozen.id);
        yield* cancelJob(store, frozen.id, "stop");
        expect(
          (yield* store.getRun(thawed?.run.id ?? "rn-none"))?.state.kind,
          "running run cancelled"
        ).toBe("cancelled");

        const asking = yield* enqueueJob(store, { handler: handler("agent") });
        const asked = yield* claimRun(store, { handlerNames: ["agent"] });
        if (asked === undefined) {
          return yield* Effect.die(new Error("asking run not claimed"));
        }
        yield* settleRun(
          store,
          asked.run.id,
          asked.lease,
          Exit.succeed({
            kind: "suspended",
            suspension: { key: "k", kind: "human", reason: "", request: null },
          })
        );
        const [unanswered] = yield* store.listSuspensions({
          state: "pending",
        });
        yield* cancelSuspension(store, unanswered?.id ?? "su-none", "aborted");
        expect(
          (yield* store.getJob(asking.id))?.state.kind,
          "cancelled with its suspension"
        ).toBe("cancelled");

        for (const job of yield* store.listJobs()) {
          yield* deleteJob(store, job.id);
        }
        expect(
          yield* Effect.all([
            store.listJobs(),
            store.listRuns(),
            store.listSuspensions(),
          ]),
          "cleaned up"
        ).toEqual([[], [], []]);
      })
    );
  });
});

describe.each(stores)("two queues sharing the %s store", (_, open) => {
  it("hand over work when one retires, cancel across queues, and recover what a closed queue left running", async () => {
    const store = await open();
    const ticking = <E>(check: Effect.Effect<boolean, E>, stage: string) =>
      until(Effect.andThen(TestClock.adjust(500), check), stage);
    await run(
      withQueue(
        store,
        { defaultLimit: Number.POSITIVE_INFINITY },
        (successor) =>
          Effect.gen(function* () {
            yield* successor.register("work", () =>
              Effect.succeed(complete("successor"))
            );
            const long = yield* withQueue(
              store,
              { defaultLimit: Number.POSITIVE_INFINITY },
              (retiring) =>
                Effect.gen(function* () {
                  const aborted = yield* Deferred.make<void>();
                  const running = new Set<string>();
                  yield* retiring.register("work", ({ job, signal }) =>
                    Effect.andThen(
                      Effect.sync(() => {
                        running.add(String(job.input));
                        signal.addEventListener("abort", () => {
                          if (job.input === "doomed") {
                            Deferred.doneUnsafe(aborted, Exit.void);
                          }
                        });
                      }),
                      Effect.never
                    )
                  );
                  const hung = yield* retiring.submit({
                    handler: handler("work"),
                    input: "long",
                  });
                  const doomed = yield* retiring.submit({
                    handler: handler("work"),
                    input: "doomed",
                  });
                  const later = yield* retiring.submit({
                    delayMs: 1000,
                    handler: handler("work"),
                    input: "later",
                  });
                  yield* until(
                    Effect.sync(
                      () => running.has("long") && running.has("doomed")
                    ),
                    "retiring queue busy"
                  );
                  expect(
                    yield* successor.recover(),
                    "a live queue's runs are left alone"
                  ).toEqual({ adopted: [], interrupted: [] });
                  expect(
                    yield* retiring.retire(),
                    "queued run released"
                  ).toEqual([yield* openRunOf(retiring, later.id)]);
                  expect(
                    (yield* Effect.flip(
                      retiring.submit({ handler: handler("work") })
                    ))._tag,
                    "retiring refuses new work"
                  ).toBe("QueueRetiringError");
                  yield* ticking(
                    Effect.map(
                      successor.getJob(later.id),
                      (job) => job?.state.kind === "complete"
                    ),
                    "the successor runs what was released"
                  );
                  expect(
                    (yield* successor.awaitJob(later.id)).state,
                    "run by the successor"
                  ).toMatchObject({ output: "successor" });
                  yield* successor.cancel(doomed.id, "stop");
                  yield* ticking(
                    Deferred.isDone(aborted),
                    "cancel reaches the run"
                  );
                  expect(
                    (yield* retiring.awaitJob(doomed.id)).state,
                    "cancelled from the other queue"
                  ).toMatchObject({ kind: "cancelled", reason: "stop" });
                  return {
                    job: hung,
                    run: yield* openRunOf(retiring, hung.id),
                  };
                })
            );
            expect(
              (yield* successor.recover()).interrupted,
              "a closed queue's running work recovered"
            ).toEqual([long.run]);
            expect(
              (yield* successor.awaitJob(long.job.id)).state,
              "interrupted without retry"
            ).toMatchObject({
              error: { message: "owner gone" },
              kind: "failed",
            });
          })
      )
    );
  });
});

describe("two queues racing", () => {
  it("start one unowned run once when both see it at the same moment", async () => {
    const store = await memoryStore();
    let armed = false;
    let ran = 0;
    const bothRead = await Effect.runPromise(Deferred.make<void>());
    let reads = 0;
    const racing: QueueStoreService = {
      ...store,
      getJob: (id) =>
        Effect.suspend(() => {
          if (!armed) {
            return store.getJob(id);
          }
          reads += 1;
          if (reads >= 2) {
            Deferred.doneUnsafe(bothRead, Exit.void);
          }
          return Effect.andThen(Deferred.await(bothRead), store.getJob(id));
        }),
    };
    await run(
      withQueue(racing, {}, (first) =>
        withQueue(racing, {}, (second) =>
          Effect.gen(function* () {
            for (const queue of [first, second]) {
              yield* queue.register("work", () =>
                Effect.sync(() => {
                  ran += 1;
                  return complete("once");
                })
              );
            }
            armed = true;
            const job = yield* enqueueJob(store, { handler: handler("work") });
            yield* until(
              Effect.andThen(
                TestClock.adjust(500),
                Effect.map(
                  store.getJob(job.id),
                  (found) => found?.state.kind === "complete"
                )
              ),
              "the run completes"
            );
            armed = false;
            expect(ran, "the handler ran once").toBe(1);
            expect(
              (yield* runsOf(store, job.id)).map((each) => each.state.kind),
              "one run"
            ).toEqual(["complete"]);
            for (const queue of [first, second]) {
              expect(
                (yield* queue.pools).every((pool) => pool.active === 0),
                "no slot left behind"
              ).toBe(true);
            }
          })
        )
      )
    );
  });
});

describe("leases", () => {
  it("a heartbeat renews a short lease, and losing the lease aborts the handler and frees its slot", async () => {
    const store = await memoryStore();
    await run(
      withQueue(
        store,
        {
          leaseTtlMs: 90,
          pools: [{ limit: 1, name: "solo", state: "active" }],
          syncIntervalMs: 0,
        },
        (queue) =>
          Effect.gen(function* () {
            const reason = yield* Deferred.make<unknown>();
            yield* queue.register("long", ({ signal }) =>
              Effect.callback<RunOutcome>((resume) => {
                signal.addEventListener("abort", () => {
                  Deferred.doneUnsafe(reason, Exit.succeed(signal.reason));
                  resume(Effect.succeed(complete("aborted")));
                });
              })
            );
            yield* queue.register("next", build);
            const job = yield* queue.submit({
              handler: handler("long"),
              pool: "solo",
            });
            const next = yield* queue.submit({
              handler: handler("next"),
              input: "next",
              pool: "solo",
            });
            const leaseOf = Effect.map(runsOf(queue, job.id), ([each]) =>
              each?.state.kind === "running" ? each.state.lease : undefined
            );
            expect((yield* leaseOf)?.expiresAt, "first lease").toBe(90);
            yield* TestClock.adjust(30);
            yield* until(
              Effect.map(leaseOf, (lease) => lease?.expiresAt === 120),
              "heartbeat renews"
            );
            const [held] = yield* runsOf(queue, job.id);
            if (held === undefined) {
              return yield* Effect.die(new Error("no run"));
            }
            const thiefLease = {
              claimedAt: 30,
              expiresAt: 200,
              owner: { instanceId: "thief", pid: 2, started: "t" },
            };
            yield* store.commit({
              runs: [
                {
                  ...held,
                  revision: held.revision + 1,
                  state: {
                    kind: "running",
                    lease: thiefLease,
                  },
                },
              ],
            });
            yield* TestClock.adjust(30);
            expect(
              yield* Deferred.await(reason),
              "abort reason names the lost lease"
            ).toBeInstanceOf(Error);
            yield* until(
              Effect.map(
                queue.pools,
                (pools) =>
                  (pools.find((pool) => pool.name === "solo")?.active ?? 0) ===
                  0
              ),
              "local slot freed"
            );
            expect(
              (yield* runsOf(queue, job.id))[0]?.state.kind,
              "the thief keeps the run"
            ).toBe("running");
            expect(
              (yield* queue.getJob(next.id))?.state.kind,
              "store-wide pool limit holds next while thief holds the slot"
            ).toBe("pending");
            yield* settleRun(
              store,
              held.id,
              thiefLease,
              Exit.succeed(complete("thief done"))
            );
            yield* queue.resume;
            expect(
              (yield* queue.awaitJob(next.id)).state.kind,
              "the freed slot runs the next job once thief finishes"
            ).toBe("complete");
          })
      )
    );
  });

  it("an expired lease is recovered by any queue, without asking whether its process is alive", async () => {
    const store = await memoryStore();
    const foreign = { pid: 999_999, started: "worker-a" } as const;
    await run(
      withQueue(
        store,
        { identity: foreign, leaseHeartbeatMs: 0, leaseTtlMs: 5000 },
        (workerA) =>
          Effect.gen(function* () {
            const started = yield* Deferred.make<void>();
            const proceed = yield* Deferred.make<void>();
            const saved = yield* Deferred.make<void>();
            yield* workerA.register("work", (context) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(proceed);
                yield* context.saveCheckpoint({ step: 1 });
                yield* Deferred.succeed(saved, undefined);
                return yield* Effect.never;
              })
            );
            const job = yield* workerA.submit({
              handler: handler("work"),
              policy: { retry: { maxAttempts: 2 } },
            });
            yield* Deferred.await(started);
            expect(
              (yield* runsOf(workerA, job.id))[0]?.state,
              "lease set at start"
            ).toMatchObject({ lease: { expiresAt: 5000 } });
            yield* TestClock.adjust(2000);
            yield* Deferred.succeed(proceed, undefined);
            yield* Deferred.await(saved);
            expect(
              (yield* runsOf(workerA, job.id))[0]?.state,
              "a checkpoint extends the lease"
            ).toMatchObject({ lease: { expiresAt: 7000 } });
            const recover = withQueue(store, {}, (workerB) =>
              workerB.recover()
            );
            expect(
              (yield* recover).interrupted,
              "nothing before expiry"
            ).toEqual([]);
            yield* TestClock.adjust(5000);
            expect(
              (yield* recover).interrupted.length,
              "recovered after expiry"
            ).toBe(1);
            expect(
              (yield* runsOf(workerA, job.id)).map((each) => each.state),
              "interrupted and retried"
            ).toMatchObject([{ kind: "queued" }]);
            expect(
              (yield* runsOf(workerA, job.id)).map((each) => each.attempt),
              "the retry is the same run on its next attempt"
            ).toEqual([2]);
            expect(
              (yield* runsOf(workerA, job.id))[0]?.checkpoint,
              "retry keeps the checkpoint"
            ).toEqual({ step: 1 });
          })
      )
    );
  });
});
