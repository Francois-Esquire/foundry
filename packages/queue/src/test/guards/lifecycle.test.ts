import { thisProcess } from "@foundry/lib/node/process-identity";
import {
  cancelSuspension,
  claimRun,
  type ExecutionPolicy,
  enqueueJob,
  type JobId,
  type RunId,
  type RunOutcome,
  recoverExpiredLeases,
  renewLease,
  saveRunCheckpoint,
  settleRun,
  yieldRun,
} from "@foundry/queue";
import { nodeQueueOptions } from "@foundry/queue/node";
import type { QueueStoreService } from "@foundry/queue/store";
import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import { Deferred, Effect, Exit } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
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

describe("suspension and lease lifecycle guards", () => {
  it("resolving an unrelated pending suspension does not resume a run waiting on a different suspension", async () => {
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
            state: {
              kind: "suspended",
              runId: "rn-1",
              suspensionId: "su-active",
            },
          },
        ],
        runs: [
          {
            attempt: 1,
            id: "rn-1",
            jobId: "jb-1",
            pool: "default",
            revision: 1,
            state: {
              kind: "suspended",
              suspendedAt: 0,
              suspensionId: "su-active",
            },
          },
        ],
        suspensions: [
          {
            id: "su-stale",
            key: "other",
            kind: "human",
            reason: "stale",
            request: null,
            revision: 0,
            runId: "rn-1",
            state: { createdAt: 0, kind: "pending" },
          },
          {
            id: "su-active",
            key: "approval",
            kind: "human",
            reason: "active",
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
          yield* queue.pause;
          const stale = yield* queue.resolveSuspension("su-stale", "ignored");
          const runAfterStale = yield* queue.getRun("rn-1");
          const jobAfterStale = yield* queue.getJob("jb-1");
          const active = yield* queue.resolveSuspension("su-active", "ok");
          const runAfterActive = yield* queue.getRun("rn-1");
          const jobAfterActive = yield* queue.getJob("jb-1");
          return {
            active,
            jobAfterActive,
            jobAfterStale,
            runAfterActive,
            runAfterStale,
            stale,
          };
        })
      )
    );
    expect(result.stale.state).toMatchObject({
      kind: "resolved",
      value: "ignored",
    });
    expect(result.runAfterStale?.state).toMatchObject({
      kind: "suspended",
      suspensionId: "su-active",
    });
    expect(result.jobAfterStale?.state).toMatchObject({
      kind: "suspended",
      suspensionId: "su-active",
    });
    expect(result.active.state).toMatchObject({
      kind: "resolved",
      value: "ok",
    });
    expect(result.runAfterActive?.state.kind).toBe("queued");
    expect(result.jobAfterActive?.state.kind).toBe("pending");
  });

  it("cancelling a pending suspension whose job is already terminal cancels only the suspension", async () => {
    const store = await memoryStore();
    await run(
      store.commit({
        jobs: [
          {
            createdAt: 0,
            handler: work,
            id: "jb-done",
            input: null,
            links: {},
            policy: {},
            pool: "default",
            state: {
              completedAt: 1,
              kind: "complete",
              output: "already-done",
              runId: "rn-done",
            },
          },
        ],
        runs: [
          {
            attempt: 1,
            id: "rn-done",
            jobId: "jb-done",
            pool: "default",
            revision: 1,
            state: {
              kind: "suspended",
              suspendedAt: 0,
              suspensionId: "su-leftover",
            },
          },
        ],
        suspensions: [
          {
            id: "su-leftover",
            key: "approval",
            kind: "human",
            reason: "stale",
            request: null,
            revision: 0,
            runId: "rn-done",
            state: { createdAt: 0, kind: "pending" },
          },
        ],
      })
    );
    const result = await run(
      Effect.gen(function* () {
        const cancelled = yield* cancelSuspension(
          store,
          "su-leftover",
          "cleanup"
        );
        return {
          cancelled,
          job: yield* store.getJob("jb-done"),
        };
      })
    );
    expect(result.cancelled.state).toMatchObject({
      kind: "cancelled",
      reason: "cleanup",
    });
    expect(result.job?.state).toMatchObject({
      kind: "complete",
      output: "already-done",
    });
  });

  it("expired leases cannot checkpoint, renew, yield, or settle in stateless or stateful workers", async () => {
    const store = await memoryStore();
    const stateless = await run(
      Effect.gen(function* () {
        const job = yield* enqueueJob(store, { handler: work });
        const claimed = yield* claimRun(store, { leaseTtlMs: 100 });
        if (claimed === undefined) {
          return yield* Effect.die(new Error("expected claim"));
        }
        yield* TestClock.adjust(100);
        const checkpointed = yield* saveRunCheckpoint(
          store,
          claimed.run.id,
          claimed.lease,
          { step: "late" },
          { leaseTtlMs: 500 }
        );
        const renewed = yield* renewLease(
          store,
          claimed.run.id,
          claimed.lease,
          {
            leaseTtlMs: 500,
          }
        );
        const yielded = yield* yieldRun(store, claimed.run.id, claimed.lease);
        const settled = yield* settleRun(
          store,
          claimed.run.id,
          claimed.lease,
          Exit.succeed(complete("late"))
        );
        return {
          checkpointed,
          job: yield* store.getJob(job.id),
          renewed,
          run: yield* store.getRun(claimed.run.id),
          settled,
          yielded,
        };
      })
    );
    expect(stateless.checkpointed, "expired checkpoint refused").toBe(false);
    expect(stateless.renewed, "expired renew refused").toBeUndefined();
    expect(stateless.yielded, "expired yield refused").toBe(false);
    expect(stateless.settled, "expired settle refused").toBe(false);
    expect(stateless.run?.checkpoint, "checkpoint not written").toBeUndefined();
    expect(stateless.run?.state.kind, "run stays running for recovery").toBe(
      "running"
    );
    expect(stateless.job?.state.kind, "job stays active").toBe("active");

    const statefulStore = await memoryStore();
    const stateful = await run(
      withQueue(
        statefulStore,
        { leaseHeartbeatMs: 0, leaseTtlMs: 50, syncIntervalMs: 0 },
        (queue) =>
          Effect.gen(function* () {
            const started = yield* Deferred.make<void>();
            const resume = yield* Deferred.make<void>();
            const done = yield* Deferred.make<void>();
            yield* queue.register("work", (context) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(resume);
                yield* context.saveCheckpoint({ step: "expired" });
                yield* Deferred.succeed(done, undefined);
                return complete("expired-complete");
              })
            );
            const job = yield* queue.submit({ handler: work });
            yield* Deferred.await(started);
            yield* TestClock.adjust(50);
            yield* Deferred.succeed(resume, undefined);
            yield* Deferred.await(done);
            yield* until(
              Effect.map(
                queue.pools,
                (pools) =>
                  (pools.find((pool) => pool.name === "default")?.active ??
                    0) === 0
              ),
              "local slot released after expired settle"
            );
            return {
              job: yield* queue.getJob(job.id),
              runs: yield* runsOf(queue, job.id),
            };
          })
      )
    );
    expect(
      stateful.runs[0]?.checkpoint,
      "stateful expired checkpoint refused"
    ).toBeUndefined();
    expect(
      stateful.runs[0]?.state.kind,
      "stateful expired settle refused"
    ).toBe("running");
    expect(stateful.job?.state.kind, "stateful job not completed").toBe(
      "active"
    );
  });

  it.each(stores)(
    "extreme retry exponents never produce NaN or Infinity availableAt on the %s store",
    async (_, open) => {
      const store = await open();
      const lease = {
        claimedAt: 0,
        owner: { instanceId: "w-retry", pid: 1, started: "r" },
      };
      const seedRunning = (
        id: JobId,
        runId: RunId,
        retry: NonNullable<ExecutionPolicy["retry"]>
      ) =>
        store.commit({
          jobs: [
            {
              createdAt: 0,
              handler: work,
              id,
              input: null,
              links: {},
              policy: { retry },
              pool: "default",
              state: { attempt: 1025, kind: "active", runId },
            },
          ],
          runs: [
            {
              attempt: 1025,
              id: runId,
              jobId: id,
              pool: "default",
              revision: 1,
              state: { kind: "running", lease },
            },
          ],
        });

      const outcome = await run(
        Effect.gen(function* () {
          yield* seedRunning("jb-zero-exp", "rn-zero-exp", {
            backoff: { factor: 2, initialMs: 0, kind: "exponential" },
            maxAttempts: 1030,
          });
          yield* seedRunning("jb-zero-jit", "rn-zero-jit", {
            backoff: { factor: 2, initialMs: 0, kind: "jittered" },
            maxAttempts: 1030,
          });
          yield* seedRunning("jb-capped-exp", "rn-capped-exp", {
            backoff: {
              factor: 2,
              initialMs: 100,
              kind: "exponential",
              maxDelayMs: 5000,
            },
            maxAttempts: 1030,
          });
          yield* seedRunning("jb-elapsed-exp", "rn-elapsed-exp", {
            backoff: { factor: 2, initialMs: 100, kind: "exponential" },
            maxAttempts: 1030,
            maxElapsedMs: 60_000,
          });
          yield* seedRunning("jb-uncapped-jit", "rn-uncapped-jit", {
            backoff: { factor: 2, initialMs: 100, kind: "jittered" },
            maxAttempts: 1030,
          });

          const boom = Exit.fail({ message: "boom", name: "Error" });
          for (const runId of [
            "rn-zero-exp",
            "rn-zero-jit",
            "rn-capped-exp",
            "rn-elapsed-exp",
            "rn-uncapped-jit",
          ] as const) {
            yield* settleRun(store, runId, lease, boom);
          }

          const retryAtOf = (jobId: JobId) =>
            Effect.map(runsOf(store, jobId), (runs) => {
              const retry = runs.find((each) => each.attempt === 1026);
              return retry?.state.kind === "queued"
                ? retry.state.availableAt
                : undefined;
            });

          return {
            cappedExp: yield* retryAtOf("jb-capped-exp"),
            elapsedJob: (yield* store.getJob("jb-elapsed-exp"))?.state.kind,
            uncappedJit: yield* retryAtOf("jb-uncapped-jit"),
            zeroExp: yield* retryAtOf("jb-zero-exp"),
            zeroJit: yield* retryAtOf("jb-zero-jit"),
          };
        })
      );

      expect(outcome.zeroExp, "0 * Infinity guarded for exponential").toBe(0);
      expect(outcome.zeroJit, "0 * Infinity guarded for jittered").toBe(0);
      expect(outcome.cappedExp, "maxDelayMs respected at high exponent").toBe(
        5000
      );
      expect(
        outcome.elapsedJob,
        "overflow beyond maxElapsedMs fails job instead of stranding"
      ).toBe("failed");
      expect(
        Number.isSafeInteger(outcome.uncappedJit) &&
          (outcome.uncappedJit ?? -1) >= 0,
        `uncapped jittered retry stays finite safe integer, got ${String(outcome.uncappedJit)}`
      ).toBe(true);
    }
  );

  it("recovery spares live stateless workers with valid leases (including process-only owners) while recovering closed queues promptly", async () => {
    const store = await memoryStore();
    const result = await run(
      Effect.gen(function* () {
        yield* store.commit({
          pools: [{ limit: 5, name: "wide", state: "active" }],
        });
        yield* enqueueJob(store, { handler: work, pool: "wide" });
        const ephemeralClaim = yield* claimRun(store, {
          leaseTtlMs: 30_000,
          pool: "wide",
        });
        yield* enqueueJob(store, { handler: work, pool: "wide" });
        const sameProcClaim = yield* claimRun(store, {
          leaseTtlMs: 30_000,
          owner: { ...thisProcess(), instanceId: "stateless-same-proc" },
          pool: "wide",
        });
        yield* enqueueJob(store, { handler: work, pool: "wide" });
        const processOnlyClaim = yield* claimRun(store, {
          leaseTtlMs: 30_000,
          owner: thisProcess(),
          pool: "wide",
        });
        const closedQueueJob = yield* withQueue(
          store,
          nodeQueueOptions({ leaseHeartbeatMs: 0, leaseTtlMs: 30_000 }),
          (crashed) =>
            Effect.gen(function* () {
              const started = yield* Deferred.make<void>();
              yield* crashed.register("work", () =>
                Effect.andThen(
                  Deferred.succeed(started, undefined),
                  Effect.never
                )
              );
              const submitted = yield* crashed.submit({
                handler: work,
                pool: "wide",
              });
              yield* Deferred.await(started);
              return submitted;
            })
        );
        const closedRunId = yield* openRunOf(store, closedQueueJob.id);

        return yield* withQueue(store, nodeQueueOptions(), (nodeQueue) =>
          withQueue(store, {}, (portableQueue) =>
            Effect.gen(function* () {
              const portableBefore = yield* portableQueue.recover();
              const nodeBefore = yield* nodeQueue.recover();
              const ephemeralAfterEarly = yield* store.getRun(
                ephemeralClaim?.run.id ?? "rn-none"
              );
              const sameProcAfterEarly = yield* store.getRun(
                sameProcClaim?.run.id ?? "rn-none"
              );
              const processOnlyAfterEarly = yield* store.getRun(
                processOnlyClaim?.run.id ?? "rn-none"
              );
              yield* TestClock.adjust(30_000);
              const afterExpiry = yield* nodeQueue.recover();
              return {
                afterExpiry,
                closedRunId,
                ephemeralAfterEarly,
                ephemeralRunId: ephemeralClaim?.run.id,
                nodeBefore,
                portableBefore,
                processOnlyAfterEarly,
                processOnlyRunId: processOnlyClaim?.run.id,
                sameProcAfterEarly,
                sameProcRunId: sameProcClaim?.run.id,
              };
            })
          )
        );
      })
    );

    expect(
      [...result.portableBefore.interrupted, ...result.nodeBefore.interrupted],
      "only the closed registered queue run is interrupted before lease expiry"
    ).toEqual([result.closedRunId]);
    expect(
      result.ephemeralAfterEarly?.state.kind,
      "ephemeral stateless worker survives early recovery"
    ).toBe("running");
    expect(
      result.sameProcAfterEarly?.state.kind,
      "same-process stateless worker survives early recovery"
    ).toBe("running");
    expect(
      result.processOnlyAfterEarly?.state.kind,
      "process-only stateless worker without instanceId survives early recovery"
    ).toBe("running");
    expect(
      [...result.afterExpiry.interrupted].sort(),
      "stateless workers recover once leases expire"
    ).toEqual(
      [result.ephemeralRunId, result.sameProcRunId, result.processOnlyRunId]
        .filter(Boolean)
        .sort()
    );
  });

  it("recovery keeps interrupted ids and surviving adoptions across conflicts, ignores terminal jobs, and excludes own/unowned runs", async () => {
    const store = await memoryStore();
    const dead = { pid: 1, started: "gone" } as const;
    const alive = { pid: 2, started: "here" } as const;
    const deadOwner = { instanceId: "dead-1", ...dead };
    const result = await run(
      Effect.gen(function* () {
        yield* store.commit({
          jobs: [
            ...[
              "jb-dead-1",
              "jb-dead-2",
              "jb-orph-1",
              "jb-orph-2",
              "jb-unowned",
            ].map((id) => ({
              createdAt: 0,
              handler: work,
              id: id as JobId,
              input: null,
              links: {},
              policy: {},
              pool: "default",
              state: { kind: "pending" as const },
            })),
            {
              createdAt: 0,
              handler: work,
              id: "jb-terminal" as JobId,
              input: null,
              links: {},
              policy: {},
              pool: "default",
              state: { cancelledAt: 0, kind: "cancelled" as const },
            },
          ],
          runs: [
            {
              attempt: 1,
              id: "rn-dead-1",
              jobId: "jb-dead-1",
              pool: "default",
              revision: 1,
              state: {
                kind: "running",
                lease: { claimedAt: 0, owner: deadOwner },
              },
            },
            {
              attempt: 1,
              id: "rn-dead-2",
              jobId: "jb-dead-2",
              pool: "default",
              revision: 1,
              state: {
                kind: "running",
                lease: { claimedAt: 0, owner: deadOwner },
              },
            },
            {
              attempt: 1,
              id: "rn-terminal",
              jobId: "jb-terminal",
              pool: "default",
              revision: 1,
              state: {
                kind: "running",
                lease: { claimedAt: 0, expiresAt: 10, owner: deadOwner },
              },
            },
            {
              attempt: 1,
              id: "rn-orph-1",
              jobId: "jb-orph-1",
              pool: "default",
              revision: 1,
              state: {
                availableAt: 60_000,
                kind: "queued",
                owner: deadOwner,
                queuedAt: 0,
              },
            },
            {
              attempt: 1,
              id: "rn-orph-2",
              jobId: "jb-orph-2",
              pool: "default",
              revision: 1,
              state: {
                availableAt: 60_000,
                kind: "queued",
                owner: deadOwner,
                queuedAt: 0,
              },
            },
            {
              attempt: 1,
              id: "rn-unowned",
              jobId: "jb-unowned",
              pool: "default",
              revision: 1,
              state: { availableAt: 60_000, kind: "queued", queuedAt: 0 },
            },
          ],
        });

        const expiredTerminal = yield* recoverExpiredLeases(store, {
          now: 50,
        });
        const terminalJobAfter = yield* store.getJob("jb-terminal");
        const terminalRunsAfter = yield* runsOf(store, "jb-terminal");

        let collidedDead2 = false;
        let collidedOrph1 = false;
        const racing: QueueStoreService = {
          ...store,
          commit: (write) =>
            Effect.gen(function* () {
              if (
                !collidedDead2 &&
                write.runs?.some(
                  (each) =>
                    each.id === "rn-dead-2" && each.state.kind === "interrupted"
                )
              ) {
                collidedDead2 = true;
                yield* settleRun(
                  store,
                  "rn-dead-2",
                  { claimedAt: 0, owner: deadOwner },
                  Exit.succeed(complete("raced"))
                );
              }
              if (
                !collidedOrph1 &&
                write.runs?.some(
                  (each) =>
                    each.id === "rn-orph-1" && each.state.kind === "queued"
                )
              ) {
                collidedOrph1 = true;
                const current = yield* store.getRun("rn-orph-1");
                if (current !== undefined) {
                  yield* store.commit({
                    runs: [
                      {
                        ...current,
                        revision: current.revision + 1,
                        state: { cancelledAt: 0, kind: "cancelled" },
                      },
                    ],
                  });
                }
              }
              return yield* store.commit(write);
            }),
        };

        return yield* withQueue(racing, { identity: alive }, (queue) =>
          Effect.gen(function* () {
            yield* queue.register("work", () => Effect.succeed(complete()));
            yield* queue.pause;
            const mine = yield* queue.submit({
              delayMs: 60_000,
              handler: work,
            });
            const mineRunId = yield* openRunOf(queue, mine.id);
            const summary = yield* queue.recover({
              isOwnerGone: (gone) => gone.started === dead.started,
            });
            return {
              expiredTerminal,
              mineRunId,
              orph2: yield* store.getRun("rn-orph-2"),
              summary,
              terminalJobAfter,
              terminalRunsAfter,
            };
          })
        );
      })
    );

    expect(
      result.expiredTerminal,
      "recoverExpiredLeases frees stray running run under a terminal job"
    ).toEqual(["rn-terminal"]);
    expect(
      result.terminalJobAfter?.state.kind,
      "terminal job stays cancelled and is not resurrected"
    ).toBe("cancelled");
    expect(
      result.terminalRunsAfter.map((each) => each.state.kind),
      "stray run is interrupted without spawning a retry"
    ).toEqual(["interrupted"]);
    expect(
      result.summary.interrupted,
      "rn-dead-1 stays reported after rn-dead-2 conflicts"
    ).toEqual(["rn-dead-1"]);
    expect(
      result.summary.adopted,
      "rn-orph-2 is adopted despite rn-orph-1 conflicting, and mine/unowned are excluded"
    ).toEqual(["rn-orph-2"]);
    expect(result.summary.adopted).not.toContain(result.mineRunId);
    expect(result.summary.adopted).not.toContain("rn-unowned");
    expect(result.orph2?.state).toMatchObject({
      kind: "queued",
      owner: expect.objectContaining(alive),
    });
  });
});
