import type { JsonValue } from "@foundry/lib/json";
import {
  claimRun,
  enqueueJob,
  type QueueService,
  saveRunCheckpoint,
  settleRun,
  yieldRun,
} from "@foundry/queue";
import { makeMemoryQueueStore } from "@foundry/queue/store/memory";
import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import { isJsonValue } from "@foundry/workflows";
import {
  isSuspendSignal,
  parseSuspensionOccurrenceKey,
} from "@foundry/workflows/executable";
import {
  restoreWorkflow,
  runResultOf,
  WorkflowCheckpointSchema,
  workflowHandler,
} from "@foundry/workflows/queue-handler";
import { Step } from "@foundry/workflows/step";
import { bail } from "@foundry/workflows/types";
import { Workflow } from "@foundry/workflows/workflow";
import { Deferred, Effect, Exit, Fiber } from "effect";
import { describe, expect, it } from "vitest";
import { TurnYieldSignal } from "../control-signals";
import { eventsOf, read } from "./helpers/messages";
import {
  hosted,
  jobIn,
  pendingSuspension,
  queueStores,
  sqliteDatabases,
  until,
} from "./helpers/queue";
import { makeRunContext } from "./helpers/run-context";

async function* iterate(items: readonly unknown[]) {
  for (const item of items) {
    yield await Promise.resolve(item);
  }
}

describe("queue outcomes a host reads back", () => {
  it("maps bails, unstorable output, failures and cancellation onto job states and results", async () => {
    const signals: AbortSignal[] = [];
    const bodies: Record<string, () => Promise<unknown>> = {
      "bad-request": () => Promise.reject(new Error("unused")),
      bailed: () => Promise.resolve(bail({ reason: "rejected" })),
      "bailed-text": () => Promise.resolve(bail("no")),
      broken: () => Promise.reject(new TypeError("broken")),
      "factory-refused": () => Promise.reject(new Error("unused")),
      long: () => Promise.resolve(null),
      mapped: () => Promise.resolve(new Map([["key", "value"]])),
      undefined: () => Promise.resolve(undefined),
    };
    const states = await hosted(
      await (
        queueStores[0]?.[1] ?? (() => Promise.reject(new Error("no store")))
      )(),
      (queue) =>
        Effect.gen(function* () {
          yield* queue.register(
            "outcome",
            workflowHandler(async (input) => {
              const name = String(input);
              if (name === "factory-refused") {
                return Promise.reject("factory refused");
              }
              if (name === "long") {
                return Step.create<null, JsonValue>({
                  execute: (_input, ctx) =>
                    new Promise((resolve) => {
                      signals.push(ctx.signal);
                      ctx.signal.addEventListener("abort", () => resolve(null));
                    }),
                  input: null,
                  name,
                });
              }
              if (name === "bad-request") {
                return Step.create<null, JsonValue>({
                  execute: (_input, ctx) =>
                    ctx.suspend({
                      name: "ask",
                      reason: "bad",
                      request: { at: new Date(0) } as never,
                    }),
                  input: null,
                  name,
                });
              }
              return Workflow.create<null, JsonValue>({
                execute: () =>
                  (bodies[name]?.() ??
                    Promise.resolve(null)) as Promise<JsonValue>,
                input: null,
                name,
              });
            })
          );
          const submitted = yield* Effect.forEach(Object.keys(bodies), (name) =>
            Effect.map(
              queue.submit({
                handler: { name: "outcome" },
                input: name,
                policy: { retry: { maxAttempts: 1 } },
              }),
              (job) => [name, job.id] as const
            )
          );
          yield* until(
            Effect.sync(() => signals.length),
            (count) => count === 1,
            "long step running"
          );
          const long = submitted.find(([name]) => name === "long")?.[1];
          if (long !== undefined) {
            yield* queue.cancel(long, "stop");
          }
          return yield* Effect.forEach(submitted, ([name, id]) =>
            Effect.gen(function* () {
              const job = yield* until(
                queue.getJob(id),
                (found) =>
                  found !== undefined &&
                  ["complete", "failed", "cancelled"].includes(
                    found.state.kind
                  ),
                name
              );
              const [run] = yield* queue.listRuns({ jobId: id });
              return [
                name,
                job?.state,
                run === undefined ? null : runResultOf(run),
              ] as const;
            })
          );
        })
    );
    expect(
      Object.fromEntries(states.map(([name, state]) => [name, state])),
      "job states"
    ).toMatchObject({
      "bad-request": {
        error: {
          message: "Suspension request must be a finite, acyclic JSON value",
        },
        kind: "failed",
      },
      bailed: {
        error: { message: '{"reason":"rejected"}', name: "bailed" },
        kind: "failed",
      },
      "bailed-text": {
        error: { message: "no", name: "bailed" },
        kind: "failed",
      },
      broken: {
        error: { message: "broken", name: "TypeError" },
        kind: "failed",
      },
      "factory-refused": {
        error: { message: "factory refused", name: "Error" },
        kind: "failed",
      },
      long: { kind: "cancelled", reason: "stop" },
      mapped: {
        error: {
          message: "workflow checkpoint is not a JSON value",
          name: "not-json",
        },
        kind: "failed",
      },
      undefined: { kind: "complete", output: null },
    });
    expect(signals[0]?.aborted, "cancel aborts the running step").toBe(true);
    expect(
      Object.fromEntries(states.map(([name, , result]) => [name, result])),
      "run results"
    ).toMatchObject({
      broken: { error: new Error("broken"), status: "failed" },
      long: { reason: "stop", status: "cancelled" },
      undefined: { status: "complete", value: null },
    });
  });
});

describe("a restart between suspension and approval", () => {
  it("resumes from the SQLite checkpoint in a new queue and restores a workflow by hand", async () => {
    const files = sqliteDatabases("file");
    const database = await files.open();
    const calls: string[] = [];
    const pipeline = () =>
      Step.create<null, JsonValue>({
        execute: async (_input, ctx) => {
          await ctx.next();
          return {
            fetched: ctx.resultOf<number>("fetch") ?? null,
            signed: ctx.resultOf<string>("sign") ?? null,
          };
        },
        input: null,
        name: "pipeline",
      })
        .step<null, number>({
          execute: () => {
            calls.push("fetch");
            return Promise.resolve(21);
          },
          input: null,
          name: "fetch",
        })
        .step<null, string>({
          execute: (_input, ctx) => {
            calls.push("sign");
            return ctx.suspend<string>({
              kind: "human",
              name: "sign-off",
              reason: "sign",
            });
          },
          input: null,
          name: "sign",
        });
    const register = (queue: QueueService) =>
      queue.register("pipeline", workflowHandler(pipeline));
    const storeOn = (db: typeof database) =>
      makeSqliteQueueStore({ database: db, scope: "queue" });

    const jobId = await hosted(storeOn(database), (queue) =>
      Effect.gen(function* () {
        yield* register(queue);
        const job = yield* queue.submit({ handler: { name: "pipeline" } });
        yield* jobIn(queue, job.id, "suspended");
        return job.id;
      })
    );
    expect(calls, "before the restart").toEqual(["fetch", "sign"]);

    const reopened = await files.reopen(database);
    const after = await hosted(storeOn(reopened), (queue) =>
      Effect.gen(function* () {
        yield* register(queue);
        const suspension = yield* pendingSuspension(
          queue,
          "suspension survived"
        );
        yield* queue.resolveSuspension(suspension.id, "signed");
        const job = yield* jobIn(queue, jobId, "complete");
        const runs = yield* queue.listRuns({ jobId });
        return { job, runs };
      })
    );
    expect(after.job.state, "after the restart").toMatchObject({
      kind: "complete",
      output: { fetched: 21, signed: "signed" },
    });
    expect(calls, "completed steps not repeated").toEqual([
      "fetch",
      "sign",
      "sign",
    ]);

    const restored = Workflow.attach(pipeline(), null);
    await restoreWorkflow(restored, after.runs.at(-1)?.checkpoint);
    expect(await restored.run(), "restored by hand").toEqual({
      fetched: 21,
      signed: "signed",
    });
    expect(calls, "restore replays settled steps").toHaveLength(3);
    const corrupt = Workflow.attach(pipeline(), null);
    await expect(
      restoreWorkflow(corrupt, { not: "a checkpoint" }),
      "corrupt checkpoint rejected"
    ).rejects.toThrow("Invalid workflow checkpoint");
    await expect(
      restoreWorkflow(corrupt, {
        steps: { "pipeline.fetch": { name: "fetch", status: "lost" } },
        tree: null,
      }),
      "invalid step status rejected"
    ).rejects.toThrow("Invalid workflow checkpoint");
    expect(
      corrupt.root.steps["pipeline.fetch"]?.status,
      "unparseable checkpoint leaves step pending"
    ).toBe("pending");
  });
});

describe("streams and generators under abort", () => {
  it("stop pulling, close their sources, and leave a readable record", async () => {
    const closed: string[] = [];
    let gate: (() => void) | undefined;
    const stalled = new Promise<void>((resolve) => {
      gate = resolve;
    });
    const tailer = Step.create<null, string>({
      async *execute(_input, ctx) {
        try {
          yield "line 1";
          await stalled;
          ctx.step.abort("tail stopped");
          yield "line 2";
          return "never";
        } finally {
          closed.push("generator");
        }
      },
      input: null,
      name: "tailer",
    });
    const tailing = tailer.run().catch((error: Error) => error.message);
    gate?.();
    expect(await tailing, "generator aborted between yields").toBe(
      'Step "tailer" aborted'
    );

    const failing = await Step.create<null, string>({
      async *execute() {
        yield "partial";
        throw new Error("generator bug");
      },
      input: null,
      name: "failing",
    })
      .run()
      .catch((error: Error) => error.message);
    expect(failing, "generator throw").toBe("generator bug");

    const piper = Step.create<null, string>({
      execute: async (_input, ctx) => {
        await ctx.pipe(
          new ReadableStream<string>({
            cancel: () => {
              closed.push("readable");
            },
            pull: (controller) => {
              controller.enqueue("row");
              ctx.step.abort("enough");
            },
          })
        );
        return "piped";
      },
      input: null,
      name: "piper",
    });
    await piper.run().catch(() => undefined);
    const iterated = Step.create<null, string>({
      execute: async (_input, ctx) => {
        await ctx.pipe({
          [Symbol.asyncIterator]: () => ({
            next: () => {
              ctx.step.abort("enough");
              return Promise.resolve({ done: false, value: "item" });
            },
            return: () => {
              closed.push("iterator");
              return Promise.resolve({ done: true, value: undefined });
            },
          }),
        });
        return "iterated";
      },
      input: null,
      name: "iterated",
    });
    await iterated.run().catch(() => undefined);
    await iterated.pipe(iterate(["ignored"]));
    expect(closed, "sources closed on abort").toEqual([
      "generator",
      "readable",
      "iterator",
    ]);

    const lone = await Step.from("lone", () => Promise.resolve("alone"));
    expect(await lone.run(), "Step.from").toBe("alone");
    const asked = await lone
      .suspend({ name: "direct", reason: "asked directly" })
      .catch((error: unknown) => error);
    expect(isSuspendSignal(asked), "direct suspend").toBe(true);
    expect(lone.state.results, "state getter").toEqual({ lone: "alone" });
    await lone.dispose();
    const late = await read(lone.subscribe(), 10);
    expect(
      eventsOf(late).map((event) => event._tag),
      "subscribe after dispose"
    ).toEqual(["step.started", "step.progress", "step.complete"]);
    await (await Step.from("unused", () => Promise.resolve(null))).dispose();

    const halted = Step.create<null, null>({
      execute: () => Promise.resolve(null),
      input: null,
      name: "halted",
    });
    const live = read(halted.stream, 1);
    halted.abort();
    expect(
      [await live, await read(halted.stream, 1)],
      "streams end when the step aborts"
    ).toEqual([[], []]);
    const viewer = new AbortController();
    const view = halted.subscribe(viewer.signal);
    await view.cancel();
    viewer.abort();

    expect(
      [
        isJsonValue({ list: [1, "two", null, true], nested: { ok: 1 } }),
        isJsonValue(Object.create(null)),
        isJsonValue(undefined),
        isJsonValue(Number.POSITIVE_INFINITY),
        isJsonValue(new Date(0)),
        isJsonValue(Object.assign([1], { extra: true })),
        isJsonValue(new Array<number>(2).fill(1, 0, 1)),
        isJsonValue({ [Symbol("hidden")]: 1 }),
        isJsonValue(Object.defineProperty({}, "hidden", { value: 1 })),
        isJsonValue({
          get computed() {
            return 1;
          },
        }),
        isJsonValue(Object.setPrototypeOf([1], Object.prototype)),
        isJsonValue(
          new Proxy(
            {},
            {
              ownKeys: () => {
                throw new Error("trap");
              },
            }
          )
        ),
      ],
      "what a host may store"
    ).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);

    expect(
      [
        parseSuspensionOccurrenceKey("not a key"),
        parseSuspensionOccurrenceKey('[["a"],"b",-1]'),
      ],
      "malformed occurrence keys"
    ).toEqual([undefined, undefined]);
  });
});

describe("cooperative yielding under a turn budget", () => {
  it("yields between steps on a hosted queue and stateless workers without re-running completed steps", async () => {
    let clockMs = 0;
    const hostedCalls: string[] = [];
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
            hostedCalls.push("one");
            clockMs += 150;
            return 10;
          },
          input: null,
          name: "one",
        })
        .step<null, number>({
          execute: async () => {
            hostedCalls.push("two");
            clockMs += 50;
            return 32;
          },
          input: null,
          name: "two",
        });

    const hostedResult = await hosted(
      await Effect.runPromise(makeMemoryQueueStore),
      (queue) =>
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
            job: yield* jobIn(queue, job.id, "complete"),
            runs: yield* queue.listRuns({ jobId: job.id }),
          };
        })
    );

    expect(hostedResult.job.state, "hosted budgeted completion").toMatchObject({
      kind: "complete",
      output: { one: 10, two: 32 },
    });
    expect(hostedCalls, "hosted steps run once").toEqual(["one", "two"]);
    expect(hostedResult.runs, "single run").toHaveLength(1);
    expect(hostedResult.runs[0]?.attempt, "attempt preserved").toBe(1);

    let statelessClock = 0;
    const statelessCalls: string[] = [];
    const statelessHandler = workflowHandler(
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
              statelessCalls.push("a");
              statelessClock += 200;
              return 1;
            },
            input: null,
            name: "a",
          })
          .step<null, number>({
            execute: async () => {
              statelessCalls.push("b");
              statelessClock += 200;
              return 2;
            },
            input: null,
            name: "b",
          }),
      { now: () => statelessClock, turnBudgetMs: 0 }
    );

    const statelessOut = await Effect.runPromise(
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
        const outcome1 = yield* statelessHandler({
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
        yield* yieldRun(store, turn1.run.id, turn1.lease);

        const turn2 = yield* claimRun(store, {
          handlerNames: ["stateless-yield"],
        });
        if (turn2 === undefined) {
          throw new Error("expected turn 2 claim");
        }
        const outcome2 = yield* statelessHandler({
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

    expect(statelessOut.outcome1, "first stateless turn yields").toEqual({
      kind: "yield",
    });
    expect(statelessOut.outcome2, "second stateless turn completes").toEqual({
      kind: "complete",
      output: { a: 1, b: 2 },
    });
    expect(statelessCalls, "stateless steps run once").toEqual(["a", "b"]);
    expect(statelessOut.job?.state, "stateless job complete").toMatchObject({
      kind: "complete",
      output: { a: 1, b: 2 },
    });
  });

  it("drains already-admitted parallel arms before yielding and skips completed arms on resume", async () => {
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

    expect(outcome1, "first parallel turn yields").toEqual({ kind: "yield" });
    expect(sideEffectsAfterYield, "admitted arms drained before yield").toBe(0);
    expect(armRuns, "only admitted arms ran in turn 1").toEqual(["a", "b"]);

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

    expect(outcome2, "resumed parallel completes").toEqual({
      kind: "complete",
      output: { a: "out:a", b: "out:b", c: "out:c" },
    });
    expect(armRuns, "completed arms not re-run").toEqual(["a", "b", "c"]);
  });
});

describe("checkpointing, clocks, and bounded concurrency", () => {
  it("serializes sync checkpoints, avoids duplicate yield saves, strips transient data, and enforces guardrails", async () => {
    let activeSaves = 0;
    let maxActiveSaves = 0;
    let syncSaveCount = 0;

    const syncHandler = workflowHandler(
      () =>
        Step.create<null, JsonValue>({
          execute: async (_input, ctx) =>
            (await ctx.parallel({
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
            })) as JsonValue,
          input: null,
          name: "par-sync",
        }),
      { checkpointMode: "sync" }
    );

    const syncOutcome = await Effect.runPromise(
      syncHandler(
        makeRunContext({
          saveCheckpoint: () =>
            Effect.promise(async () => {
              activeSaves += 1;
              maxActiveSaves = Math.max(maxActiveSaves, activeSaves);
              syncSaveCount += 1;
              await new Promise((resolve) => setTimeout(resolve, 10));
              activeSaves -= 1;
            }),
        })
      )
    );
    expect(syncOutcome, "sync parallel output").toEqual({
      kind: "complete",
      output: { a: 2, b: 4 },
    });
    expect(maxActiveSaves, "sync saves never overlap").toBe(1);
    expect(syncSaveCount, "each step checkpointed").toBeGreaterThanOrEqual(2);

    let yieldClock = 0;
    let yieldSaves = 0;
    const dedupHandler = workflowHandler(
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
              yieldClock += 100;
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
      { checkpointMode: "sync", now: () => yieldClock, turnBudgetMs: 0 }
    );
    const dedupOutcome = await Effect.runPromise(
      dedupHandler(
        makeRunContext({
          saveCheckpoint: () =>
            Effect.sync(() => {
              yieldSaves += 1;
            }),
        })
      )
    );
    expect(dedupOutcome, "yielded without duplicate save").toEqual({
      kind: "yield",
    });
    expect(yieldSaves, "single checkpoint save on yield").toBe(1);

    const transientSaved: JsonValue[] = [];
    const secretRoot = Step.create<{ readonly secret: string }, string>({
      execute: async (input) => `used:${input.secret}`,
      input: { secret: "top-secret-token" },
      name: "secret-step",
    });
    const transientHandler = workflowHandler(() =>
      Workflow.attach(
        secretRoot,
        { secret: "top-secret-token" },
        { results: "transient" }
      )
    );
    const transientOutcome = await Effect.runPromise(
      transientHandler(
        makeRunContext({
          saveCheckpoint: (value) =>
            Effect.sync(() => {
              transientSaved.push(value);
            }),
        })
      )
    );
    expect(transientOutcome, "transient output stripped").toEqual({
      kind: "complete",
      output: null,
    });
    const serialized = JSON.stringify(transientSaved);
    expect(serialized, "input stripped from checkpoint").not.toContain(
      "top-secret-token"
    );
    expect(serialized, "output stripped from checkpoint").not.toContain(
      "used:"
    );
    expect(
      WorkflowCheckpointSchema.parse(transientSaved.at(-1)).tree?.input,
      "tree.input omitted"
    ).toBeUndefined();

    let oversizeSaves = 0;
    const oversizeOutcome = await Effect.runPromise(
      workflowHandler(
        () =>
          Step.create<null, string>({
            execute: async () => "x".repeat(2048),
            input: null,
            name: "huge",
          }),
        { maxCheckpointBytes: 256 }
      )(
        makeRunContext({
          saveCheckpoint: () =>
            Effect.sync(() => {
              oversizeSaves += 1;
            }),
        })
      )
    );
    expect(oversizeSaves, "oversize checkpoint not saved").toBe(0);
    expect(oversizeOutcome, "oversize checkpoint bails").toMatchObject({
      error: {
        message: expect.stringContaining("maxCheckpointBytes"),
        name: "checkpoint-too-large",
      },
      kind: "bailed",
    });

    let transientBudgetRan = false;
    const badConfigOutcome = await Effect.runPromise(
      workflowHandler(
        () =>
          Workflow.attach(
            Step.create<null, string>({
              execute: async () => {
                transientBudgetRan = true;
                return "never";
              },
              input: null,
              name: "transient-budget",
            }),
            null,
            { results: "transient" }
          ),
        { turnBudgetMs: 50 }
      )(makeRunContext())
    );
    expect(transientBudgetRan, "rejected config never runs step").toBe(false);
    expect(badConfigOutcome, "transient + turnBudgetMs bails").toMatchObject({
      error: {
        message: expect.stringContaining("transient"),
        name: "invalid-config",
      },
      kind: "bailed",
    });
  });

  it("applies injectable now clocks, logs synchronously, and caps parallel concurrency", async () => {
    let tickMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const now = () => {
      const current = tickMs;
      tickMs += 1000;
      return current;
    };
    let logsSeenImmediately = 0;
    const clocked = Workflow.create<void, "ok">({
      execute: (_input, context) => {
        context.log("info", "deterministic", { phase: "begin" });
        logsSeenImmediately = clocked.state.telemetry.logs.length;
        return Promise.resolve("ok" as const);
      },
      input: undefined,
      name: "clocked",
      now,
    });
    await clocked.run();
    expect(logsSeenImmediately, "ctx.log visible synchronously").toBe(1);
    expect(
      clocked.state.createdAt.startsWith("2026-01-01T00:00:"),
      "createdAt uses injected now"
    ).toBe(true);
    expect(
      clocked.state.completedAt?.startsWith("2026-01-01T00:00:"),
      "completedAt uses injected now"
    ).toBe(true);
    expect(
      clocked.state.telemetry.logs[0]?.at.startsWith("2026-01-01T00:00:"),
      "telemetry log uses injected now"
    ).toBe(true);
    expect(
      clocked.root.state.steps.clocked?.startedAt?.startsWith(
        "2026-01-01T00:00:"
      ),
      "step startedAt uses injected now"
    ).toBe(true);
    await clocked.dispose();

    const fixedNow = Date.UTC(2030, 4, 15, 12, 30, 0);
    const attached = Workflow.attach(
      Step.create<null, string>({
        execute: async () => "ok",
        input: null,
        name: "attached-clocked",
      }),
      null,
      { now: () => fixedNow }
    );
    expect(attached.state.createdAt, "Workflow.attach createdAt").toBe(
      "2030-05-15T12:30:00.000Z"
    );
    await attached.dispose();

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
    const bounded = Step.create<void, Record<string, unknown>>({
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
    expect(await bounded.run(), "bounded parallel result").toEqual({
      a: 10,
      b: 20,
      c: 30,
      d: 40,
      e: 50,
    });
    expect(peak, "concurrency capped at 2").toBeLessThanOrEqual(2);
    await bounded.dispose();
  });

  it("keeps stalled checkpoint saves interruptible and preserves newer checkpoints across concurrent arms", async () => {
    const saveStarted = Effect.runSync(Deferred.make<void>());
    const releaseSave = Effect.runSync(Deferred.make<void>());

    const handler = workflowHandler(
      () =>
        Workflow.create<null, string>({
          execute: async (_input, ctx) => {
            await ctx.invoke(
              Step.create<null, string>({
                execute: async () => "step-1",
                input: null,
                name: "s1",
              }),
              null
            );
            return "done";
          },
          input: null,
          name: "stalled-save",
        }),
      { checkpointMode: "sync" }
    );

    const context = makeRunContext({
      saveCheckpoint: () =>
        Deferred.succeed(saveStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseSave))
        ),
    });

    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(handler(context));
        yield* Deferred.await(saveStarted);
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      })
    );
    expect(
      Exit.hasInterrupts(exit),
      "stalled saveCheckpoint is interruptible"
    ).toBe(true);

    let saveCalls = 0;
    const savedStepKeys: string[][] = [];
    const parallelHandler = workflowHandler(
      () =>
        Workflow.create<null, Record<string, unknown>>({
          execute: async (_input, ctx) =>
            ctx.parallel(
              {
                a: {
                  input: null,
                  step: Step.create<unknown, unknown>({
                    execute: async () => "A",
                    input: null,
                    name: "a",
                  }),
                },
                b: {
                  input: null,
                  step: Step.create<unknown, unknown>({
                    execute: async () => "B",
                    input: null,
                    name: "b",
                  }),
                },
              },
              "par"
            ),
          input: null,
          name: "parallel-save",
        }),
      { checkpointMode: "sync" }
    );
    const parCtx = makeRunContext({
      saveCheckpoint: (checkpoint) =>
        Effect.sync(() => {
          saveCalls += 1;
          const { steps } = checkpoint as {
            readonly steps?: Record<string, { status: string }>;
          };
          savedStepKeys.push(
            Object.entries(steps ?? {})
              .filter(([, s]) => s.status === "complete")
              .map(([k]) => k)
              .sort()
          );
        }),
    });
    const parOutcome = await Effect.runPromise(parallelHandler(parCtx));
    expect(parOutcome.kind, "parallel completes").toBe("complete");
    expect(saveCalls).toBeGreaterThan(0);
    for (let i = 1; i < savedStepKeys.length; i += 1) {
      const prev = savedStepKeys[i - 1] ?? [];
      const curr = savedStepKeys[i] ?? [];
      for (const key of prev) {
        expect(curr, "checkpoints never regress settled steps").toContain(key);
      }
    }
  });

  it("rejects non-JSON writes and nested root-only options, preserves cancellation over yields, and closes chunk streams on scope shutdown", async () => {
    const badWriteStep = Step.create<null, string>({
      execute: async (_input, ctx) => {
        ctx.write(() => 1);
        return "unreachable";
      },
      input: null,
      name: "bad-write",
    });
    await expect(badWriteStep.run()).rejects.toThrow("not JSON-serializable");
    expect(
      badWriteStep.state.steps["bad-write"]?.status,
      "step failure recorded for NonSerializableValueError"
    ).toBe("failed");
    await badWriteStep.dispose();

    const parent = Step.create<null, null>({
      execute: async () => null,
      input: null,
      name: "parent",
      now: () => 100,
    });
    expect(() =>
      parent.fork({
        execute: async () => null,
        input: null,
        name: "child-now",
        now: () => 200,
      })
    ).toThrow("root-scoped");
    expect(() =>
      parent.fork({
        channelHistoryCapacity: 5,
        execute: async () => null,
        input: null,
        name: "child-cap",
      })
    ).toThrow("root-scoped");
    await parent.dispose();

    let stepCapacitySeen: number | undefined;
    const stepCapHandler = workflowHandler(
      () =>
        Step.create<null, string>({
          channelHistoryCapacity: 3,
          execute: async () => "ok",
          input: null,
          name: "explicit-step-cap",
        }),
      {
        onStart: (_runId, wf) => {
          stepCapacitySeen = wf.root.channels.historyCapacity;
        },
      }
    );
    await Effect.runPromise(stepCapHandler(makeRunContext()));
    expect(stepCapacitySeen, "factory step explicit capacity preserved").toBe(
      3
    );

    let wfCapacitySeen: number | undefined;
    const wfCapHandler = workflowHandler(
      () =>
        Workflow.create<null, string>({
          channelHistoryCapacity: 4,
          execute: async () => "ok",
          input: null,
          name: "explicit-wf-cap",
        }),
      {
        onStart: (_runId, wf) => {
          wfCapacitySeen = wf.root.channels.historyCapacity;
        },
      }
    );
    await Effect.runPromise(wfCapHandler(makeRunContext()));
    expect(wfCapacitySeen, "workflow root explicit capacity preserved").toBe(4);

    let clock = 0;
    const abortController = new AbortController();
    const yieldAbortHandler = workflowHandler(
      () =>
        Workflow.create<null, string>({
          execute: async (_input, ctx) => {
            await ctx.invoke(
              Step.create<null, string>({
                execute: async () => {
                  clock += 50;
                  return "a";
                },
                input: null,
                name: "a",
              }),
              null
            );
            await ctx.invoke(
              Step.create<null, string>({
                execute: async () => "b",
                input: null,
                name: "b",
              }),
              null
            );
            return "done";
          },
          input: null,
          name: "yield-then-abort",
        }),
      {
        checkpointMode: "streaming",
        now: () => clock,
        turnBudgetMs: 10,
      }
    );
    const yieldAbortCtx = makeRunContext({
      saveCheckpoint: () =>
        Effect.sync(() => {
          abortController.abort("cancelled-during-finish");
        }),
      signal: abortController.signal,
    });
    const yieldAbortExit = await Effect.runPromiseExit(
      yieldAbortHandler(yieldAbortCtx)
    );
    expect(
      Exit.isFailure(yieldAbortExit),
      "aborted during finish fails instead of yielding"
    ).toBe(true);

    const closingStep = Step.create<null, null>({
      execute: async () => null,
      input: null,
      name: "closing-chunks",
    });
    const { channels } = closingStep;
    const closedStreamPromise = closingStep.dispose().then(async () => {
      const stream = channels.chunksFor(closingStep.id);
      const reader = stream.getReader();
      return reader.read();
    });
    expect(
      (await closedStreamPromise).done,
      "chunksFor closes on disposal"
    ).toBe(true);

    const cancelYieldWf = Workflow.create<null, string>({
      execute: async (_input, ctx) => {
        await ctx.invoke(
          Step.create<null, string>({
            execute: async () => "step-a",
            input: null,
            name: "a",
          }),
          null
        );
        await new Promise((resolve) => setTimeout(resolve, 10));
        await ctx.invoke(
          Step.create<null, string>({
            execute: async () => "step-b",
            input: null,
            name: "b",
          }),
          null
        );
        return "done";
      },
      input: null,
      name: "cancel-vs-yield",
    });
    cancelYieldWf.root.executable.setTurnHooks({
      afterStep: () => Effect.void,
      beforeStep: (path) =>
        path.includes("b")
          ? Effect.fail(new TurnYieldSignal(path))
          : Effect.void,
      shouldYield: () => false,
    });
    const running = cancelYieldWf.run().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 2));
    await cancelYieldWf.cancel("operator-cancelled");
    await running;
    expect(
      cancelYieldWf.status,
      "cancelled workflow stays cancelled after late TurnYieldSignal"
    ).toBe("cancelled");
    expect(cancelYieldWf.state.status).toBe("cancelled");
    await cancelYieldWf.dispose();
  });
});
