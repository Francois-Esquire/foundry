import { tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createMemoryAuthorization } from "../../authorization/authorization";
import { createDriverSession } from "../../harness/driver-session";
import { createEventQueue } from "../../harness/event-queue";
import { applyPartPolicy } from "../../harness/part-policy";
import { SessionHarness } from "../../harness/session-harness";
import { transformStream } from "../../harness/stream-transform";
import type { SessionPart } from "../../schema";
import { MemorySessionStore } from "../../store/memory";
import { createPermissiveAuthorization } from "../helpers/authorizer";
import {
  createScriptedMockModel,
  textStreamResult,
  toolCallStreamResult,
} from "../helpers/mock-language-model";
import { textDelta } from "../helpers/stream-parts";

describe("Deliverable 3: Streaming cancellation, backpressure, checkpointing, budget yield, and part policy", () => {
  it("supports return() cancellation and maxBuffer backpressure in createEventQueue", async () => {
    const onCancel = vi.fn();
    const queue = createEventQueue<number>({ maxBuffer: 2, onCancel });

    expect(await queue.enqueue(1)).toBe(true);
    expect(await queue.enqueue(2)).toBe(true);
    let thirdAccepted: boolean | undefined;
    const third = queue.enqueue(3).then((ok) => {
      thirdAccepted = ok;
      return ok;
    });
    await Promise.resolve();
    expect(thirdAccepted).toBeUndefined();

    const iter = queue.iterator();
    expect(await iter.next()).toEqual({ done: false, value: 1 });
    expect(await third).toBe(true);

    expect(await iter.return?.()).toEqual({ done: true, value: undefined });
    expect(onCancel).toHaveBeenCalledOnce();
    expect(queue.cancelled).toBe(true);
    expect(await queue.enqueue(5)).toBe(false);
  });

  it("delivers all events with zero drops under maxBuffer: 1 and completes generate() without deadlock", async () => {
    const source: AsyncIterable<
      | ReturnType<typeof textDelta>
      | {
          input: { q: string };
          toolCallId: string;
          toolName: string;
          type: "tool-call";
        }
    > = {
      async *[Symbol.asyncIterator]() {
        for (let i = 1; i <= 5; i += 1) {
          yield textDelta(`d${i}`);
        }
        yield {
          input: { q: "keep" },
          toolCallId: "tc-1",
          toolName: "lookup",
          type: "tool-call",
        };
      },
    };

    const stream = transformStream(source, { maxBuffer: 1 });
    const received: string[] = [];
    for await (const event of stream) {
      await Promise.resolve();
      if (event.type === "text-delta") {
        received.push(event.delta);
      } else if (event.type === "tool-call") {
        received.push(`tool:${event.name}`);
      }
    }
    expect(received).toEqual(["d1", "d2", "d3", "d4", "d5", "tool:lookup"]);
    expect((await stream.message).status).toBe("complete");

    const store = new MemorySessionStore();
    const harness = new SessionHarness({
      maxBuffer: 1,
      model: createScriptedMockModel({
        stream: [textStreamResult("backpressured-generate")],
      }),
      sessionId: "s-gen-maxbuf",
      store,
    });
    const generated = await harness.generate("hello");
    expect(generated.status).toBe("complete");
    expect(generated.parts).toContainEqual({
      text: "backpressured-generate",
      type: "text",
    });

    const driverSession = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        maxBuffer: 1,
        model: { harness: "bp", id: "model" },
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "scheduled",
          unresolved: "deny",
        },
        sessionId: "s-driver-maxbuf",
        store: new MemorySessionStore(),
      },
      {
        capabilities: { detach: true, interruption: true, steering: false },
        id: "bp",
        async run() {
          return {
            async *[Symbol.asyncIterator]() {
              for (let i = 1; i <= 5; i += 1) {
                yield textDelta(`p${i}`);
              }
            },
          };
        },
      }
    );
    const driverReply = await driverSession.generate("go");
    expect(driverReply.status).toBe("complete");
    expect(driverReply.parts).toContainEqual({
      text: "p1p2p3p4p5",
      type: "text",
    });
  });

  it("stops upstream iterator cleanly when consumer breaks out of transformStream even if second next() never resolves", async () => {
    let upstreamClosed = false;
    let secondNextStarted!: () => void;
    const waitingOnSecondNext = new Promise<void>((resolve) => {
      secondNextStarted = resolve;
    });
    const onCancel = vi.fn();
    const source: AsyncIterable<ReturnType<typeof textDelta>> = {
      [Symbol.asyncIterator]() {
        let count = 0;
        return {
          next() {
            count += 1;
            if (count === 1) {
              return Promise.resolve({ done: false, value: textDelta("a") });
            }
            secondNextStarted();
            return new Promise(() => undefined);
          },
          return() {
            upstreamClosed = true;
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };

    const stream = transformStream(source, { onCancel });
    const iter = stream[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.done).toBe(false);
    await waitingOnSecondNext;
    await iter.return?.();
    expect(onCancel).toHaveBeenCalledOnce();
    expect(upstreamClosed).toBe(true);
    expect((await stream.message).status).toBe("error");
  });

  it("checkpoints each step in place, yields on turnBudgetMs, and applies redactToolPart + externalizePart", async () => {
    const store = new MemorySessionStore();
    let now = 1000;
    const clock = () => now;
    const externalized: { bytes: number; sessionId: string }[] = [];

    const echo = tool({
      description: "echo",
      execute: async () => {
        now += 500;
        return { payload: "x".repeat(400), secret: "sk-live-secret" };
      },
      inputSchema: z.object({ q: z.string() }),
    });

    const model = createScriptedMockModel({
      stream: [
        toolCallStreamResult(
          "call-1",
          "echo",
          { q: "step1" },
          {
            inputTokens: {
              cacheRead: 0,
              cacheWrite: 0,
              noCache: 11,
              total: 11,
            },
            outputTokens: { reasoning: 0, text: 7, total: 7 },
          }
        ),
        toolCallStreamResult("call-2", "echo", { q: "step2" }),
        textStreamResult("never reached due to budget"),
      ],
    });

    const harness = new SessionHarness({
      authorization: await createPermissiveAuthorization(),
      checkpointSteps: true,
      clock,
      externalizePart: ({ byteLength, part, sessionId }) => {
        externalized.push({ bytes: byteLength, sessionId });
        return part.type === "tool_result"
          ? {
              output: { artifactRef: "blob://part-1", bytes: byteLength },
              toolCallId: part.toolCallId,
              type: "tool_result",
            }
          : part;
      },
      maxPartBytes: 350,
      model,
      redactToolPart: (part) => {
        if (
          part.type === "tool_result" &&
          typeof part.output === "object" &&
          part.output !== null &&
          "secret" in part.output
        ) {
          return {
            ...part,
            output: {
              ...(part.output as Record<string, unknown>),
              secret: "[redacted]",
            },
          };
        }
        return part;
      },
      sessionId: "s-step",
      store,
      tools: { echo },
      turnBudgetMs: 400,
    });

    const turn = harness.stream("run");
    const message = await turn.message;
    const outcome = await turn.outcome;

    expect(outcome).toBe("yielded");
    expect(message.status).toBe("complete");
    expect(await turn.usage).toMatchObject({
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
    });
    expect(message.metadata?.usage).toMatchObject({
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
    });
    expect(model.doStreamCalls).toHaveLength(1);
    expect(externalized).toHaveLength(1);
    expect(externalized[0]?.sessionId).toBe("s-step");

    const stored = await store.listMessages("s-step");
    const assistants = stored.filter((m) => m.role === "assistant");
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.id).toBe(message.id);
    expect(JSON.stringify(stored)).not.toContain("sk-live-secret");
    expect(JSON.stringify(stored)).toContain("blob://part-1");
  });

  it("truncates oversized parts safely when maxPartBytes is set without externalizePart", async () => {
    const store = new MemorySessionStore();
    const big = tool({
      description: "big",
      execute: async () => "z".repeat(2000),
      inputSchema: z.object({}),
    });
    const harness = new SessionHarness({
      authorization: await createPermissiveAuthorization(),
      maxPartBytes: 300,
      model: createScriptedMockModel({
        stream: [
          toolCallStreamResult("c1", "big", {}),
          textStreamResult("done"),
        ],
      }),
      sessionId: "s-trunc",
      store,
      tools: { big },
    });

    const reply = await harness.generate("go");
    const resultPart = reply.parts.find(
      (part): part is Extract<SessionPart, { type: "tool_result" }> =>
        part.type === "tool_result"
    );
    expect(resultPart?.output).toEqual(
      expect.objectContaining({ truncated: true })
    );
  });

  it("redacts preliminary tool results and tool approval request inputs, and enforces final serialized maxPartBytes", async () => {
    const encoder = new TextEncoder();
    const emitted: unknown[] = [];
    const redactToolPart = (
      part: Extract<SessionPart, { type: "tool_call" | "tool_result" }>
    ) => {
      if (part.type === "tool_call") {
        return {
          ...part,
          input: JSON.parse(
            JSON.stringify(part.input).replaceAll("sk-secret", "[redacted]")
          ),
        };
      }
      return {
        ...part,
        output: JSON.parse(
          JSON.stringify(part.output).replaceAll("sk-secret", "[redacted]")
        ),
      };
    };

    const stream = transformStream(
      {
        async *[Symbol.asyncIterator]() {
          yield {
            approvalId: "ap-1",
            capability: { kind: "tool.call", source: "declared", tool: "run" },
            toolCall: {
              input: { token: "sk-secret" },
              toolCallId: "tc-ap",
              toolName: "run",
              type: "tool-call",
            },
            type: "tool-approval-request",
          };
          yield {
            input: {},
            output: { partial: "sk-secret" },
            preliminary: true,
            toolCallId: "tc-pre",
            toolName: "run",
            type: "tool-result",
          };
        },
      },
      { partPolicy: { redactToolPart } }
    );
    for await (const event of stream) {
      emitted.push(event);
    }
    const msg = await stream.message;
    expect(JSON.stringify(emitted)).not.toContain("sk-secret");
    expect(JSON.stringify(msg)).not.toContain("sk-secret");
    expect(emitted).toContainEqual(
      expect.objectContaining({
        input: { token: "[redacted]" },
        type: "tool-approval-request",
      })
    );
    expect(emitted).toContainEqual(
      expect.objectContaining({
        output: { partial: "[redacted]" },
        preliminary: true,
        type: "tool-result",
      })
    );

    const quoteHeavy = await applyPartPolicy(
      { text: '"'.repeat(40), type: "text" },
      "s-bytes",
      { maxPartBytes: 64 }
    );
    expect(
      encoder.encode(JSON.stringify(quoteHeavy)).byteLength
    ).toBeLessThanOrEqual(64);

    await expect(
      applyPartPolicy({ text: "x".repeat(200), type: "text" }, "s-bytes", {
        externalizePart: ({ part }) => part,
        maxPartBytes: 64,
      })
    ).rejects.toThrow(RangeError);

    await expect(
      applyPartPolicy(
        {
          output: "z".repeat(200),
          toolCallId: "very-long-tool-call-id",
          type: "tool_result",
        },
        "s-bytes",
        { maxPartBytes: 64 }
      )
    ).rejects.toThrow(RangeError);
  });
});
