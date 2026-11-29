import type { JsonValue } from "@foundry/lib/json";
import type { QueueService } from "@foundry/queue";
import {
  ChannelEventSchema,
  type ChannelMessage,
  SuspensionStateSchema,
} from "@foundry/workflows/channels";
import type { DefinitionGraphBuilder } from "@foundry/workflows/definitions";
import {
  restoreWorkflow,
  runResultOf,
  WorkflowCheckpointSchema,
  workflowHandler,
} from "@foundry/workflows/queue-handler";
import { Step, type StepSpec } from "@foundry/workflows/step";
import { withStepHooks } from "@foundry/workflows/step-hooks";
import { Workflow } from "@foundry/workflows/workflow";
import { Effect, Fiber, TestClock } from "effect";
import { describe, expect, it } from "vitest";
import { chunkTrail, collect, eventsOf, read, tick } from "./helpers/messages";
import { hosted, jobIn, queueStores, until } from "./helpers/queue";
import { loose } from "./helpers/steps";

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
    expect(
      telemetry?.metrics.values["workflow.status.suspended"],
      "metric"
    ).toBe(1);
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

  it("fails a cyclic output as not-json once, even when production skips the serializable check", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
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
      process.env.NODE_ENV = previous;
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

describe("aborts and streams", () => {
  it("aborts a dynamic child forked by a parent that already completed", async () => {
    let child: { readonly aborted: boolean } | undefined;
    const parent = Step.create<null, string>({
      execute: (_input, ctx) => {
        child = ctx.fork({
          execute: () => Promise.resolve("child"),
          input: null,
          name: "dynamic",
        });
        return Promise.resolve("parent");
      },
      input: null,
      name: "parent",
    });
    await parent.run();
    parent.abort("after the fact");
    expect([parent.status, child?.aborted], "abort reaches the child").toEqual([
      "complete",
      true,
    ]);
  });

  it("never pulls a source piped into an aborted step", async () => {
    let pulls = 0;
    const step = Step.create<null, null>({
      execute: () => Promise.resolve(null),
      input: null,
      name: "aborted",
    });
    step.abort();
    await step.pipe({
      [Symbol.asyncIterator]: () => ({
        next: () => {
          pulls += 1;
          return Promise.resolve({ done: true, value: undefined });
        },
      }),
    });
    expect(pulls, "pulls").toBe(0);
  });

  it("emits one aborted event however often a step is aborted", async () => {
    const step = Step.create<null, null>({
      execute: () => Promise.resolve(null),
      input: null,
      name: "once",
    });
    step.abort("a");
    step.abort("b");
    const messages: ChannelMessage[] = [];
    const reading = collect(step.subscribe(), messages);
    await step.dispose();
    await reading;
    expect(
      eventsOf(messages).map((event) => event._tag),
      "events"
    ).toEqual(["step.aborted"]);
  });

  it("replays the whole run to a late subscriber without mixing same-named steps", async () => {
    const releases: (() => void)[] = [];
    const branch = (label: string): StepSpec => ({
      execute: async (_input, ctx) => {
        const work = ctx.fork<null, null>({
          execute: async (_i, inner) => {
            inner.write(`${label}-1`);
            await new Promise<void>((resolve) => releases.push(resolve));
            inner.write(`${label}-2`);
            return null;
          },
          input: null,
          name: "work",
        });
        const own = read(work.stream, 2);
        await work.run();
        return (await own).map((payload) =>
          payload.kind === "text" ? payload.text : ""
        );
      },
      input: null,
      name: label,
    });
    const root = Step.create<null, JsonValue>({
      execute: async (_input, ctx) => {
        const a = ctx.fork(branch("a"));
        const b = ctx.fork(branch("b"));
        const running = Promise.all([a.run(), b.run()]);
        while (releases.length < 2) {
          await tick();
        }
        for (const release of releases) {
          release();
        }
        return (await running) as JsonValue;
      },
      input: null,
      name: "root",
    });
    const early: ChannelMessage[] = [];
    const earlyReading = collect(root.subscribe(), early);
    expect(await root.run(), "each stream sees only its own step").toEqual([
      ["a-1", "a-2"],
      ["b-1", "b-2"],
    ]);
    const late: ChannelMessage[] = [];
    const lateReading = collect(root.subscribe(), late);
    await root.dispose();
    await Promise.all([earlyReading, lateReading]);
    expect(chunkTrail(late), "late subscriber").toEqual(chunkTrail(early));
    expect(chunkTrail(late), "per-producer order").toEqual([
      "root.a.work:a-1",
      "root.b.work:b-1",
      "root.a.work:a-2",
      "root.b.work:b-2",
    ]);
  });

  it("delivers the root completion to an observer that stops on the root signal", async () => {
    const events: string[] = [];
    let observed: Promise<void> | undefined;
    await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        yield* queue.register(
          "observe",
          workflowHandler(
            () =>
              Step.create<null, JsonValue>({
                execute: () => Promise.resolve("done"),
                input: null,
                name: "observed-root",
              }),
            {
              onStart: (_runId, workflow) => {
                const reader = workflow.root.subscribe().getReader();
                workflow.root.signal.addEventListener("abort", () => {
                  reader.cancel().catch(() => undefined);
                });
                observed = (async () => {
                  for (;;) {
                    const next = await reader.read();
                    if (next.done) {
                      return;
                    }
                    if (next.value._tag === "event") {
                      events.push(next.value.event._tag);
                    }
                  }
                })();
              },
            }
          )
        );
        const job = yield* queue.submit({ handler: { name: "observe" } });
        yield* jobIn(queue, job.id, "complete");
      })
    );
    await observed;
    expect(events, "completion seen").toContain("step.complete");
  });

  it("leaves a hosted workflow unaborted when the handler disposes it, even after onStart throws", async () => {
    const roots: { readonly aborted: boolean }[] = [];
    const states = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        const make = (fail: boolean) =>
          Step.create<null, JsonValue>({
            execute: () =>
              fail
                ? Promise.reject(new Error("failed"))
                : Promise.resolve("ok"),
            input: null,
            name: "hosted",
          });
        yield* queue.register(
          "ok",
          workflowHandler(() => make(false), {
            onStart: (_id, workflow) => roots.push(workflow.root),
          })
        );
        yield* queue.register(
          "fail",
          workflowHandler(() => make(true), {
            onStart: (_id, workflow) => roots.push(workflow.root),
          })
        );
        yield* queue.register(
          "throws",
          workflowHandler(() => make(false), {
            onStart: (_id, workflow) => {
              roots.push(workflow.root);
              throw new Error("observer bug");
            },
          })
        );
        const kinds: string[] = [];
        for (const name of ["ok", "fail", "throws"]) {
          const job = yield* queue.submit({ handler: { name } });
          const settled = yield* until(
            queue.getJob(job.id),
            (found) =>
              found?.state.kind === "complete" ||
              found?.state.kind === "failed",
            name
          );
          kinds.push(settled?.state.kind ?? "missing");
        }
        return kinds;
      })
    );
    expect(states, "jobs").toEqual(["complete", "failed", "failed"]);
    expect(
      roots.map((root) => root.aborted),
      "not aborted by disposal"
    ).toEqual([false, false, false]);
  });

  it("aborts a disposed workflow and closes its stream", async () => {
    const workflow = Workflow.create<null, string>({
      execute: () => Promise.resolve("ok"),
      input: null,
      name: "disposable",
    });
    expect(await workflow.run(), "ran").toBe("ok");
    const messages: ChannelMessage[] = [];
    const reading = collect(workflow.root.channelStream, messages);
    await workflow.dispose();
    await reading;
    expect(workflow.root.aborted, "aborted").toBe(true);
    expect(
      eventsOf(messages).map((event) => event._tag),
      "stream closed after the run"
    ).toEqual(["step.started", "step.progress", "step.complete"]);
  });
});

describe("recovery from stored records", () => {
  it("re-runs a step whose stored record is not settled, and replays a complete one", async () => {
    const calls: Record<string, number> = {};
    const outputs: Record<string, unknown> = {};
    for (const status of [
      "complete",
      "failed",
      "suspended",
      "running",
      "pending",
    ]) {
      calls[status] = 0;
      const workflow = Workflow.attach(
        Step.create<null, JsonValue>({
          execute: async (_input, ctx) => {
            await ctx.next();
            return ctx.resultOf<JsonValue>("work") ?? null;
          },
          input: null,
          name: "crashed",
        }).step<null, string>({
          execute: () => {
            calls[status] = (calls[status] ?? 0) + 1;
            return Promise.resolve("fresh");
          },
          input: null,
          name: "work",
        }),
        null
      );
      await restoreWorkflow(workflow, {
        steps: {
          "crashed.work": {
            attempt: 1,
            name: "work",
            namespace: "crashed",
            output: "persisted",
            status,
          },
        },
        tree: null,
      });
      outputs[status] = await workflow.run();
    }
    expect(calls, "body calls").toEqual({
      complete: 0,
      failed: 1,
      pending: 1,
      running: 1,
      suspended: 1,
    });
    expect(outputs, "outputs").toEqual({
      complete: "persisted",
      failed: "fresh",
      pending: "fresh",
      running: "fresh",
      suspended: "fresh",
    });
  });

  it("decodes stored events and suspensions after a JSON round trip", () => {
    const complete = JSON.parse(
      JSON.stringify({
        _tag: "step.complete",
        at: "2026-05-02T00:00:00.000Z",
        attempt: 1,
        name: "step",
        path: ["step"],
        value: undefined,
      })
    );
    const decoded = ChannelEventSchema.parse(complete);
    expect(decoded, "value key dropped by JSON").toMatchObject({
      _tag: "step.complete",
      value: undefined,
    });
    const suspension = SuspensionStateSchema.parse(
      JSON.parse(
        '{"name":"approval","reason":"r","suspendedAt":"2026-05-02T00:00:00.000Z","meta":{"__proto__":{"polluted":true}}}'
      )
    );
    expect(
      Object.hasOwn(suspension.meta ?? {}, "__proto__"),
      "own __proto__ entry"
    ).toBe(true);
    expect(
      ({} as { polluted?: boolean }).polluted,
      "no pollution"
    ).toBeUndefined();
  });

  it("reads a drained run back as a failure carrying the drain reason", async () => {
    const result = await hosted(await memory(), (queue) =>
      Effect.gen(function* () {
        const started: AbortSignal[] = [];
        yield* queue.register(
          "hang",
          workflowHandler(() =>
            Step.create<null, null>({
              execute: (_input, ctx) =>
                new Promise(() => {
                  started.push(ctx.signal);
                }),
              input: null,
              name: "hang",
            })
          )
        );
        const job = yield* queue.submit({ handler: { name: "hang" } });
        yield* until(
          Effect.sync(() => started.length),
          (count) => count > 0,
          "hang started"
        );
        const draining = yield* Effect.fork(queue.drain(10));
        yield* TestClock.adjust(10);
        yield* Fiber.join(draining);
        const [run] = yield* queue.listRuns({ jobId: job.id });
        return {
          kind: run?.state.kind,
          reason: run?.state.kind === "interrupted" ? run.state.reason : null,
          result: run === undefined ? null : runResultOf(run),
        };
      })
    );
    expect(result.kind, "run state").toBe("interrupted");
    expect(result.result, "workflow result").toEqual({
      error: new Error(String(result.reason)),
      status: "failed",
    });
  });
});
