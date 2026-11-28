import type { JsonValue } from "@foundry/lib/json";
import {
  claimRun,
  enqueueJob,
  type RunContext,
  StoreError,
  saveRunCheckpoint,
  settleRun,
  yieldRun,
} from "@foundry/queue";
import { makeMemoryQueueStore } from "@foundry/queue/store/memory";
import {
  Duration,
  Effect,
  Exit,
  Schedule,
  TestClock,
  TestContext,
} from "effect";
import { describe, expect, test } from "vitest";
import { WorkflowCheckpointSchema, workflowHandler } from "../queue-handler";
import { toSchedule } from "../retry-schedule";
import { StepSnapshotSchema } from "../schema";
import { MessageLog } from "../slices/channel-log";
import { Channels } from "../slices/channels";
import { Snapshot } from "../slices/snapshot";
import { Step } from "../step";
import { Workflow } from "../workflow";
import { settledJob, withDurableQueue } from "./helpers/durable-queue";

const TEST_JOB_BASE = {
  createdAt: 0,
  handler: { name: "test" },
  id: "jb-test" as const,
  input: null,
  links: {},
  policy: {},
  pool: "default",
  state: { attempt: 1, kind: "active" as const, runId: "rn-test" as const },
};

const TEST_RUN_BASE = {
  attempt: 1,
  id: "rn-test" as const,
  jobId: "jb-test" as const,
  pool: "default",
  revision: 1,
  startedAt: 0,
  state: {
    kind: "running" as const,
    lease: {
      claimedAt: 0,
      owner: { host: "test", instanceId: "i-1", pid: 1, started: null },
    },
  },
};

function makeRunContext(overrides: Partial<RunContext> = {}): RunContext {
  return {
    checkpoint: undefined,
    job: TEST_JOB_BASE,
    resolutions: new Map(),
    run: TEST_RUN_BASE,
    saveCheckpoint: () => Effect.void,
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function scheduleDelaysMs(
  schedule: Schedule.Schedule<unknown>,
  n: number
): Promise<number[]> {
  const inputs = Array.from({ length: n }, () => undefined);
  const out = await Effect.runPromise(
    Schedule.run(Schedule.delays(schedule), 0, inputs)
  );
  return Array.from(out).map((d) => Duration.toMillis(d));
}

describe("Cloud-native readiness — RunContext.signal propagation", () => {
  test("aborting context.signal aborts in-flight step.signal and fails the turn", async () => {
    const controller = new AbortController();
    let stepSignalAborted = false;
    const handler = workflowHandler(() =>
      Step.create<null, string>({
        execute: (_input, ctx) =>
          new Promise<string>((resolve) => {
            ctx.signal.addEventListener(
              "abort",
              () => {
                stepSignalAborted = ctx.signal.aborted;
                resolve("ignored-after-abort");
              },
              { once: true }
            );
            queueMicrotask(() => controller.abort("worker-timeout"));
          }),
        input: null,
        name: "inflight",
      })
    );

    const exit = await Effect.runPromiseExit(
      handler(makeRunContext({ signal: controller.signal }))
    );

    expect(stepSignalAborted).toBe(true);
    expect(Exit.isFailure(exit)).toBe(true);
  });

  test("pre-aborted context.signal fails immediately without executing steps", async () => {
    const controller = new AbortController();
    controller.abort("already-cancelled");
    let executed = false;

    const handler = workflowHandler(() =>
      Step.create<null, string>({
        execute: async () => {
          executed = true;
          return "should-not-run";
        },
        input: null,
        name: "never",
      })
    );

    const exit = await Effect.runPromiseExit(
      handler(makeRunContext({ signal: controller.signal }))
    );

    expect(executed).toBe(false);
    expect(Exit.isFailure(exit)).toBe(true);
  });
});

describe("Cloud-native readiness — Bounded stream buffering & scoped chunksFor", () => {
  test("MessageLog keeps only the last N messages when bounded and stores none at capacity 0", async () => {
    const bounded = new MessageLog<number>(3);
    for (let i = 1; i <= 5; i += 1) {
      bounded.record(i);
    }
    bounded.close();
    const seenBounded: number[] = [];
    for await (const item of bounded.subscribe()) {
      seenBounded.push(item);
    }
    expect(seenBounded).toEqual([3, 4, 5]);

    const zero = new MessageLog<number>(0);
    zero.record(1);
    zero.record(2);
    zero.close();
    const seenZero: number[] = [];
    for await (const item of zero.subscribe()) {
      seenZero.push(item);
    }
    expect(seenZero).toEqual([]);
  });

  test("workflowHandler defaults channelHistoryCapacity to 0 while configurable capacity replays", async () => {
    const readLate = async (capacity: number | undefined): Promise<number> => {
      let lateCount = 0;
      let reading: Promise<void> | undefined;
      const handler = workflowHandler(
        () =>
          Step.create<null, string>({
            execute: async (_input, ctx) => {
              ctx.write("a");
              ctx.write("b");
              ctx.write("c");
              return "ok";
            },
            input: null,
            name: "stream-step",
          }),
        {
          ...(capacity === undefined
            ? {}
            : { channelHistoryCapacity: capacity }),
          onFinish: (_runId, workflow) => {
            expect(workflow.root.channels.historyCapacity).toBe(capacity ?? 0);
            const reader = workflow.root.subscribe().getReader();
            reading = (async () => {
              let count = 0;
              for (;;) {
                const { done } = await reader.read();
                if (done) {
                  break;
                }
                count += 1;
              }
              lateCount = count;
            })();
          },
        }
      );

      await Effect.runPromise(handler(makeRunContext()));
      await reading;
      return lateCount;
    };

    expect(await readLate(undefined)).toBe(0);
    expect(await readLate(2)).toBe(2);
  });

  test("Channels.chunksFor closes cleanly when the Channels scope closes", async () => {
    const readerDone = await Effect.runPromise(
      Effect.gen(function* () {
        let stream: ReadableStream<unknown> | undefined;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const snap = yield* Snapshot.make();
            const channels = yield* Channels.make(snap);
            stream = channels.chunksFor("step-a");
          })
        );
        if (stream === undefined) {
          throw new Error("expected stream");
        }
        const reader = stream.getReader();
        const next = yield* Effect.promise(() => reader.read());
        return next.done;
      })
    );
    expect(readerDone).toBe(true);
  });
});

describe("Cloud-native readiness — Safe checkpointing & transient persistence", () => {
  test("checkpointMode sync serializes step saves without overlap even under parallel steps", async () => {
    let activeSaves = 0;
    let maxActiveSaves = 0;
    let saveCount = 0;

    const handler = workflowHandler(
      () =>
        Step.create<null, JsonValue>({
          execute: async (_input, ctx) => {
            const res = await ctx.parallel({
              a: {
                input: 1,
                step: Step.create<unknown, unknown>({
                  execute: async (n) => (n as number) + 1,
                  input: 0,
                  name: "a",
                }),
              },
              b: {
                input: 2,
                step: Step.create<unknown, unknown>({
                  execute: async (n) => (n as number) + 2,
                  input: 0,
                  name: "b",
                }),
              },
            });
            return res as JsonValue;
          },
          input: null,
          name: "par-sync",
        }),
      { checkpointMode: "sync" }
    );

    const outcome = await Effect.runPromise(
      handler(
        makeRunContext({
          saveCheckpoint: () =>
            Effect.promise(async () => {
              activeSaves += 1;
              maxActiveSaves = Math.max(maxActiveSaves, activeSaves);
              saveCount += 1;
              await new Promise((resolve) => setTimeout(resolve, 10));
              activeSaves -= 1;
            }),
        })
      )
    );

    expect(outcome).toEqual({ kind: "complete", output: { a: 2, b: 4 } });
    expect(maxActiveSaves).toBe(1);
    expect(saveCount).toBeGreaterThanOrEqual(2);
  });

  test("maxCheckpointBytes guard bails with checkpoint-too-large before calling saveCheckpoint", async () => {
    let saveCalls = 0;
    const handler = workflowHandler(
      () =>
        Step.create<null, string>({
          execute: async () => "x".repeat(2048),
          input: null,
          name: "huge",
        }),
      { maxCheckpointBytes: 256 }
    );

    const outcome = await Effect.runPromise(
      handler(
        makeRunContext({
          saveCheckpoint: () =>
            Effect.sync(() => {
              saveCalls += 1;
            }),
        })
      )
    );

    expect(saveCalls).toBe(0);
    expect(outcome).toMatchObject({
      error: {
        message: expect.stringContaining("maxCheckpointBytes"),
        name: "checkpoint-too-large",
      },
      kind: "bailed",
    });
  });

  test.each(["sync", "streaming"] as const)(
    "persistent saveCheckpoint errors surface in %s mode instead of being swallowed",
    async (checkpointMode) => {
      const handler = workflowHandler(
        () =>
          Step.create<null, string>({
            execute: async (_input, ctx) => {
              await ctx.next();
              return "done";
            },
            input: null,
            name: "root",
          }).step<null, string>({
            execute: async () => "step-1",
            input: null,
            name: "first",
          }),
        { checkpointMode }
      );

      const exit = await Effect.runPromiseExit(
        handler(
          makeRunContext({
            saveCheckpoint: () =>
              Effect.fail(new StoreError({ cause: new Error("disk full") })),
          })
        )
      );

      expect(Exit.isFailure(exit)).toBe(true);
    }
  );

  test("transient persistence strips both step outputs and tree.input from checkpoints", async () => {
    const saved: JsonValue[] = [];
    const root = Step.create<{ readonly secret: string }, string>({
      execute: async (input) => `used:${input.secret}`,
      input: { secret: "top-secret-token" },
      name: "secret-step",
    });
    const handler = workflowHandler(() =>
      Workflow.attach(
        root,
        { secret: "top-secret-token" },
        {
          results: "transient",
        }
      )
    );

    const outcome = await Effect.runPromise(
      handler(
        makeRunContext({
          saveCheckpoint: (value) =>
            Effect.sync(() => {
              saved.push(value);
            }),
        })
      )
    );

    expect(outcome).toEqual({ kind: "complete", output: null });
    expect(saved.length).toBeGreaterThan(0);
    const serialized = JSON.stringify(saved);
    expect(serialized).not.toContain("top-secret-token");
    expect(serialized).not.toContain("used:");
    const parsed = WorkflowCheckpointSchema.parse(saved.at(-1));
    expect(parsed.tree?.input).toBeUndefined();
  });
});

describe("Cloud-native readiness — Cooperative turnBudgetMs yield", () => {
  test("yields between steps when turnBudgetMs is exceeded and resumes without re-running completed steps", async () => {
    let clockMs = 0;
    const calls: string[] = [];

    const makeFlow = () =>
      Step.create<null, JsonValue>({
        execute: async (_input, ctx) => {
          await ctx.next();
          return {
            one: ctx.resultOf<number>("one") ?? 0,
            two: ctx.resultOf<number>("two") ?? 0,
          };
        },
        input: null,
        name: "budgeted",
      })
        .step<null, number>({
          execute: async () => {
            calls.push("one");
            clockMs += 150;
            return 10;
          },
          input: null,
          name: "one",
        })
        .step<null, number>({
          execute: async () => {
            calls.push("two");
            clockMs += 50;
            return 32;
          },
          input: null,
          name: "two",
        });

    const result = await withDurableQueue((queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "budgeted",
          workflowHandler(() => makeFlow(), {
            now: () => clockMs,
            turnBudgetMs: 100,
          })
        );
        const job = yield* queue.submit({ handler: { name: "budgeted" } });
        return {
          job: yield* settledJob(queue, job.id),
          runs: yield* queue.listRuns({ jobId: job.id }),
        };
      })
    );

    expect(result.job?.state).toMatchObject({
      kind: "complete",
      output: { one: 10, two: 32 },
    });
    expect(calls).toEqual(["one", "two"]);
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0]?.attempt).toBe(1);
  });

  test("pairs cleanly with stateless claimRun + saveRunCheckpoint + yieldRun across two turns", async () => {
    let clockMs = 0;
    const calls: string[] = [];
    const handler = workflowHandler(
      () =>
        Step.create<null, JsonValue>({
          execute: async (_input, ctx) => {
            await ctx.next();
            return {
              a: ctx.resultOf<number>("a") ?? 0,
              b: ctx.resultOf<number>("b") ?? 0,
            };
          },
          input: null,
          name: "stateless-yield",
        })
          .step<null, number>({
            execute: async () => {
              calls.push("a");
              clockMs += 200;
              return 1;
            },
            input: null,
            name: "a",
          })
          .step<null, number>({
            execute: async () => {
              calls.push("b");
              clockMs += 200;
              return 2;
            },
            input: null,
            name: "b",
          }),
      { now: () => clockMs, turnBudgetMs: 0 }
    );

    const out = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeMemoryQueueStore;
        const job = yield* enqueueJob(store, {
          handler: { name: "stateless-yield" },
        });

        const turn1 = yield* claimRun(store, {
          handlerNames: ["stateless-yield"],
        });
        if (turn1 === undefined) {
          throw new Error("expected turn 1 claim");
        }
        const outcome1 = yield* handler({
          checkpoint: turn1.run.checkpoint,
          job: turn1.job,
          resolutions: new Map(),
          run: turn1.run,
          saveCheckpoint: (cp) =>
            saveRunCheckpoint(store, turn1.run.id, turn1.lease, cp).pipe(
              Effect.asVoid
            ),
          signal: new AbortController().signal,
        });
        expect(outcome1.kind).toBe("yield");
        yield* yieldRun(store, turn1.run.id, turn1.lease);

        const turn2 = yield* claimRun(store, {
          handlerNames: ["stateless-yield"],
        });
        if (turn2 === undefined) {
          throw new Error("expected turn 2 claim");
        }
        const outcome2 = yield* handler({
          checkpoint: turn2.run.checkpoint,
          job: turn2.job,
          resolutions: new Map(),
          run: turn2.run,
          saveCheckpoint: (cp) =>
            saveRunCheckpoint(store, turn2.run.id, turn2.lease, cp).pipe(
              Effect.asVoid
            ),
          signal: new AbortController().signal,
        });
        yield* settleRun(
          store,
          turn2.run.id,
          turn2.lease,
          Exit.succeed(outcome2)
        );
        return { job: yield* store.getJob(job.id), outcome1, outcome2 };
      })
    );

    expect(out.outcome1).toEqual({ kind: "yield" });
    expect(out.outcome2).toEqual({ kind: "complete", output: { a: 1, b: 2 } });
    expect(calls).toEqual(["a", "b"]);
    expect(out.job?.state).toMatchObject({
      kind: "complete",
      output: { a: 1, b: 2 },
    });
  });
});

describe("Cloud-native readiness — Retry, Schema, Determinism & Parallel concurrency", () => {
  test("BackoffStrategy.max caps exponential, linear, and jittered delays", async () => {
    const exp = await scheduleDelaysMs(
      toSchedule({
        backoff: { factor: 2, initial: 100, kind: "exponential", max: 250 },
        maxAttempts: 6,
      }),
      5
    );
    expect(exp).toEqual([100, 200, 250, 250, 250]);

    const lin = await scheduleDelaysMs(
      toSchedule({
        backoff: { initial: 100, kind: "linear", max: 180, step: 50 },
        maxAttempts: 5,
      }),
      4
    );
    expect(lin).toEqual([150, 180, 180, 180]);

    const jit = await scheduleDelaysMs(
      toSchedule({
        backoff: { initial: 100, kind: "jittered", max: 150 },
        maxAttempts: 8,
      }),
      7
    );
    expect(jit).toHaveLength(7);
    for (const delay of jit) {
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(150);
    }
  });

  test("RetryPolicy.maxElapsed halts retries before exceeding the elapsed budget", async () => {
    const runAttempts = async (policy: Parameters<typeof toSchedule>[0]) => {
      let attempts = 0;
      const schedule = toSchedule(policy);
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.fork(
            Effect.suspend(() => {
              attempts += 1;
              return Effect.fail(new Error(`attempt-${attempts}`));
            }).pipe(Effect.retry(schedule), Effect.either)
          );
          for (let i = 0; i < 20; i += 1) {
            yield* TestClock.adjust(Duration.millis(50));
          }
          return yield* fiber.await;
        }).pipe(Effect.provide(TestContext.TestContext))
      );
      expect(Exit.isSuccess(result)).toBe(true);
      return attempts;
    };

    // t=0 fail (sleep 40) -> t=40 fail (sleep 40) -> t=80 fail (80+40=120 > 100 -> stop) => 3 attempts
    expect(
      await runAttempts({
        backoff: { delay: 40, kind: "fixed" },
        maxAttempts: 10,
        maxElapsed: 100,
      })
    ).toBe(3);

    // First delay 150 > maxElapsed 100 => 1 attempt (no retry)
    expect(
      await runAttempts({
        backoff: { delay: 150, kind: "fixed" },
        maxAttempts: 5,
        maxElapsed: 100,
      })
    ).toBe(1);

    // maxElapsed 0 => 1 attempt (no retry)
    expect(
      await runAttempts({
        maxAttempts: 5,
        maxElapsed: 0,
      })
    ).toBe(1);
  });

  test("StepSnapshotSchema preserves all SuspensionState fields", () => {
    const parsed = StepSnapshotSchema.parse({
      attempt: 1,
      name: "approve",
      namespace: "root",
      status: "suspended",
      suspendedAt: "2026-01-01T00:00:00.000Z",
      suspension: {
        correlationId: "corr-1",
        kind: "approval",
        meta: { reviewer: "alice" },
        name: "approve",
        occurrence: 2,
        reason: "sign-off",
        request: { amount: 50 },
        stepPath: ["root", "approve"],
        suspendedAt: "2026-01-01T00:00:00.000Z",
      },
    });

    expect(parsed.suspension).toEqual({
      correlationId: "corr-1",
      kind: "approval",
      meta: { reviewer: "alice" },
      name: "approve",
      occurrence: 2,
      reason: "sign-off",
      request: { amount: 50 },
      stepPath: ["root", "approve"],
      suspendedAt: "2026-01-01T00:00:00.000Z",
    });
  });

  test("Step.#assertSerializable behaves identically when NODE_ENV=production", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const step = Step.create<void, unknown>({
        execute: async () => {
          const cycle: Record<string, unknown> = {};
          cycle.self = cycle;
          return cycle;
        },
        input: undefined,
        name: "cyclic-prod",
      });
      await expect(step.run()).rejects.toBeInstanceOf(TypeError);
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  test("Composer.#parallel enforces the concurrency cap option", async () => {
    let active = 0;
    let peak = 0;

    const makeArm = (id: number) => ({
      input: id,
      step: Step.create<unknown, unknown>({
        execute: async (value) => {
          active += 1;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 15));
          active -= 1;
          return (value as number) * 10;
        },
        input: 0,
        name: `arm-${id}`,
      }),
    });

    const root = Step.create<void, Record<string, unknown>>({
      execute: async (_input, ctx) =>
        ctx.parallel(
          {
            a: makeArm(1),
            b: makeArm(2),
            c: makeArm(3),
            d: makeArm(4),
            e: makeArm(5),
          },
          { concurrency: 2, name: "bounded-par" }
        ),
      input: undefined,
      name: "par-root",
    });

    const out = await root.run();
    expect(out).toEqual({ a: 10, b: 20, c: 30, d: 40, e: 50 });
    expect(peak).toBeLessThanOrEqual(2);
    await root.dispose();
  });
});
