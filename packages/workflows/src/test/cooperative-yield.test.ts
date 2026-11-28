import type { JsonValue } from "@foundry/lib/json";
import {
  claimRun,
  enqueueJob,
  saveRunCheckpoint,
  settleRun,
  yieldRun,
} from "@foundry/queue";
import { makeMemoryQueueStore } from "@foundry/queue/store/memory";
import { Effect, Exit } from "effect";
import { describe, expect, test } from "vitest";
import { workflowHandler } from "../queue-handler";
import { Step } from "../step";
import { Workflow } from "../workflow";
import { settledJob, withDurableQueue } from "./helpers/durable-queue";
import { makeRunContext } from "./helpers/run-context";

describe("Cooperative turnBudgetMs yield", () => {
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

  test("parallel cooperative yield drains already-admitted arms before yielding and never re-runs completed arms", async () => {
    let clockMs = 0;
    const turnState: { yielded: boolean } = { yielded: false };
    let sideEffectsAfterYield = 0;
    const armRuns: string[] = [];

    const makeArm = (label: string, delayMs: number) => ({
      input: label,
      step: Step.create<unknown, unknown>({
        execute: async () => {
          armRuns.push(label);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          if (turnState.yielded) {
            sideEffectsAfterYield += 1;
          }
          clockMs += 10;
          return `out:${label}`;
        },
        input: "",
        name: label,
      }),
    });

    const handler = workflowHandler(
      () =>
        Step.create<null, JsonValue>({
          execute: async (_input, ctx) =>
            (await ctx.parallel(
              {
                a: makeArm("a", 5),
                b: makeArm("b", 25),
                c: makeArm("c", 5),
              },
              { concurrency: 2, name: "quiescent-par" }
            )) as JsonValue,
          input: null,
          name: "par-yield",
        }),
      { now: () => clockMs, turnBudgetMs: 0 }
    );

    let checkpoint: JsonValue | undefined;
    const outcome1 = await Effect.runPromise(
      handler(
        makeRunContext({
          saveCheckpoint: (cp) =>
            Effect.sync(() => {
              checkpoint = cp;
            }),
        })
      )
    );
    turnState.yielded = true;
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(outcome1).toEqual({ kind: "yield" });
    expect(sideEffectsAfterYield).toBe(0);
    expect(armRuns).toEqual(["a", "b"]);

    turnState.yielded = false;
    const outcome2 = await Effect.runPromise(
      handler(
        makeRunContext({
          checkpoint,
          saveCheckpoint: (cp) =>
            Effect.sync(() => {
              checkpoint = cp;
            }),
        })
      )
    );

    expect(outcome2).toEqual({
      kind: "complete",
      output: { a: "out:a", b: "out:b", c: "out:c" },
    });
    expect(armRuns).toEqual(["a", "b", "c"]);
  });

  test("rejects turnBudgetMs when persistence.results is transient", async () => {
    let executed = false;
    const handler = workflowHandler(
      () =>
        Workflow.attach(
          Step.create<null, string>({
            execute: async () => {
              executed = true;
              return "never";
            },
            input: null,
            name: "transient-budget",
          }),
          null,
          { results: "transient" }
        ),
      { turnBudgetMs: 50 }
    );

    const outcome = await Effect.runPromise(handler(makeRunContext()));

    expect(executed).toBe(false);
    expect(outcome).toMatchObject({
      error: {
        message: expect.stringContaining("transient"),
        name: "invalid-config",
      },
      kind: "bailed",
    });
  });
});
