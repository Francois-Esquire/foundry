import type { JsonValue } from "@foundry/lib/json";
import { StoreError } from "@foundry/queue";
import {
  ChannelEventSchema,
  type ChannelMessage,
  SuspensionStateSchema,
} from "@foundry/workflows/channels";
import {
  restoreWorkflow,
  runResultOf,
  workflowHandler,
} from "@foundry/workflows/queue-handler";
import { StepSnapshotSchema } from "@foundry/workflows/snapshot";
import { Step, type StepSpec } from "@foundry/workflows/step";
import type { RetryPolicy } from "@foundry/workflows/types";
import { Workflow } from "@foundry/workflows/workflow";
import { Deferred, Duration, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import { chunkTrail, collect, eventsOf, read, tick } from "../helpers/messages";
import { hosted, jobIn, queueStores, until } from "../helpers/queue";
import { makeRunContext } from "../helpers/run-context";
import { loose } from "../helpers/steps";

const memory = async () => {
  const [entry] = queueStores;
  if (entry === undefined) {
    throw new Error("no memory store");
  }
  return await entry[1]();
};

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

    const parsedStep = StepSnapshotSchema.parse({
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
    expect(
      parsedStep.suspension,
      "all SuspensionState fields preserved"
    ).toEqual({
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
        const draining = yield* Effect.forkChild(queue.drain(10));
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

describe("signal propagation and bounded stream buffering", () => {
  it("propagates RunContext.signal aborts to in-flight, pre-aborted, and composed children", async () => {
    const inflightController = new AbortController();
    let stepSignalAborted = false;
    const inflightHandler = workflowHandler(() =>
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
            queueMicrotask(() => inflightController.abort("worker-timeout"));
          }),
        input: null,
        name: "inflight",
      })
    );
    const inflightExit = await Effect.runPromiseExit(
      inflightHandler(makeRunContext({ signal: inflightController.signal }))
    );
    expect(stepSignalAborted, "in-flight step signal aborted").toBe(true);
    expect(Exit.isFailure(inflightExit), "in-flight turn fails").toBe(true);

    const preAborted = new AbortController();
    preAborted.abort("already-cancelled");
    let preAbortedRan = false;
    const preAbortedExit = await Effect.runPromiseExit(
      workflowHandler(() =>
        Step.create<null, string>({
          execute: async () => {
            preAbortedRan = true;
            return "should-not-run";
          },
          input: null,
          name: "never",
        })
      )(makeRunContext({ signal: preAborted.signal }))
    );
    expect(preAbortedRan, "pre-aborted step never executes").toBe(false);
    expect(Exit.isFailure(preAbortedExit), "pre-aborted turn fails").toBe(true);

    const invokeController = new AbortController();
    let invokedAborted = false;
    const invokeExit = await Effect.runPromiseExit(
      workflowHandler(() =>
        Step.create<null, string>({
          execute: async (_input, ctx) =>
            await ctx.invoke(
              Step.create<null, string>({
                execute: (_childInput, childCtx) =>
                  new Promise<string>((resolve) => {
                    childCtx.signal.addEventListener(
                      "abort",
                      () => {
                        invokedAborted = childCtx.signal.aborted;
                        resolve("aborted");
                      },
                      { once: true }
                    );
                    queueMicrotask(() => invokeController.abort("host-cancel"));
                  }),
                input: null,
                name: "invoked-child",
              }),
              null
            ),
          input: null,
          name: "invoke-parent",
        })
      )(makeRunContext({ signal: invokeController.signal }))
    );
    expect(invokedAborted, "invoked child signal aborted").toBe(true);
    expect(Exit.isFailure(invokeExit), "invoke turn fails").toBe(true);

    const parController = new AbortController();
    let parallelAborted = false;
    const parExit = await Effect.runPromiseExit(
      workflowHandler(() =>
        Step.create<null, Record<string, unknown>>({
          execute: async (_input, ctx) =>
            await ctx.parallel({
              arm: {
                input: null,
                step: Step.create<unknown, unknown>({
                  execute: (_armInput, armCtx) =>
                    new Promise<string>((resolve) => {
                      armCtx.signal.addEventListener(
                        "abort",
                        () => {
                          parallelAborted = armCtx.signal.aborted;
                          resolve("aborted");
                        },
                        { once: true }
                      );
                      queueMicrotask(() => parController.abort("par-cancel"));
                    }),
                  input: null,
                  name: "par-arm",
                }),
              },
            }),
          input: null,
          name: "par-parent",
        })
      )(makeRunContext({ signal: parController.signal }))
    );
    expect(parallelAborted, "parallel arm signal aborted").toBe(true);
    expect(Exit.isFailure(parExit), "parallel turn fails").toBe(true);

    const seqController = new AbortController();
    let sequenceAborted = false;
    const seqExit = await Effect.runPromiseExit(
      workflowHandler(() =>
        Step.create<null, string>({
          execute: async (_input, ctx) =>
            await ctx.sequence<string>(
              [
                Step.create<unknown, unknown>({
                  execute: (_seqInput, seqCtx) =>
                    new Promise<string>((resolve) => {
                      seqCtx.signal.addEventListener(
                        "abort",
                        () => {
                          sequenceAborted = seqCtx.signal.aborted;
                          resolve("aborted");
                        },
                        { once: true }
                      );
                      queueMicrotask(() => seqController.abort("seq-cancel"));
                    }),
                  input: null,
                  name: "seq-step",
                }),
              ],
              null
            ),
          input: null,
          name: "seq-parent",
        })
      )(makeRunContext({ signal: seqController.signal }))
    );
    expect(sequenceAborted, "sequence child signal aborted").toBe(true);
    expect(Exit.isFailure(seqExit), "sequence turn fails").toBe(true);
  });

  it("defaults workflowHandler channelHistoryCapacity to 0, bounds replay when configured, and closes chunksFor on dispose", async () => {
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

    expect(await readLate(undefined), "default history capacity is 0").toBe(0);
    expect(await readLate(2), "bounded history retains last 2 messages").toBe(
      2
    );

    const wf = Workflow.create<null, string>({
      execute: async () => "ok",
      input: null,
      name: "chunks-scope",
    });
    const stream = wf.root.channels.chunksFor("step-a");
    await wf.dispose();
    const next = await stream.getReader().read();
    expect(next.done, "chunksFor closes when workflow disposes").toBe(true);
  });
});

describe("checkpoint failures and retry bounds", () => {
  it.each(["sync", "streaming"] as const)(
    "surfaces saveCheckpoint StoreError in %s mode instead of swallowing it",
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
      expect(Exit.isFailure(exit), `${checkpointMode} failure surfaced`).toBe(
        true
      );
    }
  );

  it("never retries or lets try/catch swallow a CheckpointFailure, and aborts race siblings and streaming steps", async () => {
    let parentAttempts = 0;
    let childAttempts = 0;
    let swallowed = false;
    const retryExit = await Effect.runPromiseExit(
      workflowHandler(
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
      )(
        makeRunContext({
          saveCheckpoint: () =>
            Effect.fail(new StoreError({ cause: new Error("storage down") })),
        })
      )
    );
    expect(Exit.isFailure(retryExit), "retrying parent still fails").toBe(true);
    expect(parentAttempts, "parent not retried").toBe(1);
    expect(childAttempts, "child ran once").toBe(1);
    expect(
      swallowed,
      "user catch ran but did not mask checkpoint failure"
    ).toBe(true);

    let siblingAborted = false;
    const raceExit = await Effect.runPromiseExit(
      workflowHandler(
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
      )(
        makeRunContext({
          saveCheckpoint: () =>
            Effect.fail(new StoreError({ cause: new Error("storage down") })),
        })
      )
    );
    expect(Exit.isFailure(raceExit), "race fails on checkpoint failure").toBe(
      true
    );
    expect(siblingAborted, "race sibling aborted").toBe(true);

    let step2Aborted = false;
    let step3Executed = false;
    let step2Started!: () => void;
    const step2Entered = new Promise<void>((resolve) => {
      step2Started = resolve;
    });
    const streamExit = await Effect.runPromiseExit(
      workflowHandler(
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
      )(
        makeRunContext({
          saveCheckpoint: () =>
            Effect.promise(() => step2Entered).pipe(
              Effect.andThen(
                Effect.fail(
                  new StoreError({ cause: new Error("write failed") })
                )
              )
            ),
        })
      )
    );
    expect(Exit.isFailure(streamExit), "streaming fail-fast fails").toBe(true);
    expect(step2Aborted, "in-flight step aborted on save failure").toBe(true);
    expect(step3Executed, "subsequent step never started").toBe(false);
  });

  it("caps BackoffStrategy.max delays and enforces RetryPolicy.maxElapsed including attempt 1 duration", async () => {
    const driveRetries = (policy: RetryPolicy) =>
      Effect.runPromise(
        Effect.gen(function* () {
          let attempts = 0;
          const attemptTimes: number[] = [];
          const clock = yield* TestClock.testClockWith((value) =>
            Effect.succeed(value)
          );
          const step = Step.create<void, string>({
            config: { retry: policy },
            execute: () => {
              attempts += 1;
              attemptTimes.push(clock.currentTimeMillisUnsafe());
              return Promise.reject(new Error(`attempt-${attempts}`));
            },
            input: undefined,
            name: "retry-bounds",
          });
          const fiber = yield* Effect.forkChild(
            step.executable
              .drive(
                { channels: step.channels, composer: step.composer },
                loose(step),
                { stepMode: true }
              )
              .pipe(Effect.result)
          );
          for (let round = 0; round < 10_000; round += 1) {
            yield* Effect.promise(() => tick());
            if (fiber.pollUnsafe() !== undefined) {
              break;
            }
            yield* TestClock.adjust(Duration.millis(1));
          }
          yield* Fiber.await(fiber);
          yield* Effect.promise(() => step.dispose());
          return {
            attempts,
            delays: attemptTimes
              .slice(1)
              .map((at, index) => at - (attemptTimes[index] ?? at)),
          };
        }).pipe(Effect.provide(TestClock.layer()))
      );

    const exp = await driveRetries({
      backoff: { factor: 2, initial: 100, kind: "exponential", max: 250 },
      maxAttempts: 6,
    });
    expect(exp.delays, "exponential capped at max").toEqual([
      100, 200, 250, 250, 250,
    ]);

    const lin = await driveRetries({
      backoff: { initial: 100, kind: "linear", max: 180, step: 50 },
      maxAttempts: 5,
    });
    expect(lin.delays, "linear capped at max").toEqual([150, 180, 180, 180]);

    const jit = await driveRetries({
      backoff: { initial: 100, kind: "jittered", max: 150 },
      maxAttempts: 8,
    });
    expect(jit.delays, "jittered retry count").toHaveLength(7);
    for (const delay of jit.delays) {
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(150 + 1e-9);
    }

    expect(
      (
        await driveRetries({
          backoff: { delay: 40, kind: "fixed" },
          maxAttempts: 10,
          maxElapsed: 100,
        })
      ).attempts,
      "maxElapsed stops before exceeding budget"
    ).toBe(3);

    expect(
      (
        await driveRetries({
          backoff: { delay: 150, kind: "fixed" },
          maxAttempts: 5,
          maxElapsed: 100,
        })
      ).attempts,
      "first delay exceeding maxElapsed skips retry"
    ).toBe(1);

    expect(
      (
        await driveRetries({
          maxAttempts: 5,
          maxElapsed: 0,
        })
      ).attempts,
      "zero maxElapsed allows only attempt 1"
    ).toBe(1);

    let slowAttempts = 0;
    const slowOutcome = await Effect.runPromise(
      Effect.gen(function* () {
        const attempt1Entered = yield* Deferred.make<void>();
        const releaseAttempt1 = yield* Deferred.make<void>();
        const step = Step.create<void, string>({
          config: { retry: { maxAttempts: 5, maxElapsed: 50 } },
          execute: async () => {
            slowAttempts += 1;
            if (slowAttempts === 1) {
              Effect.runSync(Deferred.succeed(attempt1Entered, undefined));
              await Effect.runPromise(Deferred.await(releaseAttempt1));
            }
            throw new Error(`boom-${slowAttempts}`);
          },
          input: undefined,
          name: "slow-first-attempt",
        });

        const fiber = yield* Effect.forkChild(
          step.executable
            .drive(
              { channels: step.channels, composer: step.composer },
              loose(step),
              { stepMode: true }
            )
            .pipe(Effect.result)
        );
        yield* Deferred.await(attempt1Entered);
        yield* TestClock.adjust(Duration.millis(100));
        yield* Deferred.succeed(releaseAttempt1, undefined);
        const result = yield* Fiber.await(fiber);
        yield* Effect.promise(() => step.dispose());
        return result;
      }).pipe(Effect.provide(TestClock.layer()))
    );
    expect(Exit.isSuccess(slowOutcome), "slow-first-attempt settled").toBe(
      true
    );
    expect(slowAttempts, "attempt 1 duration counted against maxElapsed").toBe(
      1
    );
  });

  it("preserves immediate source errors tagged TimeoutError while mapping true deadline expiry", async () => {
    const upstream = Object.assign(new Error("upstream timeout"), {
      _tag: "TimeoutError",
    });
    const seenByRetry: unknown[] = [];
    const failing = Step.create<null, string>({
      config: {
        retry: {
          maxAttempts: 2,
          shouldRetry: (error) => {
            seenByRetry.push(error);
            return false;
          },
        },
        timeout: "10s",
      },
      execute: () => Promise.reject(upstream),
      input: null,
      name: "upstream-timeout",
    });

    let caught: unknown;
    try {
      await failing.run();
    } catch (error) {
      caught = error;
    } finally {
      await failing.dispose();
    }

    expect(caught, "caller receives original error unchanged").toBe(upstream);
    expect(
      seenByRetry[0],
      "retry predicate receives original error unchanged"
    ).toBe(upstream);
    expect(seenByRetry).toHaveLength(1);

    const expired = await Effect.runPromise(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const slow = Step.create<null, string>({
          config: { timeout: "10s" },
          execute: () => {
            Effect.runSync(Deferred.succeed(entered, undefined));
            return new Promise(() => undefined);
          },
          input: null,
          name: "slow-step",
        });
        const fiber = yield* Effect.forkChild(
          slow.executable
            .drive(
              { channels: slow.channels, composer: slow.composer },
              loose(slow),
              { stepMode: true }
            )
            .pipe(Effect.result)
        );
        yield* Deferred.await(entered);
        yield* TestClock.adjust(Duration.seconds(10));
        const outcome = yield* Fiber.join(fiber);
        yield* Effect.promise(() => slow.dispose());
        return outcome;
      }).pipe(Effect.provide(TestClock.layer()))
    );

    expect(expired._tag, "true timeout fails").toBe("Failure");
    if (expired._tag === "Failure") {
      expect(expired.failure.message).toBe(
        'Step "slow-step" timed out after 10s'
      );
    }
  });
});
