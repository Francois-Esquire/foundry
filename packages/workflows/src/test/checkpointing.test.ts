import type { JsonValue } from "@foundry/lib/json";
import { StoreError } from "@foundry/queue";
import { Effect, Exit } from "effect";
import { describe, expect, test } from "vitest";
import { WorkflowCheckpointSchema, workflowHandler } from "../queue-handler";
import { Step } from "../step";
import { Workflow } from "../workflow";
import { makeRunContext } from "./helpers/run-context";

describe("Safe checkpointing & transient persistence", () => {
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

  test("CheckpointFailure inside a retrying parent step does not retry the parent body or allow user try/catch to swallow it", async () => {
    let parentAttempts = 0;
    let childAttempts = 0;
    let swallowed = false;

    const handler = workflowHandler(
      () =>
        Step.create<null, string>({
          config: { retry: { maxAttempts: 3 } },
          execute: async (_input, ctx) => {
            parentAttempts += 1;
            const child = Step.create<null, string>({
              execute: async () => {
                childAttempts += 1;
                return "child-ok";
              },
              input: null,
              name: "child",
            });
            try {
              return await ctx.invoke(child, null);
            } catch {
              swallowed = true;
              return "fallback";
            }
          },
          input: null,
          name: "retrying-parent",
        }),
      { checkpointMode: "sync" }
    );

    const exit = await Effect.runPromiseExit(
      handler(
        makeRunContext({
          saveCheckpoint: () =>
            Effect.fail(new StoreError({ cause: new Error("storage down") })),
        })
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(parentAttempts).toBe(1);
    expect(childAttempts).toBe(1);
    expect(swallowed).toBe(true);
  });

  test("ctx.race propagates sync CheckpointFailure immediately and aborts sibling arms", async () => {
    let siblingAborted = false;

    const handler = workflowHandler(
      () =>
        Step.create<null, JsonValue>({
          execute: async (_input, ctx) =>
            (await ctx.race({
              fast: {
                input: null,
                step: Step.create<unknown, unknown>({
                  execute: async () => "fast-done",
                  input: null,
                  name: "fast",
                }),
              },
              slow: {
                input: null,
                step: Step.create<unknown, unknown>({
                  execute: (_armInput, armCtx) =>
                    new Promise<string>((resolve) => {
                      armCtx.signal.addEventListener(
                        "abort",
                        () => {
                          siblingAborted = true;
                          resolve("aborted");
                        },
                        { once: true }
                      );
                    }),
                  input: null,
                  name: "slow",
                }),
              },
            })) as JsonValue,
          input: null,
          name: "race-checkpoint-fail",
        }),
      { checkpointMode: "sync" }
    );

    const exit = await Effect.runPromiseExit(
      handler(
        makeRunContext({
          saveCheckpoint: () =>
            Effect.fail(new StoreError({ cause: new Error("storage down") })),
        })
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(siblingAborted).toBe(true);
  });

  test("streaming checkpoint mode aborts the workflow immediately when saveCheckpoint fails", async () => {
    let step2Aborted = false;
    let step3Executed = false;
    let step2Started!: () => void;
    const step2Entered = new Promise<void>((resolve) => {
      step2Started = resolve;
    });

    const handler = workflowHandler(
      () =>
        Step.create<null, string>({
          execute: async (_input, ctx) => {
            await ctx.next();
            return "done";
          },
          input: null,
          name: "streaming-fail-fast",
        })
          .step<null, string>({
            execute: async () => "step-1",
            input: null,
            name: "one",
          })
          .step<null, string>({
            execute: (_input, ctx) =>
              new Promise<string>((resolve) => {
                step2Started();
                ctx.signal.addEventListener(
                  "abort",
                  () => {
                    step2Aborted = true;
                    resolve("aborted");
                  },
                  { once: true }
                );
              }),
            input: null,
            name: "two",
          })
          .step<null, string>({
            execute: async () => {
              step3Executed = true;
              return "step-3";
            },
            input: null,
            name: "three",
          }),
      { checkpointMode: "streaming" }
    );

    const exit = await Effect.runPromiseExit(
      handler(
        makeRunContext({
          saveCheckpoint: () =>
            Effect.promise(() => step2Entered).pipe(
              Effect.zipRight(
                Effect.fail(
                  new StoreError({ cause: new Error("write failed") })
                )
              )
            ),
        })
      )
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(step2Aborted).toBe(true);
    expect(step3Executed).toBe(false);
  });

  test("sync mode skips redundant final saveCheckpoint when yielding with an unchanged snapshot", async () => {
    let clockMs = 0;
    let saveCalls = 0;

    const handler = workflowHandler(
      () =>
        Step.create<null, string>({
          execute: async (_input, ctx) => {
            await ctx.next();
            return "done";
          },
          input: null,
          name: "no-dup-save",
        })
          .step<null, string>({
            execute: async () => {
              clockMs += 100;
              return "one";
            },
            input: null,
            name: "one",
          })
          .step<null, string>({
            execute: async () => "two",
            input: null,
            name: "two",
          }),
      { checkpointMode: "sync", now: () => clockMs, turnBudgetMs: 0 }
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

    expect(outcome).toEqual({ kind: "yield" });
    expect(saveCalls).toBe(1);
  });
});
