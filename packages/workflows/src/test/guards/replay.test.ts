import type { JsonValue } from "@foundry/lib/json";
import type { QueueService } from "@foundry/queue";
import type { DefinitionGraphBuilder } from "@foundry/workflows/definitions";
import {
  restoreWorkflow,
  WorkflowCheckpointSchema,
  workflowHandler,
} from "@foundry/workflows/queue-handler";
import { Step } from "@foundry/workflows/step";
import { withStepHooks } from "@foundry/workflows/step-hooks";
import { Workflow } from "@foundry/workflows/workflow";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { hosted, jobIn, queueStores, until } from "../helpers/queue";
import { loose } from "../helpers/steps";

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
    const keys: string[] = [];
    yield* resolveEach(queue, values, keys);
    return {
      done: yield* jobIn(queue, job.id, "complete"),
      keys,
      runs: yield* queue.listRuns({ jobId: job.id }),
    };
  });

const resolveEach = (
  queue: QueueService,
  values: readonly JsonValue[],
  keys: string[]
) =>
  Effect.gen(function* () {
    const resolved = new Set<string>();
    for (const value of values) {
      const [next] = yield* until(
        Effect.map(queue.listSuspensions({ state: "pending" }), (found) =>
          found.filter((each) => !resolved.has(each.id))
        ),
        (found) => found.length > 0,
        `suspension for ${String(value)}`
      );
      if (next === undefined) {
        return;
      }
      resolved.add(next.id);
      keys.push(next.key);
      yield* queue.resolveSuspension(next.id, value);
    }
  });

class Double extends Step<number, number> {
  readonly definitionKey = "double";

  protected execute(input: number) {
    return Promise.resolve(input * 2);
  }
}

class ProtoWorkflow extends Workflow<null, JsonValue> {
  readonly definitionKey = "__proto__";

  protected define(graph: DefinitionGraphBuilder<null, JsonValue>): void {
    graph.step("__proto__", new Double(), () => 21).output(() => "kept");
  }
}

describe("replay after a suspension", () => {
  it("skips completed sequence, parallel, branch and invoke blocks", async () => {
    const calls: string[] = [];
    const counted =
      (name: string, value: (input: number) => JsonValue) =>
      (input: number) => {
        calls.push(name);
        return Promise.resolve(value(input));
      };
    const leaf = (name: string, value: (input: number) => JsonValue) =>
      loose(
        Step.create<number, JsonValue>({
          execute: counted(name, value),
          input: 0,
          name,
        })
      );
    const result = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "composed",
          workflowHandler(() =>
            Step.create<null, JsonValue>({
              execute: async (_input, ctx) => {
                const seq = await ctx.sequence<number>(
                  [
                    leaf("a", (n) => n + 1),
                    leaf("b", (n) => (n as number) * 2) as Step,
                  ],
                  9
                );
                const par = await ctx.parallel({
                  left: { input: 21, step: leaf("left", (n) => n) },
                  right: { input: 22, step: leaf("right", (n) => n) },
                });
                const invoked = await ctx.invoke(
                  leaf("child", () => "yes!"),
                  0
                );
                const branched = await ctx.branch(
                  () => {
                    calls.push("predicate");
                    return true;
                  },
                  leaf("yes", () => "taken"),
                  leaf("no", () => "not taken"),
                  0
                );
                const approval = await ctx.suspend<string>({
                  name: "approval",
                  reason: "go?",
                });
                return { approval, branched, invoked, par, seq } as JsonValue;
              },
              input: null,
              name: "composed",
            })
          )
        );
        return yield* finishesAfter(queue, "composed", ["go"]);
      })
    );
    expect(result.done.state, "output").toMatchObject({
      output: {
        approval: "go",
        branched: "taken",
        invoked: "yes!",
        par: { left: 21, right: 22 },
        seq: 20,
      },
    });
    expect(calls, "each block ran once").toEqual([
      "a",
      "b",
      "left",
      "right",
      "child",
      "predicate",
      "yes",
    ]);
  });

  it("skips the earlier steps of a sequence that suspended midway", async () => {
    const calls: string[] = [];
    const result = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "sequence",
          workflowHandler(() =>
            Step.create<null, JsonValue>({
              execute: (_input, ctx) =>
                ctx.sequence<JsonValue>(
                  [
                    Step.create<unknown, unknown>({
                      execute: () => {
                        calls.push("first");
                        return Promise.resolve("from-first");
                      },
                      input: null,
                      name: "first",
                    }),
                    Step.create<unknown, unknown>({
                      execute: async (input, inner) => {
                        calls.push("second");
                        const answer = await inner.suspend<string>({
                          name: "wait",
                          reason: "second waits",
                        });
                        return `${String(input)}:${answer}`;
                      },
                      input: null,
                      name: "second",
                    }),
                  ],
                  null
                ),
              input: null,
              name: "sequence",
            })
          )
        );
        return yield* finishesAfter(queue, "sequence", ["resumed"]);
      })
    );
    expect(result.done.state, "output").toMatchObject({
      output: "from-first:resumed",
    });
    expect(calls, "first ran once").toEqual(["first", "second", "second"]);
  });

  it("re-runs composed steps under transient results instead of replaying undefined", async () => {
    let calls = 0;
    const result = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "transient",
          workflowHandler(() =>
            Workflow.attach(
              Step.create<null, JsonValue>({
                execute: async (_input, ctx) => {
                  const value = await ctx.invoke(
                    Step.create<null, number>({
                      execute: () => {
                        calls += 1;
                        return Promise.resolve(7);
                      },
                      input: null,
                      name: "count",
                    }),
                    null
                  );
                  await ctx.suspend({ name: "wait", reason: "pause" });
                  return value;
                },
                input: null,
                name: "transient",
              }),
              null,
              { results: "transient" }
            )
          )
        );
        return yield* finishesAfter(queue, "transient", ["ok"]);
      })
    );
    expect(result.done.state, "output withheld").toMatchObject({
      kind: "complete",
      output: null,
    });
    expect(calls, "re-ran").toBe(2);
    const checkpoint = WorkflowCheckpointSchema.parse(
      result.runs.at(-1)?.checkpoint
    );
    expect(
      checkpoint.steps["transient.count"],
      "no stored output"
    ).not.toHaveProperty("output");
  });

  it("keeps log lines written before a suspension across the resume", async () => {
    const result = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "logged",
          workflowHandler(() =>
            Step.create<null, JsonValue>({
              execute: async (_input, ctx) => {
                ctx.log("info", "asking");
                const answer = await ctx.suspend<JsonValue>({
                  name: "approval",
                  reason: "sign-off",
                });
                ctx.log("info", "approved");
                return answer;
              },
              input: null,
              name: "logged",
            })
          )
        );
        return yield* finishesAfter(queue, "logged", ["yes"]);
      })
    );
    const { telemetry } = WorkflowCheckpointSchema.parse(
      result.runs.at(-1)?.checkpoint
    );
    expect(
      telemetry?.logs.map((entry) => entry.message),
      "logs"
    ).toEqual(["asking", "asking", "approved"]);
  });

  it("parses and restores logs from legacy checkpoints that still include metrics", async () => {
    const legacyCheckpoint = {
      steps: {},
      telemetry: {
        logs: [
          {
            at: "2026-01-01T00:00:00.000Z",
            level: "info",
            message: "legacy-log",
            path: ["logged"],
          },
        ],
        metrics: {
          updatedAt: "2026-01-01T00:00:00.000Z",
          values: {
            "workflow.runs": 1,
            "workflow.status.suspended": 1,
          },
        },
      },
      tree: null,
    } as const;

    const parsed = WorkflowCheckpointSchema.parse(legacyCheckpoint);
    expect(parsed.telemetry?.logs, "parsed legacy logs").toEqual([
      {
        at: "2026-01-01T00:00:00.000Z",
        level: "info",
        message: "legacy-log",
        path: ["logged"],
      },
    ]);

    const workflow = Workflow.create<null, string>({
      execute: () => Promise.resolve("ok"),
      input: null,
      name: "logged",
    });
    await restoreWorkflow(workflow, legacyCheckpoint);
    expect(
      workflow.state.telemetry.logs.map((entry) => entry.message),
      "restored legacy logs"
    ).toEqual(["legacy-log"]);
  });

  it("reuses a completed hooked body when the success hook suspends", async () => {
    let bodies = 0;
    const result = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "hooked",
          workflowHandler(() =>
            withStepHooks<number, number>(
              {
                execute: (n) => {
                  bodies += 1;
                  return Promise.resolve(n * 2);
                },
                input: 3,
                name: "hooked",
              },
              {
                after: {
                  success: [
                    {
                      execute: async (_input, ctx) => {
                        await ctx.suspend({ name: "audit", reason: "record" });
                      },
                      name: "audit",
                    },
                  ],
                },
              }
            )
          )
        );
        return yield* finishesAfter(queue, "hooked", ["noted"]);
      })
    );
    expect(result.done.state, "output").toMatchObject({ output: 6 });
    expect(bodies, "body ran once").toBe(1);
  });

  it("exposes a suspending suspension hook before the body suspension", async () => {
    let hookCalls = 0;
    const keys: string[] = [];
    const result = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "checkpointed",
          workflowHandler(() =>
            withStepHooks<null, string>(
              {
                execute: async (_input, ctx) => {
                  await ctx.suspend({ name: "body-wait", reason: "external" });
                  return "done";
                },
                input: null,
                name: "checkpointed",
              },
              {
                after: {
                  suspension: [
                    {
                      execute: async (_input, ctx) => {
                        hookCalls += 1;
                        await ctx.suspend({
                          name: "hook-wait",
                          reason: "persist",
                        });
                      },
                      name: "durable-hook",
                    },
                  ],
                },
              }
            )
          )
        );
        const outcome = yield* finishesAfter(queue, "checkpointed", [
          "stored",
          "released",
        ]);
        keys.push(...outcome.keys);
        return outcome.done;
      })
    );
    expect(result.state, "output").toMatchObject({ output: "done" });
    expect(keys, "hook first, then body").toEqual([
      JSON.stringify([
        ["checkpointed", "@after", "suspension:0", "durable-hook"],
        "hook-wait",
        0,
      ]),
      JSON.stringify([["checkpointed", "@body"], "body-wait", 0]),
    ]);
    expect(hookCalls, "hook ran twice").toBe(2);
  });
});

describe("data that is awkward to store", () => {
  it("keeps steps keyed __proto__ as own entries, with output only when retained", async () => {
    const checkpoints = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        const retained = new ProtoWorkflow();
        const transient = new ProtoWorkflow();
        Object.assign(transient, { persistence: { results: "transient" } });
        yield* queue.register(
          "retained",
          workflowHandler(() => retained.factory()(null))
        );
        yield* queue.register(
          "transient",
          workflowHandler(() => transient.factory()(null))
        );
        const parsed: unknown[] = [];
        for (const name of ["retained", "transient"]) {
          const job = yield* queue.submit({ handler: { name } });
          yield* jobIn(queue, job.id, "complete");
          const [run] = yield* queue.listRuns({ jobId: job.id });
          parsed.push(WorkflowCheckpointSchema.parse(run?.checkpoint));
        }
        return parsed as ReturnType<typeof WorkflowCheckpointSchema.parse>[];
      })
    );
    const [retained, transient] = checkpoints;
    expect(
      Object.hasOwn(retained?.steps ?? {}, "__proto__.__proto__"),
      "own step"
    ).toBe(true);
    expect(
      retained?.steps["__proto__.__proto__"],
      "retained output"
    ).toMatchObject({
      output: 42,
      status: "complete",
    });
    expect(
      transient?.steps["__proto__.__proto__"],
      "transient output"
    ).not.toHaveProperty("output");

    const restored = Workflow.attach(
      Step.create<null, JsonValue>({
        execute: async (_input, ctx) =>
          Object.getOwnPropertyDescriptor(await ctx.results, "__proto__")
            ?.value as JsonValue,
        input: null,
        name: "restored",
      }),
      null
    );
    await restoreWorkflow(
      restored,
      JSON.parse(
        '{"steps":{"__proto__":{"attempt":1,"name":"__proto__","namespace":"","output":"own","status":"complete"}},"tree":null}'
      )
    );
    expect(
      Object.hasOwn(restored.root.results, "__proto__"),
      "own result"
    ).toBe(true);
    expect(
      Object.getOwnPropertyDescriptor(restored.root.results, "__proto__")
        ?.value,
      "restored value"
    ).toBe("own");
  });

  it("rejects cyclic output in Step.run and fails as not-json once even when NODE_ENV=production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      const directStep = Step.create<void, unknown>({
        execute: () => {
          const cycle: Record<string, unknown> = {};
          cycle.self = cycle;
          return Promise.resolve(cycle);
        },
        input: undefined,
        name: "cyclic-prod",
      });
      await expect(
        directStep.run(),
        "Step.run rejects cyclic in production"
      ).rejects.toBeInstanceOf(TypeError);
      await directStep.dispose();

      const result = await hosted(await memory(), (queue) =>
        Effect.gen(function* () {
          yield* queue.register(
            "cyclic",
            workflowHandler(() =>
              Workflow.create<null, unknown>({
                execute: () => {
                  const cycle: Record<string, unknown> = {};
                  cycle.self = cycle;
                  return Promise.resolve(cycle);
                },
                input: null,
                name: "cyclic",
              })
            )
          );
          const job = yield* queue.submit({
            handler: { name: "cyclic" },
            policy: { retry: { maxAttempts: 3 } },
          });
          return {
            job: yield* jobIn(queue, job.id, "failed"),
            runs: yield* queue.listRuns({ jobId: job.id }),
          };
        })
      );
      expect(result.job.state, "failed").toMatchObject({
        error: { name: "not-json" },
      });
      expect(result.runs, "no retry").toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects bigint and circular chunks synchronously", () => {
    const writer = Step.create<null, null>({
      execute: () => Promise.resolve(null),
      input: null,
      name: "write-circular",
    });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => writer.write(42n), "bigint").toThrow(TypeError);
    expect(() => writer.write(circular), "circular").toThrow(
      "write-circular.write"
    );
  });

  it("keeps the newest 200 log lines", async () => {
    const chatty = Workflow.create<null, null>({
      execute: (_input, ctx) => {
        for (let line = 0; line < 205; line += 1) {
          ctx.log("debug", `line ${line}`);
        }
        return Promise.resolve(null);
      },
      input: null,
      name: "chatty",
    });
    await chatty.run();
    const { logs } = chatty.state.telemetry;
    expect(
      [logs.length, logs[0]?.message, logs.at(-1)?.message],
      "capacity"
    ).toEqual([200, "line 5", "line 204"]);
  });
});

describe("inputs and composition", () => {
  it("keeps an explicit null input instead of the bound input", async () => {
    const echo = Step.create<unknown, unknown>({
      execute: (input) => Promise.resolve(input),
      input: "bound",
      name: "echo",
    });
    expect(await echo.run(null), "step run").toBeNull();
    const workflow = Workflow.create<unknown, unknown>({
      execute: (input) => Promise.resolve(input),
      input: "bound",
      name: "wf",
    });
    expect(await workflow.run(null), "workflow run").toBeNull();
    expect(workflow.state.input, "state input").toBeNull();
    const parent = Step.create<null, unknown>({
      execute: (_input, ctx) =>
        ctx.invoke(
          Step.create<unknown, unknown>({
            execute: (input) => Promise.resolve(input),
            input: "child-bound",
            name: "child",
          }),
          null
        ),
      input: null,
      name: "parent",
    });
    expect(await parent.run(), "invoke with null").toBeNull();
  });

  it("gives repeated invokes and default-named parallels their own inputs", async () => {
    const double = Step.create<number, number>({
      execute: (input) => Promise.resolve(input * 2),
      input: 0,
      name: "double",
    });
    const label = (prefix: string) =>
      Step.create<unknown, unknown>({
        execute: (value) => Promise.resolve(`${prefix}:${String(value)}`),
        input: undefined,
        name: prefix,
      });
    const workflow = Workflow.create<null, JsonValue>({
      execute: async (_input, ctx) => ({
        a: await ctx.invoke(double, 2),
        b: await ctx.invoke(double, 3),
        p1: (await ctx.parallel({
          x: { input: 1, step: label("first") },
        })) as JsonValue,
        p2: (await ctx.parallel({
          y: { input: 2, step: label("second") },
        })) as JsonValue,
      }),
      input: null,
      name: "repeat",
    });
    expect(await workflow.run(), "distinct inputs").toEqual({
      a: 4,
      b: 6,
      p1: { x: "first:1" },
      p2: { y: "second:2" },
    });
  });

  it("returns a race winner while the loser is still blocked", async () => {
    let releaseLoser: (() => void) | undefined;
    const loser = new Promise<string>((resolve) => {
      releaseLoser = () => resolve("slow");
    });
    const racer = Step.create<null, JsonValue>({
      execute: (_input, ctx) =>
        ctx.race({
          fast: {
            input: null,
            step: Step.create<unknown, unknown>({
              execute: () => Promise.resolve("fast"),
              input: null,
              name: "fast",
            }),
          },
          slow: {
            input: null,
            step: Step.create<unknown, unknown>({
              execute: () => loser,
              input: null,
              name: "slow",
            }),
          },
        }) as Promise<JsonValue>,
      input: null,
      name: "racer",
    });
    expect(await racer.run(), "winner").toEqual({
      value: "fast",
      winner: "fast",
    });
    releaseLoser?.();
  });

  it("drains children in order around next, skipping eager and failed ones", async () => {
    const order: string[] = [];
    const leaf = (name: string, fail = false) => ({
      execute: () => {
        order.push(name);
        return fail ? Promise.reject(new Error(name)) : Promise.resolve(name);
      },
      input: null,
      name,
    });
    const parent = Step.create<null, string>({
      children: [leaf("eager"), leaf("fail-once", true), leaf("tail")],
      execute: async (_input, ctx) => {
        await ctx.children[0]?.run();
        await ctx.next().catch(() => order.push("caught"));
        await ctx.next();
        ctx.fork(leaf("late"));
        await ctx.next();
        order.push("body-end");
        return "done";
      },
      input: null,
      name: "parent",
    });
    expect(await parent.run(), "result").toBe("done");
    expect(order, "order").toEqual([
      "eager",
      "fail-once",
      "caught",
      "tail",
      "late",
      "body-end",
    ]);
  });

  it("runs a fifty-deep chain of forks", async () => {
    const depth = (level: number): Promise<string> =>
      Promise.resolve(`${level}`);
    const dive = (
      level: number
    ): Parameters<typeof Step.create<number, string>>[0] => ({
      execute: (n, ctx) =>
        n >= 50
          ? depth(n).then(() => "reached bottom")
          : ctx.fork(dive(level + 1)).run(n + 1),
      input: level,
      name: `level-${level}`,
    });
    expect(await Step.create<number, string>(dive(0)).run(0), "bottom").toBe(
      "reached bottom"
    );
  });

  it("does not inherit a parent retry policy into its children", async () => {
    let parentCalls = 0;
    let childCalls = 0;
    const parent = Step.create<null, string>({
      config: { retry: { maxAttempts: 3 } },
      execute: async (_input, ctx) => {
        parentCalls += 1;
        await ctx.invoke(
          Step.create<null, string>({
            execute: () => {
              childCalls += 1;
              return Promise.reject(new Error("child fails"));
            },
            input: null,
            name: "child",
          }),
          null
        );
        return "never";
      },
      input: null,
      name: "parent",
    });
    await parent.run().catch(() => undefined);
    expect([parentCalls, childCalls], "calls").toEqual([3, 3]);
  });

  it("never spends retries on a suspension, and the last resolution wins", async () => {
    let attempts = 0;
    const waiting = Workflow.create<null, string>({
      config: { retry: { maxAttempts: 4 } },
      execute: (_input, ctx) => {
        attempts += 1;
        return ctx.suspend<string>({ name: "approval", reason: "wait" });
      },
      input: null,
      name: "waiting",
    });
    await waiting.run().catch(() => undefined);
    expect([attempts, waiting.status], "one attempt").toEqual([1, "suspended"]);
    await waiting.resume("approval", "first");
    await waiting.resume("approval", "second");
    expect(await waiting.run(), "last resolution").toBe("second");
  });

  it("treats a timeout as a failure, not a cancellation", async () => {
    const slow = Step.create<null, string>({
      config: { timeout: 0 },
      execute: () => new Promise(() => undefined),
      input: null,
      name: "slow",
    });
    await expect(slow.run(), "timed out").rejects.toThrow("timed out after 0");
    expect([slow.status, slow.aborted], "failed, not aborted").toEqual([
      "failed",
      false,
    ]);
  });
});
