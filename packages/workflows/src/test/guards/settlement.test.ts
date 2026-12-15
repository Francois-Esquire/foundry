import type { JsonValue } from "@foundry/lib/json";
import { StoreError } from "@foundry/queue";
import { workflowHandler } from "@foundry/workflows/queue-handler";
import { Step, StepBailError } from "@foundry/workflows/step";
import { withStepHooks } from "@foundry/workflows/step-hooks";
import { bail } from "@foundry/workflows/types";
import { Workflow } from "@foundry/workflows/workflow";
import { Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";
import { makeRunContext } from "../helpers/run-context";

describe("settlement, scoped aborts, hooks, bail, and prototype safety", () => {
  it("enforces single-winner settlement between cancel, late completion, and concurrent resume", async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lateComplete = Workflow.create<null, string>({
      execute: async () => {
        entered();
        await gate;
        return "late-value";
      },
      input: null,
      name: "late-complete",
    });

    const running = lateComplete.run().catch((error: unknown) => error);
    await started;
    await lateComplete.cancel("user-stop");
    release();
    await running;

    expect(lateComplete.status, "cancelled wins over late completion").toBe(
      "cancelled"
    );
    expect(lateComplete.state.status, "state stays cancelled").toBe(
      "cancelled"
    );
    expect(
      lateComplete.state.output,
      "late output not recorded"
    ).toBeUndefined();
    expect(await lateComplete.result(), "result stays cancelled").toEqual({
      reason: "user-stop",
      status: "cancelled",
    });
    expect(
      lateComplete.state.telemetry.metrics.values["workflow.completions"],
      "completion metric not incremented"
    ).toBeUndefined();

    const completed = Workflow.create<null, string>({
      execute: () => Promise.resolve("done"),
      input: null,
      name: "already-complete",
    });
    expect(await completed.run(), "completes normally").toBe("done");
    await completed.cancel("too-late");
    expect(completed.status, "complete wins over late cancel").toBe("complete");
    expect(completed.state.status, "state stays complete").toBe("complete");
    expect(await completed.result(), "result stays complete").toEqual({
      status: "complete",
      value: "done",
    });
    expect(
      completed.state.telemetry.metrics.values["workflow.cancellations"],
      "cancellation metric not incremented"
    ).toBeUndefined();

    const racedResume = Workflow.create<null, boolean>({
      execute: (_input, ctx) =>
        ctx.suspend<boolean>({
          kind: "approval",
          name: "gate",
          reason: "check race",
          request: { id: 1 },
        }),
      input: null,
      name: "resume-vs-cancel",
    });
    await racedResume.run().catch(() => undefined);
    const resuming = racedResume.resumeOccurrence(
      ["resume-vs-cancel"],
      "gate",
      0,
      true,
      { kind: "approval", request: { id: 1 } }
    );
    const cancelling = racedResume.cancel("race-stop");
    await Promise.all([resuming, cancelling]);
    expect(
      racedResume.status,
      "concurrent resume does not overwrite cancelled status"
    ).toBe("cancelled");
    expect(
      racedResume.state.status,
      "concurrent resume does not overwrite cancelled state"
    ).toBe("cancelled");
  });

  it("isolates child aborts, aborts losing race arms, avoids post-body abort completion, and rejects Bail in race/parallel/sequence", async () => {
    const parent = Step.create<null, string>({
      execute: async (_input, ctx) => {
        const [first, second] = ctx.children;
        first?.abort("stop-first");
        const secondOut = await second?.run();
        return `parent:${String(secondOut)}`;
      },
      input: null,
      name: "scoped-parent",
    })
      .step<null, string>({
        execute: () => Promise.resolve("first"),
        input: null,
        name: "first",
      })
      .step<null, string>({
        execute: () => Promise.resolve("second"),
        input: null,
        name: "second",
      });

    expect(await parent.run(), "parent survives child abort").toBe(
      "parent:second"
    );
    expect(parent.aborted, "parent not aborted by child.abort()").toBe(false);
    expect(parent.children[0]?.aborted, "first child aborted").toBe(true);
    expect(parent.children[1]?.aborted, "sibling child not aborted").toBe(
      false
    );

    let childEntered!: () => void;
    const childStarted = new Promise<void>((resolve) => {
      childEntered = resolve;
    });
    const postBodyAbort = Step.create<null, string>({
      execute: () => Promise.resolve("body-done"),
      input: null,
      name: "post-body-abort",
    }).step<null, string>({
      execute: (_input, ctx) =>
        new Promise<string>((resolve) => {
          childEntered();
          ctx.signal.addEventListener(
            "abort",
            () => resolve("child-unblocked"),
            {
              once: true,
            }
          );
        }),
      input: null,
      name: "tail",
    });
    const runningPostBody = postBodyAbort.run();
    await childStarted;
    postBodyAbort.abort("mid-tail-stop");
    await runningPostBody;
    expect(
      postBodyAbort.status,
      "abort during post-body drain does not flip parent to complete"
    ).toBe("aborted");

    let loserAborted = false;
    const racer = Step.create<null, JsonValue>({
      execute: async (_input, ctx) => {
        const winner = await ctx.race({
          fast: {
            input: null,
            step: Step.create<unknown, unknown>({
              execute: () => Promise.resolve("won"),
              input: null,
              name: "fast",
            }),
          },
          slow: {
            input: null,
            step: Step.create<unknown, unknown>({
              execute: (_i, armCtx) =>
                new Promise<string>((resolve) => {
                  armCtx.signal.addEventListener(
                    "abort",
                    () => {
                      loserAborted = true;
                      resolve("aborted");
                    },
                    { once: true }
                  );
                }),
              input: null,
              name: "slow",
            }),
          },
        });
        return {
          parentAborted: ctx.signal.aborted,
          winner,
        } as JsonValue;
      },
      input: null,
      name: "racer-abort",
    });

    expect(
      await racer.run(),
      "race settles with winner and live parent"
    ).toEqual({
      parentAborted: false,
      winner: { value: "won", winner: "fast" },
    });
    expect(loserAborted, "losing race arm signal aborted").toBe(true);
    expect(
      racer.steps["racer-abort.race.slow"]?.status,
      "losing race arm recorded as aborted"
    ).toBe("aborted");

    const parallelBail = Step.create<null, unknown>({
      execute: (_input, ctx) =>
        ctx.parallel({
          a: {
            input: null,
            step: Step.create<unknown, unknown>({
              execute: () => Promise.resolve(bail("par-bail")),
              input: null,
              name: "bail-arm",
            }),
          },
        }),
      input: null,
      name: "par-bail-parent",
    });
    await expect(
      parallelBail.run(),
      "parallel rejects with StepBailError instead of leaking Bail"
    ).rejects.toBeInstanceOf(StepBailError);

    let seqAttempts = 0;
    const sequenceBail = Step.create<null, unknown>({
      config: { retry: { maxAttempts: 2 } },
      execute: (_input, ctx) => {
        seqAttempts += 1;
        return ctx.sequence(
          [
            Step.create<unknown, unknown>({
              execute: () => Promise.resolve(bail("seq-bail")),
              input: null,
              name: "bail-step",
            }),
          ],
          null
        );
      },
      input: null,
      name: "seq-bail-parent",
    });
    await expect(
      sequenceBail.run(),
      "sequence rejects with StepBailError"
    ).rejects.toBeInstanceOf(StepBailError);
    expect(seqAttempts, "bailing sequence is not retried").toBe(1);

    let raceSiblingAbortedOnBail = false;
    const raceBail = Step.create<null, unknown>({
      execute: (_input, ctx) =>
        ctx.race({
          bailing: {
            input: null,
            step: Step.create<unknown, unknown>({
              execute: () => Promise.resolve(bail("race-bail")),
              input: null,
              name: "bailing",
            }),
          },
          slow: {
            input: null,
            step: Step.create<unknown, unknown>({
              execute: (_i, armCtx) =>
                new Promise<string>((resolve) => {
                  armCtx.signal.addEventListener(
                    "abort",
                    () => {
                      raceSiblingAbortedOnBail = true;
                      resolve("aborted");
                    },
                    { once: true }
                  );
                }),
              input: null,
              name: "slow",
            }),
          },
        }),
      input: null,
      name: "race-bail-parent",
    });
    await expect(
      raceBail.run(),
      "race rejects with StepBailError instead of leaking Bail"
    ).rejects.toBeInstanceOf(StepBailError);
    expect(
      raceSiblingAbortedOnBail,
      "race sibling aborted when another arm bails"
    ).toBe(true);
  });

  it("does not treat { _bail: false } as a bail and guards resultOf/statusOf against Object.prototype keys", async () => {
    const wf = Workflow.create<
      null,
      {
        _bail: false;
        protoResult: unknown;
        protoStatus: unknown;
        toStringResult: unknown;
        toStringStatus: unknown;
      }
    >({
      execute: (_input, ctx) =>
        Promise.resolve({
          _bail: false,
          protoResult: ctx.resultOf("__proto__"),
          protoStatus: ctx.statusOf("__proto__"),
          toStringResult: ctx.resultOf("toString"),
          toStringStatus: ctx.statusOf("toString"),
        }),
      input: null,
      name: "proto-and-bail",
    });
    const out = await wf.run();
    expect(
      out,
      "output preserves { _bail: false } and ignores prototype keys"
    ).toEqual({
      _bail: false,
      protoResult: undefined,
      protoStatus: undefined,
      toStringResult: undefined,
      toStringStatus: undefined,
    });
    expect(wf.status, "status is complete, not failed").toBe("complete");
    expect(await wf.result(), "result() matches run()").toEqual({
      status: "complete",
      value: out,
    });
  });

  it("does not run after.failure hooks on TurnYieldSignal or CheckpointFailure", async () => {
    let yieldFailureHooks = 0;
    let yieldForkedAfter = false;
    let clockMs = 0;
    const yieldHandler = workflowHandler(
      () =>
        withStepHooks<null, string>(
          {
            children: [
              {
                execute: async () => {
                  clockMs += 100;
                  return "one";
                },
                input: null,
                name: "one",
              },
              {
                execute: async () => "two",
                input: null,
                name: "two",
              },
            ],
            execute: async (_input, ctx) => {
              await ctx.next();
              return "done";
            },
            input: null,
            name: "hooked-yield",
          },
          {
            after: {
              failure: [
                {
                  execute: () => {
                    yieldFailureHooks += 1;
                    return Promise.resolve();
                  },
                  name: "on-fail",
                },
              ],
            },
          }
        ),
      {
        now: () => clockMs,
        onFinish: (_runId, wf) => {
          yieldForkedAfter = wf.root.children.some(
            (child) => child.name === "@after"
          );
        },
        turnBudgetMs: 0,
      }
    );
    const yieldOutcome = await Effect.runPromise(
      yieldHandler(makeRunContext())
    );
    expect(yieldOutcome, "turn yielded").toEqual({ kind: "yield" });
    expect(yieldFailureHooks, "after.failure skipped on TurnYieldSignal").toBe(
      0
    );
    expect(
      yieldForkedAfter,
      "after.failure branch not forked on TurnYieldSignal"
    ).toBe(false);

    let checkpointFailureHooks = 0;
    let cpForkedAfter = false;
    const cpHandler = workflowHandler(
      () =>
        withStepHooks<null, string>(
          {
            children: [
              {
                execute: async () => "one",
                input: null,
                name: "one",
              },
            ],
            execute: async (_input, ctx) => {
              await ctx.next();
              return "done";
            },
            input: null,
            name: "hooked-cp",
          },
          {
            after: {
              failure: [
                {
                  execute: () => {
                    checkpointFailureHooks += 1;
                    return Promise.resolve();
                  },
                  name: "on-fail",
                },
              ],
            },
          }
        ),
      {
        checkpointMode: "sync",
        onFinish: (_runId, wf) => {
          cpForkedAfter = wf.root.children.some(
            (child) => child.name === "@after"
          );
        },
      }
    );
    const cpExit = await Effect.runPromiseExit(
      cpHandler(
        makeRunContext({
          saveCheckpoint: () =>
            Effect.fail(new StoreError({ cause: new Error("disk full") })),
        })
      )
    );
    expect(Exit.isFailure(cpExit), "checkpoint failure surfaced").toBe(true);
    expect(
      checkpointFailureHooks,
      "after.failure skipped on CheckpointFailure"
    ).toBe(0);
    expect(
      cpForkedAfter,
      "after.failure branch not forked on CheckpointFailure"
    ).toBe(false);
  });

  it("aborts timed-out invoked children and prevents abort-listener leaks across repeated dynamic suspend/resume cycles", async () => {
    let childSignalAborted = false;
    const slowChild = Step.create<null, string>({
      config: { timeout: "10ms" },
      execute: (_input, ctx) =>
        new Promise<string>((resolve) => {
          ctx.signal.addEventListener(
            "abort",
            () => {
              childSignalAborted = true;
              resolve("aborted");
            },
            { once: true }
          );
        }),
      input: null,
      name: "slow-child",
    });

    const timeoutParent = Step.create<null, string>({
      execute: async (_input, ctx) => {
        try {
          await ctx.invoke(slowChild, null);
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
        return "unexpected";
      },
      input: null,
      name: "timeout-parent",
    });

    expect(
      await timeoutParent.run(),
      "invoked child timed out cleanly"
    ).toContain('Step "slow-child" timed out');
    expect(childSignalAborted, "timed-out child's signal aborted").toBe(true);
    expect(timeoutParent.aborted, "parent remained unaborted").toBe(false);

    let parentTimedOutChildAborted = false;
    const outerTimeout = Step.create<null, string>({
      config: { timeout: "15ms" },
      execute: (_input, ctx) =>
        ctx.invoke(
          Step.create<null, string>({
            execute: (_i, childCtx) =>
              new Promise<string>((resolve) => {
                childCtx.signal.addEventListener(
                  "abort",
                  () => {
                    parentTimedOutChildAborted = true;
                    resolve("aborted");
                  },
                  { once: true }
                );
              }),
            input: null,
            name: "inner-hang",
          }),
          null
        ),
      input: null,
      name: "outer-timeout",
    });
    await expect(outerTimeout.run(), "outer step times out").rejects.toThrow(
      'Step "outer-timeout" timed out'
    );
    expect(
      parentTimedOutChildAborted,
      "parent timeout propagates abort to in-flight invoked child"
    ).toBe(true);

    const dynamicCycle = Workflow.attach(
      withStepHooks<null, string>(
        {
          execute: async (_input, ctx) => {
            const dyn = ctx.fork<null, string>({
              execute: () => Promise.resolve("dyn-done"),
              input: null,
              name: "dyn",
            });
            await dyn.run();
            for (let i = 0; i < 20; i += 1) {
              await ctx.suspend<string>({
                name: `wait-${i}`,
                reason: `cycle ${i}`,
              });
            }
            return "all-done";
          },
          input: null,
          name: "listener-leak",
        },
        {
          after: {
            suspension: [
              {
                execute: () => Promise.resolve(),
                name: "audit-suspend",
              },
            ],
          },
        }
      ),
      null
    );

    const rootSignal = dynamicCycle.root.signal;
    let activeAbortListeners = 0;
    const origAdd = rootSignal.addEventListener.bind(rootSignal);
    const origRemove = rootSignal.removeEventListener.bind(rootSignal);
    rootSignal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
      if (args[0] === "abort") {
        activeAbortListeners += 1;
      }
      origAdd(...args);
    }) as typeof rootSignal.addEventListener;
    rootSignal.removeEventListener = ((
      ...args: Parameters<typeof origRemove>
    ) => {
      if (args[0] === "abort") {
        activeAbortListeners -= 1;
      }
      origRemove(...args);
    }) as typeof rootSignal.removeEventListener;

    for (let i = 0; i < 20; i += 1) {
      await dynamicCycle.run().catch(() => undefined);
      await dynamicCycle.resumeOccurrence(
        ["listener-leak", "@body"],
        `wait-${i}`,
        0,
        `ans-${i}`
      );
    }
    expect(await dynamicCycle.run(), "20 cycles complete").toBe("all-done");
    expect(
      activeAbortListeners,
      "no abort-listener accumulation across 20 suspend/resume cycles"
    ).toBeLessThanOrEqual(2);
    await dynamicCycle.dispose();
  });

  it("seedState with a terminal status resolves result() immediately", async () => {
    const completed = Workflow.attach(
      Step.create<null, string>({
        execute: () => Promise.resolve("fresh"),
        input: null,
        name: "seeded-complete",
      }),
      null
    );
    await completed.seedState({ output: "restored", status: "complete" });
    await expect(
      completed.result(),
      "seeded complete workflow resolves result() immediately"
    ).resolves.toEqual({ status: "complete", value: "restored" });
    await expect(completed.run()).rejects.toThrow("already complete");
    await completed.dispose();

    const failed = Workflow.attach(
      Step.create<null, string>({
        execute: () => Promise.resolve("fresh"),
        input: null,
        name: "seeded-failed",
      }),
      null
    );
    await failed.seedState({
      error: { message: "boom", name: "SeededError" },
      status: "failed",
    });
    const failedResult = await failed.result();
    expect(failedResult.status, "seeded failed status").toBe("failed");
    if (failedResult.status === "failed") {
      expect(failedResult.error.name).toBe("SeededError");
      expect(failedResult.error.message).toBe("boom");
    }
    await failed.dispose();

    const cancelled = Workflow.attach(
      Step.create<null, string>({
        execute: () => Promise.resolve("fresh"),
        input: null,
        name: "seeded-cancelled",
      }),
      null
    );
    await cancelled.seedState({ status: "cancelled" });
    await expect(
      cancelled.result(),
      "seeded cancelled workflow resolves result() immediately"
    ).resolves.toEqual({ status: "cancelled" });
    await cancelled.dispose();
  });
});
