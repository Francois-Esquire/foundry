import type { JsonValue } from "@foundry/lib/json";
import { isGone, thisProcess } from "@foundry/lib/node/process-identity";
import {
  type Backoff,
  cancelJob,
  cancelSuspension,
  claimRun,
  deleteJob,
  enqueueJob,
  type JobId,
  Queue,
  type QueueEvent,
  type QueueOptions,
  type QueueService,
  type RunHandler,
  type RunOutcome,
  recoverExpiredLeases,
  resolveSuspension,
} from "@foundry/queue";
import { createQueueClient } from "@foundry/queue/client";
import {
  createNodeQueueClient,
  nodeQueueLayer,
  nodeQueueOptions,
} from "@foundry/queue/node";
import { QueueStore, type QueueStoreService } from "@foundry/queue/store";
import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import { Clock, Deferred, Effect, Fiber, Layer, Stream } from "effect";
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

const flaky: RunHandler = ({ job, run: attempt }) =>
  attempt.attempt <= Number(job.input)
    ? Effect.fail({ message: `attempt ${attempt.attempt}`, name: "flaky" })
    : Effect.succeed(complete(attempt.attempt));

const reject: RunHandler = () =>
  Effect.succeed({
    error: { message: "bad input", name: "invalid" },
    kind: "bailed",
  });

const crash: RunHandler = () => Effect.die(new Error("handler bug"));

const coop: RunHandler = (context) =>
  Effect.gen(function* () {
    if (context.checkpoint === undefined) {
      yield* Effect.orDie(context.saveCheckpoint({ step: 1 }));
      return { delayMs: 50, kind: "yield" } satisfies RunOutcome;
    }
    return complete({
      attempt: context.run.attempt,
      checkpoint: context.checkpoint,
    });
  });

const approve: RunHandler = (context) =>
  Effect.gen(function* () {
    const answer = context.resolutions.get("sign-off");
    if (answer === undefined) {
      yield* Effect.orDie(context.saveCheckpoint({ asked: context.job.input }));
      return {
        kind: "suspended",
        suspension: {
          key: "sign-off",
          kind: "human",
          reason: "needs a reviewer",
          request: { ship: context.job.input },
        },
      } satisfies RunOutcome;
    }
    return complete({ answer, checkpoint: context.checkpoint ?? null });
  });

const handler = (name: string) => ({ name });

const retried = (backoff: Backoff | undefined, maxAttempts = 3) => ({
  retry: { ...(backoff === undefined ? {} : { backoff }), maxAttempts },
});

const queuedDelay = (queue: QueueService, jobId: JobId, attempt: number) =>
  Effect.gen(function* () {
    yield* until(
      Effect.map(runsOf(queue, jobId), (all) =>
        all.some((each) => each.attempt === attempt)
      ),
      `${jobId} attempt ${attempt}`
    );
    const runs = yield* runsOf(queue, jobId);
    const queued = runs.find((each) => each.attempt === attempt);
    return queued?.state.kind === "queued"
      ? queued.state.availableAt - queued.state.queuedAt
      : -1;
  });

describe.each(stores)("a build farm on the %s store", (_, open) => {
  it("runs, retries, suspends, cancels, drains, and cleans up many jobs", async () => {
    const store = await open();
    await run(
      withQueue(
        store,
        {
          defaultLimit: 2,
          pools: [{ limit: 1, name: "gpu", state: "active" }],
        },
        (queue) =>
          Effect.gen(function* () {
            const seen: QueueEvent[] = [];
            const events = yield* queue.subscribe;
            yield* Effect.forkScoped(
              Stream.runForEach(events, (event) =>
                Effect.sync(() => {
                  seen.push(event);
                })
              )
            );
            const release = yield* Deferred.make<void>();
            const signals = new Map<string, AbortSignal>();
            yield* queue.register("build", build);
            yield* queue.register("flaky", flaky);
            yield* queue.register("reject", reject);
            yield* queue.register("crash", crash);
            yield* queue.register("approve", approve);
            yield* queue.register("coop", coop);
            yield* queue.register("gate", () =>
              Effect.as(Deferred.await(release), complete("released"))
            );
            yield* queue.register("hang", ({ job, signal }) =>
              Effect.andThen(
                Effect.sync(() => {
                  signals.set(String(job.input), signal);
                }),
                Effect.never
              )
            );
            const started = (input: string) =>
              until(
                Effect.sync(() => signals.has(input)),
                `${input} started`
              );

            const gated = yield* Effect.all(
              [1, 2, 3].map((input) =>
                queue.submit({ handler: handler("gate"), input, pool: "gpu" })
              )
            );
            expect(yield* queue.pools, "gpu at its limit").toEqual([
              { active: 1, limit: 1, name: "gpu", state: "active", waiting: 2 },
            ]);
            yield* queue.configurePool({
              limit: 2,
              name: "gpu",
              state: "active",
            });
            expect(yield* queue.pools, "gpu widened").toEqual([
              { active: 2, limit: 2, name: "gpu", state: "active", waiting: 1 },
            ]);
            yield* queue.configurePool({
              limit: 3,
              name: "gpu",
              state: "paused",
            });
            expect(yield* queue.pools, "gpu paused").toEqual([
              { active: 2, limit: 3, name: "gpu", state: "paused", waiting: 1 },
            ]);
            yield* Deferred.succeed(release, undefined);
            yield* until(
              Effect.map(
                queue.listJobs({ state: "complete" }),
                (jobs) => jobs.length === 2
              ),
              "two gated jobs complete"
            );
            expect(yield* queue.pools, "gpu paused and drained").toEqual([
              { active: 0, limit: 3, name: "gpu", state: "paused", waiting: 1 },
            ]);
            yield* queue.configurePool({
              limit: 3,
              name: "gpu",
              state: "active",
            });
            const gatedJobs = yield* Effect.all(
              gated.map((job) => queue.awaitJob(job.id))
            );
            expect(
              gatedJobs.map((job) => job.state.kind),
              "gated jobs after resume"
            ).toEqual(["complete", "complete", "complete"]);

            const nightly = { idempotencyKey: "nightly" };
            const first = yield* queue.submit({
              handler: handler("build"),
              input: "nightly",
              policy: nightly,
            });
            const again = yield* queue.submit({
              handler: handler("build"),
              input: "ignored",
              policy: nightly,
            });
            expect(again.id, "idempotent submit").toBe(first.id);
            expect(
              (yield* queue.awaitJob(first.id)).state,
              "idempotent job ran once"
            ).toMatchObject({ kind: "complete", output: "nightly" });
            expect(
              (yield* queue.listJobs({ idempotencyKey: "nightly" })).length,
              "one job holds the key"
            ).toBe(1);

            const chosen = yield* queue.submit({
              handler: handler("build"),
              input: "chosen",
              runId: "rn-chosen",
            });
            yield* queue.awaitJob(chosen.id);
            expect(
              (yield* runsOf(queue, chosen.id)).map((each) => each.id),
              "chosen run id"
            ).toEqual(["rn-chosen"]);
            expect(
              (yield* queue.getRun("rn-chosen"))?.state.kind,
              "chosen run read back"
            ).toBe("complete");

            const at = yield* Clock.currentTimeMillis;
            const delayed = yield* queue.submit({
              delayMs: 1000,
              handler: handler("build"),
              input: "delayed",
            });
            expect(
              (yield* runsOf(queue, delayed.id))[0]?.state,
              "delayed run queued"
            ).toMatchObject({ availableAt: at + 1000, kind: "queued" });
            yield* TestClock.adjust(999);
            expect(
              (yield* queue.getJob(delayed.id))?.state.kind,
              "delayed before due"
            ).toBe("pending");
            yield* TestClock.adjust(1);
            expect(
              (yield* queue.awaitJob(delayed.id)).state,
              "delayed after due"
            ).toMatchObject({ kind: "complete", output: "delayed" });

            const yielded = yield* queue.submit({
              handler: handler("coop"),
            });
            yield* until(
              Effect.map(
                runsOf(queue, yielded.id),
                ([runState]) =>
                  runState?.state.kind === "queued" &&
                  runState.checkpoint !== undefined
              ),
              "coop run yielded with checkpoint"
            );
            expect(
              (yield* queue.getJob(yielded.id))?.state.kind,
              "yielded job pending before delay"
            ).toBe("pending");
            yield* TestClock.adjust(50);
            expect(
              (yield* queue.awaitJob(yielded.id)).state,
              "yielded job completes on same attempt with checkpoint"
            ).toMatchObject({
              kind: "complete",
              output: { attempt: 1, checkpoint: { step: 1 } },
            });

            const backoffs: readonly (readonly [
              string,
              Backoff,
              readonly [number, number],
            ])[] = [
              ["fixed", { delayMs: 100, kind: "fixed" }, [100, 100]],
              [
                "linear",
                { initialMs: 100, kind: "linear", stepMs: 50 },
                [100, 150],
              ],
              [
                "exponential",
                { factor: 3, initialMs: 100, kind: "exponential" },
                [100, 300],
              ],
              [
                "capped",
                { initialMs: 100, kind: "exponential", maxDelayMs: 150 },
                [100, 150],
              ],
            ];
            const retrying = yield* Effect.all(
              backoffs.map(([, backoff]) =>
                queue.submit({
                  handler: handler("flaky"),
                  input: 2,
                  policy: retried(backoff),
                })
              )
            );
            const jittered = yield* queue.submit({
              handler: handler("flaky"),
              input: 2,
              policy: retried({ initialMs: 100, kind: "jittered" }),
            });
            const secondDelays = yield* Effect.all(
              retrying.map((job) => queuedDelay(queue, job.id, 2))
            );
            expect(secondDelays, "first backoff").toEqual(
              backoffs.map(([, , [delay]]) => delay)
            );
            const firstJitter = yield* queuedDelay(queue, jittered.id, 2);
            expect(
              firstJitter >= 50 && firstJitter <= 100,
              `first jitter ${firstJitter}`
            ).toBe(true);
            yield* TestClock.adjust(100);
            const thirdDelays = yield* Effect.all(
              retrying.map((job) => queuedDelay(queue, job.id, 3))
            );
            expect(thirdDelays, "second backoff").toEqual(
              backoffs.map(([, , [, delay]]) => delay)
            );
            const secondJitter = yield* queuedDelay(queue, jittered.id, 3);
            expect(
              secondJitter >= 100 && secondJitter <= 200,
              `second jitter ${secondJitter}`
            ).toBe(true);
            yield* TestClock.adjust(300);
            for (const job of [...retrying, jittered]) {
              expect(
                (yield* queue.awaitJob(job.id)).state,
                `retried ${job.id}`
              ).toMatchObject({ kind: "complete", output: 3 });
              expect(
                (yield* runsOf(queue, job.id)).map((each) => [
                  each.attempt,
                  each.state.kind,
                ]),
                `retried runs ${job.id}`
              ).toEqual([
                [1, "failed"],
                [2, "failed"],
                [3, "complete"],
              ]);
            }

            const exhausted = yield* queue.submit({
              handler: handler("flaky"),
              input: 5,
              policy: retried(undefined, 2),
            });
            const exhaustedJob = yield* queue.awaitJob(exhausted.id);
            const exhaustedRuns = yield* runsOf(queue, exhausted.id);
            expect(exhaustedJob.state, "retries exhausted").toMatchObject({
              error: { message: "attempt 2", name: "flaky" },
              kind: "failed",
              lastRunId: exhaustedRuns[1]?.id,
            });
            expect(
              exhaustedRuns.map((each) => each.state),
              "exhausted runs"
            ).toMatchObject([
              { kind: "failed", retryable: true },
              { kind: "failed", retryable: false },
            ]);
            const outOfTime = yield* queue.submit({
              handler: handler("flaky"),
              input: 5,
              policy: {
                retry: {
                  backoff: { delayMs: 100, kind: "fixed" },
                  maxAttempts: 5,
                  maxElapsedMs: 50,
                },
              },
            });
            expect(
              (yield* queue.awaitJob(outOfTime.id)).state.kind,
              "out of elapsed time"
            ).toBe("failed");
            expect(
              (yield* runsOf(queue, outOfTime.id)).length,
              "one run before the deadline"
            ).toBe(1);

            const bailed = yield* queue.submit({
              handler: handler("reject"),
              policy: retried(undefined, 5),
            });
            expect(
              (yield* queue.awaitJob(bailed.id)).state,
              "bailed"
            ).toMatchObject({ error: { name: "invalid" }, kind: "failed" });
            expect(
              (yield* runsOf(queue, bailed.id)).length,
              "bailed never retried"
            ).toBe(1);
            const crashed = yield* queue.submit({ handler: handler("crash") });
            expect(
              (yield* queue.awaitJob(crashed.id)).state,
              "crashed"
            ).toMatchObject({ error: { name: "defect" }, kind: "failed" });

            const shipped = yield* queue.submit({
              handler: handler("approve"),
              input: "v1",
            });
            yield* jobIn(queue, shipped.id, "suspended");
            const shippedRun = yield* openRunOf(queue, shipped.id);
            const [question] = yield* queue.listSuspensions({
              runId: shippedRun,
              state: "pending",
            });
            if (question === undefined) {
              return yield* Effect.die(new Error("no pending suspension"));
            }
            expect(question, "suspension opened").toMatchObject({
              key: "sign-off",
              request: { ship: "v1" },
              revision: 0,
            });
            expect(
              yield* queue.getSuspension(question.id),
              "suspension read back"
            ).toEqual(question);
            expect(
              (yield* queue.getRun(shippedRun))?.checkpoint,
              "checkpoint saved before suspending"
            ).toEqual({ asked: "v1" });
            const answered = yield* queue.resolveSuspension(
              question.id,
              "yes",
              {
                expectedRevision: question.revision,
              }
            );
            expect(answered.state, "suspension resolved").toMatchObject({
              kind: "resolved",
              value: "yes",
            });
            expect(
              (yield* queue.awaitJob(shipped.id)).state,
              "resumed with answer and checkpoint"
            ).toMatchObject({
              kind: "complete",
              output: { answer: "yes", checkpoint: { asked: "v1" } },
            });
            expect(
              (yield* runsOf(queue, shipped.id)).map((each) => each.state.kind),
              "resumed in the same run"
            ).toEqual(["complete"]);
            const withdrawn = yield* queue.submit({
              handler: handler("approve"),
              input: "v2",
            });
            yield* jobIn(queue, withdrawn.id, "suspended");
            const [unanswered] = yield* queue.listSuspensions({
              runId: yield* openRunOf(queue, withdrawn.id),
            });
            if (unanswered === undefined) {
              return yield* Effect.die(new Error("no second suspension"));
            }
            expect(
              (yield* queue.cancelSuspension(unanswered.id, "withdrawn")).state,
              "suspension cancelled"
            ).toMatchObject({ kind: "cancelled", reason: "withdrawn" });
            expect(
              (yield* queue.getJob(withdrawn.id))?.state,
              "job cancelled with its suspension"
            ).toMatchObject({ kind: "cancelled", reason: "withdrawn" });

            const slow = yield* queue.submit({
              handler: handler("hang"),
              input: "slow",
              policy: { timeoutMs: 500 },
            });
            yield* started("slow");
            yield* TestClock.adjust(500);
            expect(
              (yield* queue.awaitJob(slow.id)).state,
              "timed out"
            ).toMatchObject({ error: { name: "timeout" }, kind: "failed" });
            expect(signals.get("slow")?.aborted, "timeout aborts").toBe(true);

            const held = yield* queue.submit({
              handler: handler("hang"),
              input: "held",
            });
            yield* started("held");
            const heldRun = yield* openRunOf(queue, held.id);
            expect(
              (yield* queue.abandon(heldRun, { message: "x", name: "x" })).state
                .kind,
              "abandon leaves a run this queue drives"
            ).toBe("running");
            yield* queue.cancel(held.id, "stop");
            expect(
              (yield* queue.getJob(held.id))?.state,
              "running job cancelled"
            ).toMatchObject({ kind: "cancelled", reason: "stop" });
            expect(signals.get("held")?.aborted, "cancel aborts").toBe(true);
            const later = yield* queue.submit({
              delayMs: 60_000,
              handler: handler("hang"),
              input: "later",
            });
            yield* queue.cancel(
              yield* openRunOf(queue, later.id),
              "not needed"
            );
            expect(
              (yield* runsOf(queue, later.id)).map((each) => each.state.kind),
              "queued run cancelled"
            ).toEqual(["cancelled"]);
            yield* queue.cancel(chosen.id, "too late");
            expect(
              (yield* queue.getJob(chosen.id))?.state.kind,
              "cancelling a settled job"
            ).toBe("complete");
            const orphan = yield* queue.submit({
              delayMs: 60_000,
              handler: handler("build"),
              policy: retried(undefined, 3),
            });
            const orphanRun = yield* openRunOf(queue, orphan.id);
            const lost = { message: "its worker exited", name: "Lost" };
            const abandoned = yield* queue.abandon(orphanRun, lost);
            expect(abandoned.state, "abandoned without retry").toMatchObject({
              error: lost,
              kind: "failed",
              retryable: false,
            });
            expect(
              yield* queue.abandon(orphanRun, { message: "again", name: "x" }),
              "abandoning twice"
            ).toEqual(abandoned);

            const drained = yield* queue.submit({
              handler: handler("hang"),
              input: "drained",
            });
            yield* started("drained");
            const draining = yield* Effect.forkChild(queue.drain(1000));
            yield* TestClock.adjust(1000);
            yield* Fiber.join(draining);
            expect(
              (yield* runsOf(queue, drained.id))[0]?.state,
              "drain interrupts what outlives grace"
            ).toMatchObject({ kind: "interrupted", reason: "drained" });
            expect(
              (yield* queue.getJob(drained.id))?.state,
              "drained job failed"
            ).toMatchObject({ error: { name: "interrupted" }, kind: "failed" });
            const late = yield* queue.submit({
              handler: handler("build"),
              input: "late",
            });
            expect(
              (yield* queue.getJob(late.id))?.state.kind,
              "nothing starts while drained"
            ).toBe("pending");
            yield* queue.resume;
            expect(
              (yield* queue.awaitJob(late.id)).state.kind,
              "resumed queue runs late work"
            ).toBe("complete");
            yield* queue.pause;
            const paused = yield* queue.submit({ handler: handler("build") });
            yield* queue.drainUntilIdle();
            expect(
              (yield* queue.getJob(paused.id))?.state.kind,
              "paused queue is idle with work queued"
            ).toBe("pending");
            yield* queue.resume;
            yield* queue.drainUntilIdle();
            expect(
              (yield* queue.getJob(paused.id))?.state.kind,
              "idle after resume"
            ).toBe("complete");

            const all = yield* queue.listJobs();
            expect(
              (yield* queue.listJobs({ state: "complete" })).length,
              "complete jobs"
            ).toBe(15);
            expect(
              (yield* queue.listJobs({ state: "failed" })).length,
              "failed jobs"
            ).toBe(7);
            expect(
              (yield* queue.listJobs({ state: "cancelled" })).length,
              "cancelled jobs"
            ).toBe(3);
            expect(all.length, "every job settled").toBe(25);
            expect(
              (yield* queue.listRuns({ state: "interrupted" })).length,
              "interrupted runs"
            ).toBe(1);
            for (const job of all) {
              yield* queue.deleteJob(job.id);
            }
            expect(
              yield* Effect.all([
                queue.listJobs(),
                queue.listRuns(),
                queue.listSuspensions(),
              ]),
              "cleaned up"
            ).toEqual([[], [], []]);
            yield* queue.drain(10);
            yield* until(
              Effect.sync(() => seen.some((e) => e.type === "job.removed")),
              "removal events"
            );
            expect(
              [...new Set(seen.map((event) => event.type))].sort(),
              "event types seen"
            ).toEqual([
              "job.removed",
              "job.settled",
              "job.submitted",
              "run.cancelled",
              "run.completed",
              "run.failed",
              "run.interrupted",
              "run.queued",
              "run.resumed",
              "run.started",
              "run.suspended",
              "suspension.cancelled",
              "suspension.opened",
              "suspension.resolved",
            ]);
            expect(
              seen
                .filter((event) => "job" in event && event.job.id === first.id)
                .map((event) => event.type),
              "one job's story"
            ).toEqual(["job.submitted", "job.settled", "job.removed"]);
          })
      )
    );
  });
});

describe("refusals", () => {
  it("refuses what a caller may not do and changes nothing", async () => {
    const store = await memoryStore();
    await run(
      withQueue(store, {}, (queue) =>
        Effect.gen(function* () {
          yield* queue.register("build", build);
          yield* queue.register("approve", approve);
          const open = yield* queue.submit({
            delayMs: 60_000,
            handler: handler("build"),
          });
          const openRun = yield* openRunOf(queue, open.id);
          const asking = yield* queue.submit({ handler: handler("approve") });
          const withdrawn = yield* queue.submit({
            handler: handler("approve"),
          });
          yield* jobIn(queue, asking.id, "suspended");
          yield* jobIn(queue, withdrawn.id, "suspended");
          const [pending] = yield* queue.listSuspensions({
            runId: yield* openRunOf(queue, asking.id),
          });
          const [settled] = yield* queue.listSuspensions({
            runId: yield* openRunOf(queue, withdrawn.id),
          });
          if (pending === undefined || settled === undefined) {
            return yield* Effect.die(new Error("suspensions missing"));
          }
          yield* queue.cancelSuspension(settled.id);
          const before = yield* Effect.all([
            queue.listJobs(),
            queue.listRuns(),
            queue.listSuspensions(),
          ]);
          const retry = (policy: unknown) =>
            queue.submit({
              handler: handler("build"),
              policy: { retry: policy as never },
            });
          const refusals: readonly (readonly [
            string,
            Effect.Effect<unknown, { readonly _tag: string }>,
            string,
          ])[] = [
            [
              "unregistered handler",
              queue.submit({ handler: handler("missing") }),
              "HandlerNotRegisteredError",
            ],
            [
              "second registration",
              queue.register("build", build),
              "HandlerAlreadyRegisteredError",
            ],
            [
              "zero attempts",
              retry({ maxAttempts: 0 }),
              "InvalidRetryPolicyError",
            ],
            [
              "fractional attempts",
              retry({ maxAttempts: 1.5 }),
              "InvalidRetryPolicyError",
            ],
            [
              "negative fixed delay",
              retry({
                backoff: { delayMs: -1, kind: "fixed" },
                maxAttempts: 2,
              }),
              "InvalidRetryPolicyError",
            ],
            [
              "endless linear step",
              retry({
                backoff: {
                  initialMs: 0,
                  kind: "linear",
                  stepMs: Number.POSITIVE_INFINITY,
                },
                maxAttempts: 2,
              }),
              "InvalidRetryPolicyError",
            ],
            [
              "shrinking exponential",
              retry({
                backoff: { factor: 0.5, initialMs: 1, kind: "exponential" },
                maxAttempts: 2,
              }),
              "InvalidRetryPolicyError",
            ],
            [
              "jittered without a start",
              retry({
                backoff: { initialMs: Number.NaN, kind: "jittered" },
                maxAttempts: 2,
              }),
              "InvalidRetryPolicyError",
            ],
            [
              "unknown backoff",
              retry({ backoff: { kind: "random" }, maxAttempts: 2 }),
              "InvalidRetryPolicyError",
            ],
            [
              "negative elapsed limit",
              retry({ maxAttempts: 2, maxElapsedMs: -1 }),
              "InvalidRetryPolicyError",
            ],
            [
              "taken run id",
              queue.submit({ handler: handler("build"), runId: openRun }),
              "RunAlreadyExistsError",
            ],
            [
              "zero pool limit",
              queue.configurePool({ limit: 0, name: "p", state: "active" }),
              "InvalidPoolLimitError",
            ],
            [
              "fractional pool limit",
              queue.configurePool({ limit: 1.5, name: "p", state: "active" }),
              "InvalidPoolLimitError",
            ],
            [
              "deleting an open job",
              queue.deleteJob(open.id),
              "JobNotSettledError",
            ],
            [
              "deleting a missing job",
              queue.deleteJob("jb-missing"),
              "JobNotFoundError",
            ],
            [
              "cancelling a missing job",
              queue.cancel("jb-missing"),
              "JobNotFoundError",
            ],
            [
              "cancelling a missing run",
              queue.cancel("rn-missing"),
              "RunNotFoundError",
            ],
            [
              "abandoning a missing run",
              queue.abandon("rn-missing", { message: "x", name: "x" }),
              "RunNotFoundError",
            ],
            [
              "awaiting a missing job",
              queue.awaitJob("jb-missing"),
              "JobNotFoundError",
            ],
            [
              "resolving a missing suspension",
              queue.resolveSuspension("su-missing", true),
              "SuspensionNotFoundError",
            ],
            [
              "cancelling a missing suspension",
              queue.cancelSuspension("su-missing"),
              "SuspensionNotFoundError",
            ],
            [
              "resolving at a stale revision",
              queue.resolveSuspension(pending.id, true, {
                expectedRevision: pending.revision + 1,
              }),
              "StaleSuspensionRevisionError",
            ],
            [
              "resolving a cancelled suspension",
              queue.resolveSuspension(settled.id, true),
              "SuspensionAlreadySettledError",
            ],
            [
              "cancelling a cancelled suspension",
              queue.cancelSuspension(settled.id),
              "SuspensionAlreadySettledError",
            ],
            [
              "enqueueing a bad policy",
              enqueueJob(store, {
                handler: handler("build"),
                policy: { retry: { maxAttempts: 0 } },
              }),
              "InvalidRetryPolicyError",
            ],
            [
              "enqueueing a taken run id",
              enqueueJob(store, { handler: handler("build"), runId: openRun }),
              "RunAlreadyExistsError",
            ],
            [
              "stateless delete of an open job",
              deleteJob(store, open.id),
              "JobNotSettledError",
            ],
            [
              "stateless cancel of a missing run",
              cancelJob(store, "rn-missing"),
              "RunNotFoundError",
            ],
            [
              "stateless resolve at a stale revision",
              resolveSuspension(store, pending.id, true, {
                expectedRevision: 9,
              }),
              "StaleSuspensionRevisionError",
            ],
            [
              "stateless cancel of a cancelled suspension",
              cancelSuspension(store, settled.id),
              "SuspensionAlreadySettledError",
            ],
          ];
          for (const [stage, attempt, tag] of refusals) {
            expect((yield* Effect.flip(attempt))._tag, stage).toBe(tag);
          }
          expect(
            yield* claimRun(store, { scanLimit: Number.NaN }),
            "claim with no scan"
          ).toBeUndefined();
          expect(
            yield* recoverExpiredLeases(store, { limit: 0 }),
            "recover nothing"
          ).toEqual([]);
          expect(
            yield* Effect.all([
              queue.listJobs(),
              queue.listRuns(),
              queue.listSuspensions(),
            ]),
            "nothing changed"
          ).toEqual(before);
        })
      )
    );
    const startups: readonly (readonly [string, QueueOptions, boolean])[] = [
      ["default limit of zero", { defaultLimit: 0 }, false],
      [
        "startup pool of zero",
        { pools: [{ limit: 0, name: "p", state: "active" }] },
        false,
      ],
      ["a stored pool of zero", {}, true],
    ];
    for (const [stage, options, stored] of startups) {
      const fresh = await memoryStore();
      if (stored) {
        await run(
          fresh.commit({ pools: [{ limit: 0, name: "p", state: "active" }] })
        );
      }
      const error = await run(
        Effect.flip(withQueue(fresh, options, () => Effect.void))
      );
      expect(error._tag, stage).toBe("InvalidPoolLimitError");
    }
  });
});

describe("the promise client", () => {
  it("runs plain, async, and Effect handlers and exposes the queue as promises", async () => {
    const client = createQueueClient({ defaultLimit: 4 });
    const events: string[] = [];
    try {
      const unsubscribe = client.subscribe((event) => {
        events.push(event.type);
      });
      client.subscribe(() => {
        throw new Error("a broken listener");
      });
      await client.register("plain", ({ job }) => complete(job.input));
      await client.register("async", async (context) => {
        await context.saveCheckpoint("kept");
        return complete({ checkpoint: "kept", input: context.job.input });
      });
      await client.register("effect", (context) =>
        Effect.as(context.saveCheckpoint("saved"), complete("effect"))
      );
      await client.register("throws", () => {
        throw new TypeError("sync throw");
      });
      await client.register("rejects", () => Promise.reject("not an error"));
      await client.register("asks", ({ resolutions }) =>
        resolutions.has("go")
          ? complete("went")
          : {
              kind: "suspended",
              suspension: { key: "go", kind: "human", reason: "", request: 1 },
            }
      );
      await client.register("hang", () => new Promise<never>(() => undefined));

      const plain = await client.submit({
        handler: handler("plain"),
        input: 1,
      });
      const asynchronous = await client.submit({ handler: handler("async") });
      const effect = await client.submit({ handler: handler("effect") });
      const throws = await client.submit({ handler: handler("throws") });
      const rejects = await client.submit({ handler: handler("rejects") });
      const asks = await client.submit({ handler: handler("asks") });
      await client.drainUntilIdle();
      await client.resume();
      expect((await client.awaitJob(plain.id)).state, "plain").toMatchObject({
        output: 1,
      });
      expect(
        (await client.getJob(asynchronous.id))?.state,
        "async"
      ).toMatchObject({ output: { checkpoint: "kept" } });
      const [effectRun] = await client.listRuns({ jobId: effect.id });
      expect(effectRun?.checkpoint, "effect checkpoint").toBe("saved");
      expect(
        (await client.getRun(effectRun?.id ?? "rn-none"))?.state.kind,
        "effect run"
      ).toBe("complete");
      expect((await client.getJob(throws.id))?.state, "throws").toMatchObject({
        error: { message: "sync throw", name: "TypeError" },
        kind: "failed",
      });
      expect((await client.getJob(rejects.id))?.state, "rejects").toMatchObject(
        { error: { message: "not an error", name: "Error" } }
      );
      const [question] = await client.listSuspensions({ state: "pending" });
      expect(
        (await client.getSuspension(question?.id ?? "su-none"))?.request,
        "suspension"
      ).toBe(1);
      await client.resolveSuspension(question?.id ?? "su-none", true);
      expect((await client.awaitJob(asks.id)).state, "resumed").toMatchObject({
        output: "went",
      });
      const second = await client.submit({ handler: handler("asks") });
      await client.drainUntilIdle();
      const [another] = await client.listSuspensions({ state: "pending" });
      await client.cancelSuspension(another?.id ?? "su-none", "no");
      expect((await client.getJob(second.id))?.state.kind, "withdrawn").toBe(
        "cancelled"
      );

      await client.configurePool({ limit: 1, name: "slow", state: "active" });
      const hung = await client.submit({
        handler: handler("hang"),
        pool: "slow",
      });
      expect(await client.pools(), "pools").toContainEqual({
        active: 1,
        limit: 1,
        name: "slow",
        state: "active",
        waiting: 0,
      });
      const [hungRun] = await client.listRuns({ jobId: hung.id });
      expect(
        (
          await client.abandon(hungRun?.id ?? "rn-none", {
            message: "x",
            name: "x",
          })
        ).state.kind,
        "abandon leaves a live run"
      ).toBe("running");
      await client.cancel(hung.id, "stop");
      await client.pause();
      const paused = await client.submit({ handler: handler("plain") });
      await client.drain();
      expect((await client.getJob(paused.id))?.state.kind, "paused").toBe(
        "pending"
      );
      const [pausedRun] = await client.listRuns({ jobId: paused.id });
      expect(await client.recover(), "recover").toEqual({
        adopted: [pausedRun?.id],
        interrupted: [],
      });
      expect(await client.retire(), "retire").toEqual([pausedRun?.id]);
      await client.deleteJob(plain.id);
      expect(
        (await client.listJobs()).map((job) => job.id),
        "deleted"
      ).not.toContain(plain.id);
      await expect(
        client.submit({ handler: handler("missing") }),
        "refusal rejects"
      ).rejects.toMatchObject({ _tag: "QueueRetiringError" });
      unsubscribe();
      const heard = events.length;
      await client.deleteJob(asks.id);
      expect(events.length, "unsubscribed").toBe(heard);
      expect(events, "events").toContain("job.removed");
    } finally {
      await client.dispose();
    }
  });

  it("fills in this process's identity and liveness from the node entry", async () => {
    const custom = { pid: 42, started: "custom" } as const;
    const alive = () => false;
    expect(nodeQueueOptions(), "defaults").toEqual({
      identity: thisProcess(),
      isOwnerGone: isGone,
    });
    expect(
      nodeQueueOptions({ identity: custom, isOwnerGone: alive }),
      "overrides"
    ).toEqual({ identity: custom, isOwnerGone: alive });
    const store = await memoryStore();
    const summary = await run(
      Effect.scoped(Effect.flatMap(Queue, (queue) => queue.recover())).pipe(
        Effect.provide(
          nodeQueueLayer().pipe(Layer.provide(Layer.succeed(QueueStore, store)))
        )
      )
    );
    expect(summary, "node layer").toEqual({ adopted: [], interrupted: [] });
    expect(
      await run(
        Effect.scoped(Effect.flatMap(Queue, (queue) => queue.pools)).pipe(
          Effect.provide(Queue.memory({ defaultLimit: 3 }))
        )
      ),
      "portable memory layer"
    ).toEqual([]);
    for (const client of [
      createNodeQueueClient({ store: Layer.succeed(QueueStore, store) }),
      createNodeQueueClient(),
    ]) {
      try {
        await client.register("plain", () => complete("node"));
        const job = await client.submit({ handler: handler("plain") });
        expect(
          (await client.awaitJob(job.id)).state,
          "node client"
        ).toMatchObject({ output: "node" });
      } finally {
        await client.dispose();
      }
    }
  });
});
