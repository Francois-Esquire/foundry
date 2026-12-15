import { digestJson } from "@foundry/lib/digest";
import type { JsonValue } from "@foundry/lib/json";
import type { QueueService } from "@foundry/queue";
import { suspendForApproval } from "@foundry/workflows/approval";
import {
  WorkflowCheckpointSchema,
  workflowHandler,
} from "@foundry/workflows/queue-handler";
import { Step, StepBailError } from "@foundry/workflows/step";
import { bail } from "@foundry/workflows/types";
import { Workflow } from "@foundry/workflows/workflow";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { hosted, jobIn, queueStores, until } from "../helpers/queue";
import { makeRunContext } from "../helpers/run-context";

const memory = async () => {
  const [entry] = queueStores;
  if (entry === undefined) {
    throw new Error("no memory store");
  }
  return await entry[1]();
};

const finishesAfter = (
  queue: QueueService,
  name: string,
  values: readonly JsonValue[]
) =>
  Effect.gen(function* () {
    const job = yield* queue.submit({ handler: { name } });
    const resolved = new Set<string>();
    for (const value of values) {
      const [next] = yield* until(
        Effect.map(queue.listSuspensions({ state: "pending" }), (found) =>
          found.filter((each) => !resolved.has(each.id))
        ),
        (found) => found.length > 0,
        `suspension for ${String(value)}`
      );
      if (next !== undefined) {
        resolved.add(next.id);
        yield* queue.resolveSuspension(next.id, value);
      }
    }
    return {
      done: yield* jobIn(queue, job.id, "complete"),
      runs: yield* queue.listRuns({ jobId: job.id }),
    };
  });

describe("step replay and checkpoint integrity", () => {
  it("replays distinct results for repeated invocations of the same step across suspend and resume", async () => {
    let doubleCalls = 0;
    const double = Step.create<number, number>({
      execute: (n) => {
        doubleCalls += 1;
        return Promise.resolve(n * 2);
      },
      input: 0,
      name: "double",
    });
    const label = (prefix: string) =>
      Step.create<unknown, unknown>({
        execute: (value) => Promise.resolve(`${prefix}:${String(value)}`),
        input: undefined,
        name: prefix,
      });

    const result = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "repeat-replay",
          workflowHandler(() =>
            Step.create<null, JsonValue>({
              execute: async (_input, ctx) => {
                const first = await ctx.invoke(double, 2);
                const second = await ctx.invoke(double, 3);
                const p1 = await ctx.parallel({
                  x: { input: 1, step: label("first") },
                });
                const p2 = await ctx.parallel({
                  y: { input: 2, step: label("second") },
                });
                const answer = await ctx.suspend<string>({
                  name: "wait",
                  reason: "pause after repeats",
                });
                return {
                  answer,
                  doubles: [first, second],
                  p1,
                  p2,
                } as JsonValue;
              },
              input: null,
              name: "repeat-replay",
            })
          )
        );
        return yield* finishesAfter(queue, "repeat-replay", ["go"]);
      })
    );

    expect(result.done.state, "distinct replayed outputs").toMatchObject({
      kind: "complete",
      output: {
        answer: "go",
        doubles: [4, 6],
        p1: { x: "first:1" },
        p2: { y: "second:2" },
      },
    });
    expect(doubleCalls, "each repeated invoke ran once").toBe(2);
  });

  it("re-runs stepMode children under transient persistence instead of replaying undefined", async () => {
    let fetchCalls = 0;
    const result = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "transient-children",
          workflowHandler(() =>
            Workflow.attach(
              Step.create<null, JsonValue>({
                execute: async (_input, ctx) => {
                  await ctx.next();
                  return {
                    answer: ctx.resultOf<string>("wait") ?? null,
                    fetched: ctx.resultOf<number>("fetch") ?? null,
                  };
                },
                input: null,
                name: "transient-children",
              })
                .step<null, number>({
                  execute: () => {
                    fetchCalls += 1;
                    return Promise.resolve(42);
                  },
                  input: null,
                  name: "fetch",
                })
                .step<null, string>({
                  execute: async (_input, ctx) => {
                    const value = ctx.resultOf<number>("fetch");
                    const answer = await ctx.suspend<string>({
                      name: "pause",
                      reason: "confirm",
                    });
                    return `${String(value)}:${answer}`;
                  },
                  input: null,
                  name: "wait",
                }),
              null,
              { results: "transient" }
            )
          )
        );
        return yield* finishesAfter(queue, "transient-children", ["ok"]);
      })
    );
    expect(result.done.state, "transient workflow completes").toMatchObject({
      kind: "complete",
      output: null,
    });
    expect(fetchCalls, "transient stepMode child re-ran on resume").toBe(2);
    const checkpoint = WorkflowCheckpointSchema.parse(
      result.runs.at(-1)?.checkpoint
    );
    expect(
      checkpoint.steps["transient-children.fetch"],
      "transient child output omitted from checkpoint"
    ).not.toHaveProperty("output");
  });

  it("bails non-retryably on a corrupt persisted checkpoint without running side effects", async () => {
    let sideEffects = 0;
    const handler = workflowHandler(() =>
      Step.create<null, string>({
        execute: () => {
          sideEffects += 1;
          return Promise.resolve("ran");
        },
        input: null,
        name: "side-effect",
      })
    );
    const outcome = await Effect.runPromise(
      handler(makeRunContext({ checkpoint: { not: "a checkpoint" } }))
    );
    expect(outcome, "corrupt checkpoint returns non-retryable bail").toEqual({
      error: {
        message: expect.stringContaining("Invalid workflow checkpoint"),
        name: "corrupt-checkpoint",
      },
      kind: "bailed",
    });
    expect(sideEffects, "side effects never ran").toBe(0);
  });

  it("never lets a parent complete when a child fails, bails, or stays suspended across retries, while respecting caught child failures", async () => {
    let failedChildCalls = 0;
    const retryingFailedChild = Workflow.attach(
      Step.create<null, string>({
        config: { retry: { maxAttempts: 2 } },
        execute: async (_input, ctx) => {
          await ctx.next();
          return "should-not-complete";
        },
        input: null,
        name: "parent-fail",
      }).step<null, string>({
        execute: () => {
          failedChildCalls += 1;
          return Promise.reject(new Error("child always fails"));
        },
        input: null,
        name: "bad",
      }),
      null
    );
    await expect(
      retryingFailedChild.run(),
      "retrying parent fails when child fails"
    ).rejects.toThrow("child always fails");
    expect(failedChildCalls, "failed child re-attempted on retry").toBe(2);
    expect(retryingFailedChild.status, "parent status is failed").toBe(
      "failed"
    );

    let caughtChildCalls = 0;
    let parentAttempts = 0;
    const retryingCaughtChild = Workflow.attach(
      Step.create<null, string>({
        config: { retry: { maxAttempts: 2 } },
        execute: async (_input, ctx) => {
          parentAttempts += 1;
          try {
            await ctx.children[0]?.run();
          } catch {
            parentAttempts += 0;
          }
          if (parentAttempts === 1) {
            throw new Error("transient parent error");
          }
          return "recovered";
        },
        input: null,
        name: "parent-caught",
      }).step<null, string>({
        execute: () => {
          caughtChildCalls += 1;
          return Promise.reject(new Error("expected child error"));
        },
        input: null,
        name: "handled",
      }),
      null
    );
    expect(
      await retryingCaughtChild.run(),
      "caught direct child failure on retry is not double-run by post-body drain"
    ).toBe("recovered");
    expect(caughtChildCalls, "child ran once per parent attempt").toBe(2);

    let bailedChildCalls = 0;
    const retryingBailedChild = Workflow.attach(
      Step.create<null, string>({
        config: { retry: { maxAttempts: 2 } },
        execute: async (_input, ctx) => {
          await ctx.next();
          return "should-not-complete";
        },
        input: null,
        name: "parent-bail",
      }).step<null, string>({
        execute: () => {
          bailedChildCalls += 1;
          return Promise.resolve(bail("hard-stop"));
        },
        input: null,
        name: "bailer",
      }),
      null
    );
    await expect(
      retryingBailedChild.run(),
      "retrying parent bails when child bails"
    ).rejects.toThrow("hard-stop");
    expect(bailedChildCalls, "bailed child not retried").toBe(1);
    expect(retryingBailedChild.status, "bailed parent status is failed").toBe(
      "failed"
    );

    const suspendedChild = Workflow.attach(
      Step.create<null, string>({
        execute: async (_input, ctx) => {
          await ctx.next();
          return "should-not-complete";
        },
        input: null,
        name: "parent-suspend",
      }).step<null, string>({
        execute: (_input, ctx) =>
          ctx.suspend<string>({ name: "hold", reason: "still waiting" }),
        input: null,
        name: "waiter",
      }),
      null
    );
    await expect(
      suspendedChild.run(),
      "first run suspends"
    ).rejects.toMatchObject({ name: "SuspendSignal" });
    await expect(
      suspendedChild.run(),
      "re-run without resolving still suspends"
    ).rejects.toMatchObject({ name: "SuspendSignal" });
    expect(suspendedChild.status, "parent remains suspended").toBe("suspended");

    const postBodyFail = Step.create<null, string>({
      execute: () => Promise.resolve("body-ok"),
      input: null,
      name: "post-body-fail",
    }).step<null, string>({
      execute: () => Promise.reject(new Error("tail failed")),
      input: null,
      name: "tail",
    });
    await expect(
      postBodyFail.run(),
      "post-body child failure fails parent"
    ).rejects.toThrow("tail failed");
    expect(postBodyFail.status, "post-body parent status is failed").toBe(
      "failed"
    );

    const postBodyBail = Step.create<null, string>({
      execute: () => Promise.resolve("body-ok"),
      input: null,
      name: "post-body-bail",
    }).step<null, string>({
      execute: () => Promise.resolve(bail("tail-bailed")),
      input: null,
      name: "tail",
    });
    await expect(
      postBodyBail.run(),
      "post-body child bail fails parent with StepBailError"
    ).rejects.toBeInstanceOf(StepBailError);
  });

  it("keeps seeded invoke results across in-step retries after a suspension", async () => {
    let chargeCalls = 0;
    let resumeAttempts = 0;
    const charge = Step.create<number, number>({
      execute: (amount) => {
        chargeCalls += 1;
        return Promise.resolve(amount * 10);
      },
      input: 0,
      name: "charge",
    });
    const result = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "seeded-retry",
          workflowHandler(() =>
            Step.create<null, JsonValue>({
              config: { retry: { maxAttempts: 2 } },
              execute: async (_input, ctx) => {
                const charged = await ctx.invoke(charge, 5);
                const approved = await ctx.suspend<boolean>({
                  name: "go",
                  reason: "approve",
                });
                resumeAttempts += 1;
                if (resumeAttempts === 1) {
                  throw new Error("transient post-suspend error");
                }
                return { approved, charged };
              },
              input: null,
              name: "seeded-retry",
            })
          )
        );
        return yield* finishesAfter(queue, "seeded-retry", [true]);
      })
    );
    expect(result.done.state, "completed after retry").toMatchObject({
      kind: "complete",
      output: { approved: true, charged: 50 },
    });
    expect(chargeCalls, "invoked step never re-executed on retry").toBe(1);
  });

  it("isolates late attempt-1 child failures from attempt 2 and retries failed unawaited children", async () => {
    let rejectLateChild!: (error: Error) => void;
    let attempt2Started!: () => void;
    const enteredAttempt2 = new Promise<void>((resolve) => {
      attempt2Started = resolve;
    });
    let parentAttempts = 0;
    let childCalls = 0;
    const lateChildWorkflow = Step.create<null, string>({
      config: { retry: { maxAttempts: 2 }, timeout: "20ms" },
      execute: async (_input, ctx) => {
        parentAttempts += 1;
        if (parentAttempts === 1) {
          await ctx.children[0]?.run();
          return "attempt-1";
        }
        attempt2Started();
        await new Promise((resolve) => setTimeout(resolve, 15));
        await ctx.next();
        return "attempt-2";
      },
      input: null,
      name: "late-isolation",
    }).step<null, string>({
      execute: () => {
        childCalls += 1;
        if (childCalls === 1) {
          return new Promise<string>((_resolve, reject) => {
            rejectLateChild = reject;
          });
        }
        return Promise.resolve("fresh-child-ok");
      },
      input: null,
      name: "slow-child",
    });

    const runningLate = lateChildWorkflow.run();
    await enteredAttempt2;
    rejectLateChild(new Error("late attempt-1 failure"));
    expect(
      await runningLate,
      "attempt 2 still runs child despite late attempt-1 failure"
    ).toBe("attempt-2");
    expect(
      [parentAttempts, childCalls],
      "child re-ran cleanly in attempt 2"
    ).toEqual([2, 2]);
    expect(
      lateChildWorkflow.steps["late-isolation.slow-child"]?.status,
      "child completed in attempt 2"
    ).toBe("complete");

    let unawaitedChildCalls = 0;
    const retryUnawaited = Step.create<null, string>({
      config: { retry: { maxAttempts: 2 } },
      execute: () => Promise.resolve("parent-body-ok"),
      input: null,
      name: "retry-unawaited",
    }).step<null, string>({
      execute: () => {
        unawaitedChildCalls += 1;
        if (unawaitedChildCalls === 1) {
          return Promise.reject(new Error("flaky unawaited child"));
        }
        return Promise.resolve("tail-ok");
      },
      input: null,
      name: "tail",
    });
    expect(
      await retryUnawaited.run(),
      "parent retry policy applies to failing unawaited children"
    ).toBe("parent-body-ok");
    expect(unawaitedChildCalls, "unawaited child retried via parent").toBe(2);
    expect(
      retryUnawaited.steps["retry-unawaited.tail"]?.status,
      "unawaited child succeeded on retry"
    ).toBe("complete");
  });

  it("fails closed on replay when a completed step's input changed between turns and matches Web Crypto SHA-256", async () => {
    let currentEnv = "staging";
    const seenEnvs: string[] = [];
    const approveEnv = Step.create<string, boolean>({
      execute: (env, ctx) => {
        seenEnvs.push(env);
        return suspendForApproval(ctx, {
          name: "env-gate",
          parseResolution: (raw) => (raw as { approved: boolean }).approved,
          reason: `Approve ${env}?`,
          request: { env },
        });
      },
      input: "",
      name: "approve-env",
    });

    const result = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "input-change-replay",
          workflowHandler(() =>
            Step.create<null, JsonValue>({
              execute: async (_input, ctx) => {
                const env = currentEnv;
                const approved = await ctx.invoke(approveEnv, env);
                const proceed = await ctx.suspend<string>({
                  name: "after-gate",
                  reason: "continue?",
                });
                return { approved, env, proceed };
              },
              input: null,
              name: "input-change-replay",
            })
          )
        );
        const job = yield* queue.submit({
          handler: { name: "input-change-replay" },
        });
        const [firstGate] = yield* until(
          queue.listSuspensions({ state: "pending" }),
          (list) => list.length === 1,
          "staging approval"
        );
        if (firstGate === undefined) {
          throw new Error("expected staging approval");
        }
        yield* queue.resolveSuspension(firstGate.id, { approved: true });

        const [afterGate] = yield* until(
          Effect.map(queue.listSuspensions({ state: "pending" }), (list) =>
            list.filter((item) => item.id !== firstGate.id)
          ),
          (list) => list.length === 1,
          "after-gate suspension"
        );
        if (afterGate === undefined) {
          throw new Error("expected after-gate suspension");
        }
        currentEnv = "production";
        yield* queue.resolveSuspension(afterGate.id, "go");

        const [secondGate] = yield* until(
          Effect.map(queue.listSuspensions({ state: "pending" }), (list) =>
            list.filter(
              (item) => item.id !== firstGate.id && item.id !== afterGate.id
            )
          ),
          (list) => list.length === 1,
          "production input change must re-execute approval gate"
        );
        if (secondGate === undefined) {
          throw new Error("expected production approval");
        }
        yield* queue.resolveSuspension(secondGate.id, { approved: false });
        const done = yield* jobIn(queue, job.id, "complete");
        const runs = yield* queue.listRuns({ jobId: job.id });
        return { done, runs };
      })
    );

    expect(seenEnvs, "approval gate re-ran for production").toEqual([
      "staging",
      "staging",
      "production",
      "production",
    ]);
    expect(
      result.done.state,
      "production approval decision applied"
    ).toMatchObject({
      kind: "complete",
      output: { approved: false, env: "production", proceed: "go" },
    });

    const checkpoint = WorkflowCheckpointSchema.parse(
      result.runs.at(-1)?.checkpoint
    );
    expect(
      checkpoint.steps["input-change-replay.approve-env"]?.inputDigest,
      "inputDigest matches Web Crypto SHA-256 of canonical JSON"
    ).toBe(await digestJson("production"));

    let stepModeEnv = "staging";
    const stepModeCalls: string[] = [];
    const stepModeResult = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "stepmode-input-change",
          workflowHandler(() => {
            const env = stepModeEnv;
            return Step.create<null, JsonValue>({
              execute: async (_input, ctx) => {
                await ctx.next();
                return {
                  approved: ctx.resultOf<boolean>("gate") ?? null,
                  env,
                };
              },
              input: null,
              name: "stepmode-input-change",
            })
              .step<string, boolean>({
                execute: (targetEnv) => {
                  stepModeCalls.push(targetEnv);
                  return Promise.resolve(targetEnv === "staging");
                },
                input: env,
                name: "gate",
              })
              .step<null, string>({
                execute: (_input, ctx) =>
                  ctx.suspend<string>({ name: "pause", reason: "hold" }),
                input: null,
                name: "pause",
              });
          })
        );
        const job = yield* queue.submit({
          handler: { name: "stepmode-input-change" },
        });
        const [pause] = yield* until(
          queue.listSuspensions({ state: "pending" }),
          (list) => list.length === 1,
          "stepmode pause"
        );
        if (pause === undefined) {
          throw new Error("expected stepmode pause");
        }
        stepModeEnv = "production";
        yield* queue.resolveSuspension(pause.id, "go");
        return yield* jobIn(queue, job.id, "complete");
      })
    );
    expect(stepModeCalls, "stepMode child re-ran when input changed").toEqual([
      "staging",
      "production",
    ]);
    expect(stepModeResult.state, "fresh production output used").toMatchObject({
      kind: "complete",
      output: { approved: false, env: "production" },
    });
  });

  it("does not re-run awaited child with override input and does not replay non-JSON output for prior JSON input", async () => {
    const workerInputs: string[] = [];
    const parent = Step.create<null, string>({
      execute: async (_input, ctx) => {
        const [worker] = ctx.children;
        if (worker === undefined) {
          throw new Error("expected child step");
        }
        return (await worker.run("override")) as string;
      },
      input: null,
      name: "override-parent",
    }).step<string, string>({
      execute: (value) => {
        workerInputs.push(value);
        return Promise.resolve(`ran:${value}`);
      },
      input: "default",
      name: "worker",
    });

    const overrideWf = Workflow.attach(parent, null);
    const overrideOutput = await overrideWf.run();
    expect(overrideOutput, "parent returns override result").toBe(
      "ran:override"
    );
    expect(workerInputs, "child runs once with override input only").toEqual([
      "override",
    ]);
    expect(
      overrideWf.state.steps["override-parent.worker"]?.output,
      "snapshot preserves override output"
    ).toBe("ran:override");
    await overrideWf.dispose();

    const dateCalls: string[] = [];
    const target = Step.create<string | Date, string>({
      execute: (input) => {
        const label =
          input instanceof Date
            ? `date:${input.toISOString()}`
            : `json:${input}`;
        dateCalls.push(label);
        return Promise.resolve(label);
      },
      input: "alpha",
      name: "date-transition",
    });

    const first = await target.run("alpha");
    const second = await target.run(new Date(1_700_000_000_000));
    const third = await target.run("alpha");

    expect(first, "first run uses JSON input").toBe("json:alpha");
    expect(second, "second run executes with Date input").toBe(
      "date:2023-11-14T22:13:20.000Z"
    );
    expect(
      third,
      "third run with prior JSON input does not replay Date output"
    ).toBe("json:alpha");
    expect(dateCalls, "all three distinct transitions executed").toEqual([
      "json:alpha",
      "date:2023-11-14T22:13:20.000Z",
      "json:alpha",
    ]);
  });
});
