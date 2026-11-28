import { Effect, Exit } from "effect";
import { describe, expect, test } from "vitest";
import { workflowHandler } from "../queue-handler";
import { MessageLog } from "../slices/channel-log";
import { Channels } from "../slices/channels";
import { Snapshot } from "../slices/snapshot";
import { Step } from "../step";
import { makeRunContext } from "./helpers/run-context";

describe("RunContext.signal propagation", () => {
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

  test("aborting context.signal immediately aborts ctx.signal inside composer-invoked children", async () => {
    const controller = new AbortController();
    let invokedAborted = false;
    let parallelAborted = false;
    let sequenceAborted = false;

    const invokeHandler = workflowHandler(() =>
      Step.create<null, string>({
        execute: async (_input, ctx) => {
          const child = Step.create<null, string>({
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
                queueMicrotask(() => controller.abort("host-cancel"));
              }),
            input: null,
            name: "invoked-child",
          });
          return await ctx.invoke(child, null);
        },
        input: null,
        name: "invoke-parent",
      })
    );

    const invokeExit = await Effect.runPromiseExit(
      invokeHandler(makeRunContext({ signal: controller.signal }))
    );
    expect(invokedAborted).toBe(true);
    expect(Exit.isFailure(invokeExit)).toBe(true);

    const parController = new AbortController();
    const parHandler = workflowHandler(() =>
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
    );

    const parExit = await Effect.runPromiseExit(
      parHandler(makeRunContext({ signal: parController.signal }))
    );
    expect(parallelAborted).toBe(true);
    expect(Exit.isFailure(parExit)).toBe(true);

    const seqController = new AbortController();
    const seqHandler = workflowHandler(() =>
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
    );

    const seqExit = await Effect.runPromiseExit(
      seqHandler(makeRunContext({ signal: seqController.signal }))
    );
    expect(sequenceAborted).toBe(true);
    expect(Exit.isFailure(seqExit)).toBe(true);
  });
});

describe("Bounded stream buffering & scoped chunksFor", () => {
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
