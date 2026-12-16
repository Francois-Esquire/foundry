import {
  type SessionEvent,
  SessionHarness,
  type SessionMessage,
  type SessionPart,
} from "@foundry/agents";
import { createMemoryAuthorization } from "@foundry/agents/authorization";
import {
  createDriverSession,
  createEventQueue,
  type StreamPart,
  transformStream,
} from "@foundry/agents/harness";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import {
  APICallError,
  Output,
  registerTelemetry,
  simulateReadableStream,
  stepCountIs,
  type Telemetry,
  tool,
} from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createPermissiveAuthorization } from "./helpers/authorizer";
import {
  createScriptedMockModel,
  textStreamResult,
  toolCallStreamResult,
} from "./helpers/mock-language-model";
import { recordingStore } from "./helpers/recording-store";
import {
  finish,
  reasoningDelta,
  textDelta,
  toolCall,
  toolResult,
  usage,
} from "./helpers/stream-parts";

async function drain(stream: AsyncIterable<SessionEvent>) {
  const events: SessionEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

function from(parts: StreamPart[]): AsyncIterable<StreamPart> {
  return (async function* () {
    await Promise.resolve();
    yield* parts;
  })();
}

describe("a driver's stream, transformed into a turn", () => {
  it("assembles parts, settles finals, and reports outcomes for every kind of chunk", async () => {
    const flat = usage({ inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    const capability = {
      kind: "mcp.tool",
      serverId: "s",
      tool: "danger",
    } as const;
    const activity = {
      agentId: "agent-1",
      harness: "codex",
      id: "activity-1",
      kind: "subagent" as const,
      lifetime: "session" as const,
      revision: 1,
      sessionId: "s1",
      status: "running" as const,
      title: "Child",
    };
    const provenance = {
      effectLocation: "host" as const,
      invocationId: "w:s:call-1",
      source: "mcp" as const,
    };
    async function* failingAfter(part: StreamPart): AsyncGenerator<StreamPart> {
      await Promise.resolve();
      yield part;
      throw new Error("stream boom");
    }
    const cases: {
      label: string;
      source: AsyncIterable<StreamPart>;
      commit?: (m: SessionMessage) => Promise<SessionMessage>;
      parts: unknown[];
      status: string;
      outcome: string;
      events: string[];
      usage?: object;
    }[] = [
      {
        events: [
          "reasoning-delta",
          "text-delta",
          "text-delta",
          "harness-activity",
          "text-delta",
          "finish",
        ],
        label: "reasoning, text, and an activity update",
        outcome: "complete",
        parts: [
          { text: "thinking", type: "reasoning" },
          { text: "a b c", type: "text" },
        ],
        source: from([
          reasoningDelta("thinking"),
          textDelta("a "),
          { id: "reasoning-1", type: "reasoning-end" },
          textDelta("b "),
          { event: activity, type: "harness-activity" },
          textDelta("c"),
          { id: "text-1", type: "text-end" },
          textDelta(""),
          finish(
            usage({
              cacheReadTokens: 80,
              cacheWriteTokens: 20,
              inputTokens: 100,
              outputTokens: 10,
              reasoningTokens: 4,
            })
          ),
        ]),
        status: "complete",
        usage: {
          cachedInputTokens: 80,
          cacheWriteTokens: 20,
          inputTokens: 100,
          outputTokens: 10,
          reasoningTokens: 4,
          totalTokens: 110,
        },
      },
      {
        events: [
          "text-delta",
          "tool-call",
          "tool-result",
          "tool-result",
          "text-delta",
          "tool-call",
          "tool-result",
          "text-delta",
          "finish",
        ],
        label: "tools that report progress and fail",
        outcome: "complete",
        parts: [
          { text: "before", type: "text" },
          {
            input: { q: "x" },
            name: "search",
            provenance,
            toolCallId: "call-1",
            type: "tool_call",
          },
          {
            output: { hits: 2 },
            status: "complete",
            toolCallId: "call-1",
            type: "tool_result",
          },
          { text: "middle", type: "text" },
          { input: {}, name: "fetch", toolCallId: "call-2", type: "tool_call" },
          {
            isError: true,
            output: "fetch failed",
            status: "failed",
            toolCallId: "call-2",
            type: "tool_result",
          },
          { text: "after", type: "text" },
        ],
        source: from([
          textDelta("before"),
          { ...toolCall("call-1", "search", { q: "x" }), provenance },
          toolResult("call-1", { partial: true }, true),
          toolResult("call-1", { hits: 2 }),
          textDelta("middle"),
          toolCall("call-2", "fetch", {}),
          {
            error: "fetch failed",
            input: {},
            toolCallId: "call-2",
            toolName: "fetch",
            type: "tool-error",
          },
          textDelta("after"),
          finish(flat),
        ]),
        status: "complete",
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      },
      {
        events: ["tool-approval-request", "tool-approval-request", "finish"],
        label: "a model approval and a driver approval",
        outcome: "awaiting-approval",
        parts: [
          {
            approvalId: "appr-1",
            capability,
            input: { x: 1 },
            name: "danger",
            signature: "sig",
            toolCallId: "call-1",
            type: "tool_approval_request",
          },
        ],
        source: from([
          {
            agentGeneration: 2,
            agentId: "agent-1",
            approvalId: "appr-1",
            capability,
            signature: "sig",
            toolCall: toolCall("call-1", "danger", { x: 1 }),
            type: "tool-approval-request",
          },
          {
            approvalId: "appr-2",
            capability,
            input: "fields: command",
            toolCallId: "call-2",
            toolName: "Bash",
            type: "harness-approval-request",
          },
          finish(flat),
        ]),
        status: "complete",
      },
      {
        events: ["text-delta", "error", "finish"],
        label: "an error chunk the stream survives",
        outcome: "complete",
        parts: [
          { text: "partial", type: "text" },
          { message: "chunk boom", type: "error" },
        ],
        source: from([
          textDelta("partial"),
          { error: new Error("chunk boom"), type: "error" },
          finish(flat),
        ]),
        status: "complete",
      },
      {
        events: ["text-delta", "error"],
        label: "an abort chunk",
        outcome: "complete",
        parts: [
          { text: "partial", type: "text" },
          { message: "Question interrupted.", type: "error" },
        ],
        source: from([
          textDelta("partial"),
          { reason: "Question interrupted.", type: "abort" },
        ]),
        status: "error",
      },
      {
        events: ["tool-call", "tool-result", "error"],
        label: "a tool result with no JSON form",
        outcome: "complete",
        parts: [
          { input: {}, name: "tool", toolCallId: "call-9", type: "tool_call" },
          {
            isError: true,
            output:
              'Tool "tool" (call call-9) returned a value with no JSON form, so the session cannot keep it: value.n has no JSON form: Do not know how to serialize a BigInt',
            status: "failed",
            toolCallId: "call-9",
            type: "tool_result",
          },
          {
            message:
              'Tool "tool" (call call-9) returned a value with no JSON form, so the session cannot keep it: value.n has no JSON form: Do not know how to serialize a BigInt',
            type: "error",
          },
        ],
        source: from([
          toolCall("call-9", "tool", {}),
          toolResult("call-9", { n: 1n }),
          finish(flat),
        ]),
        status: "error",
      },
      {
        events: ["error"],
        label: "an abort chunk with no reason",
        outcome: "complete",
        parts: [{ message: "Harness turn interrupted.", type: "error" }],
        source: from([{ type: "abort" }]),
        status: "error",
      },
      {
        events: ["error"],
        label: "an approval with no registered capability",
        outcome: "complete",
        parts: [
          {
            message:
              'Approval request for "unknown" carries no registered capability.',
            type: "error",
          },
        ],
        source: from([
          {
            approvalId: "appr-1",
            toolCall: toolCall("call-1", "unknown", {}),
            type: "tool-approval-request",
          },
        ]),
        status: "error",
      },
      {
        commit: () => Promise.reject(new Error("db down")),
        events: ["text-delta", "error", "error"],
        label: "a stream that throws, then a commit that fails",
        outcome: "failed",
        parts: [
          { text: "partial", type: "text" },
          { message: "stream boom", type: "error" },
          {
            message: "The session could not keep the turn's reply: db down",
            type: "error",
          },
        ],
        source: failingAfter(textDelta("partial")),
        status: "error",
      },
      {
        events: ["error"],
        label: "a thrown value that is no error",
        outcome: "complete",
        parts: [{ message: '{"code":7}', type: "error" }],
        source: (async function* (): AsyncGenerator<StreamPart> {
          await Promise.resolve();
          yield* [];
          // biome-ignore lint/style/useThrowOnlyError: a driver may throw a value that is no Error.
          throw { code: 7 };
        })(),
        status: "error",
      },
      {
        events: ["error"],
        label: "a thrown value with no JSON form",
        outcome: "complete",
        parts: [{ message: "[object Object]", type: "error" }],
        source: (async function* (): AsyncGenerator<StreamPart> {
          await Promise.resolve();
          yield* [];
          const cyclic: Record<string, unknown> = {};
          cyclic.self = cyclic;
          throw cyclic;
        })(),
        status: "error",
      },
    ];
    for (const item of cases) {
      const seenErrors: string[] = [];
      const turn = transformStream(item.source, {
        ...(item.commit ? { commit: item.commit } : {}),
        handlers: {
          onApprovalRequest: () => undefined,
          onError: (error) => seenErrors.push(error.message),
          onFinish: () => undefined,
          onHarnessActivity: () => undefined,
          onReasoning: () => undefined,
          onToolCall: () => undefined,
          onToolResult: () => undefined,
        },
        model: { harness: "native", id: "opus-x", provider: "gateway" },
        sessionId: "s",
      });
      const events = await drain(turn);
      const message = await turn.message;
      expect(
        events.map((e) => e.type),
        `${item.label}: events`
      ).toEqual(item.events);
      expect(message.parts, `${item.label}: parts`).toEqual(item.parts);
      expect(message.status, `${item.label}: status`).toBe(item.status);
      expect(await turn.outcome, `${item.label}: outcome`).toBe(item.outcome);
      expect(message.metadata?.model, `${item.label}: model`).toEqual({
        id: "opus-x",
        provider: "gateway",
      });
      expect(seenErrors.length, `${item.label}: errors reported`).toBe(
        events.filter((e) => e.type === "error").length
      );
      if (item.usage) {
        expect(await turn.usage, `${item.label}: usage`).toEqual(item.usage);
      }
    }

    const committed = transformStream(
      from([textDelta("hello"), finish(flat)]),
      {
        commit: (message) => Promise.resolve({ ...message, id: "kept-id" }),
        output: Output.text(),
      }
    );
    expect(await committed.text, "finals settle without iterating").toBe(
      "hello"
    );
    expect((await committed.message).id, "commit's message").toBe("kept-id");
    expect(await committed.output, "plain text output").toBe("hello");
    expect(await committed.result, "no SDK result").toBeUndefined();
    const refusedOutput = transformStream(
      from([textDelta("hello"), finish(flat)]),
      {
        commit: () => Promise.reject(new Error("db down")),
        output: Output.text(),
      }
    );
    await expect(
      refusedOutput.output,
      "output refused with the reply"
    ).rejects.toThrow("The session could not keep the turn's reply: db down");
    const failedOutput = transformStream(from([{ type: "abort" }]), {
      output: Output.text(),
    });
    await expect(
      failedOutput.output,
      "output of a failed turn"
    ).rejects.toThrow("Harness turn interrupted.");
    const steps = transformStream(
      from([
        textDelta("Let me look."),
        toolCall("c1", "lookup", {}),
        { request: {}, type: "start-step", warnings: [] },
        textDelta('{"age":3,'),
        textDelta('"name":"Ada"}', "text-2"),
        finish(usage({})),
      ]),
      {
        output: Output.object({
          schema: z.object({ age: z.number(), name: z.string() }),
        }),
      }
    );
    const partials: unknown[] = [];
    for await (const partial of steps.partialOutputStream) {
      partials.push(partial);
    }
    expect(await steps.output, "only the last step parsed").toEqual({
      age: 3,
      name: "Ada",
    });
    expect(partials.at(-1), "partials stream").toEqual({ age: 3, name: "Ada" });
  });
});

describe("streaming backpressure, checkpointing, budget yield, and part policy", () => {
  it("enforces maxBuffer backpressure without drops, handles cancellation, and stops blocked upstreams", async () => {
    const onQueueCancel = vi.fn();
    const queue = createEventQueue<number>({
      maxBuffer: 2,
      onCancel: onQueueCancel,
    });

    expect(await queue.enqueue(1), "slot 1").toBe(true);
    expect(await queue.enqueue(2), "slot 2").toBe(true);
    let thirdAccepted: boolean | undefined;
    const third = queue.enqueue(3).then((ok) => {
      thirdAccepted = ok;
      return ok;
    });
    await Promise.resolve();
    expect(thirdAccepted, "third waits on full buffer").toBeUndefined();

    const iter = queue.iterator();
    expect(await iter.next(), "drains first").toEqual({
      done: false,
      value: 1,
    });
    expect(await third, "third unblocked").toBe(true);
    expect(await iter.return?.(), "return cancels queue").toEqual({
      done: true,
      value: undefined,
    });
    expect(onQueueCancel, "onCancel once").toHaveBeenCalledOnce();
    expect(queue.cancelled, "cancelled flag").toBe(true);
    expect(await queue.enqueue(5), "refuses after cancel").toBe(false);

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
    expect(received, "zero drops at maxBuffer 1").toEqual([
      "d1",
      "d2",
      "d3",
      "d4",
      "d5",
      "tool:lookup",
    ]);
    expect((await stream.message).status, "stream complete").toBe("complete");

    const harness = new SessionHarness({
      maxBuffer: 1,
      model: createScriptedMockModel({
        stream: [textStreamResult("backpressured-generate")],
      }),
      sessionId: "s-gen-maxbuf",
      store: new MemorySessionStore(),
    });
    const generated = await harness.generate("hello");
    expect(generated.status, "harness generate complete").toBe("complete");
    expect(generated.parts, "harness generate text").toContainEqual({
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
    expect(driverReply.status, "driver generate complete").toBe("complete");
    expect(driverReply.parts, "driver generate text").toContainEqual({
      text: "p1p2p3p4p5",
      type: "text",
    });

    let upstreamClosed = false;
    let secondNextStarted!: () => void;
    const waitingOnSecondNext = new Promise<void>((resolve) => {
      secondNextStarted = resolve;
    });
    const onTransformCancel = vi.fn();
    const blockedSource: AsyncIterable<ReturnType<typeof textDelta>> = {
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
    const cancelledStream = transformStream(blockedSource, {
      onCancel: onTransformCancel,
    });
    const cancelledIter = cancelledStream[Symbol.asyncIterator]();
    expect((await cancelledIter.next()).done, "reads first chunk").toBe(false);
    await waitingOnSecondNext;
    await cancelledIter.return?.();
    expect(
      onTransformCancel,
      "transform onCancel called"
    ).toHaveBeenCalledOnce();
    expect(upstreamClosed, "upstream return called").toBe(true);
    expect((await cancelledStream.message).status, "cancelled status").toBe(
      "error"
    );
  });

  it("checkpoints each step in place, yields on turnBudgetMs, and applies redactToolPart, externalizePart, and maxPartBytes", async () => {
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

    const { store: recordedStore, writes } = recordingStore(store);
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
      store: recordedStore,
      tools: { echo },
      turnBudgetMs: 400,
    });

    const turn = harness.stream("run");
    const message = await turn.message;
    const outcome = await turn.outcome;

    const streamingCheckpoints = writes
      .flatMap((write) => write.putMessages ?? [])
      .filter((m) => m.role === "assistant" && m.status === "streaming");
    expect(
      streamingCheckpoints.length,
      "persisted streaming checkpoint row"
    ).toBeGreaterThanOrEqual(1);
    expect(streamingCheckpoints[0]?.id, "checkpoint updated in place").toBe(
      message.id
    );

    expect(outcome, "budget yield outcome").toBe("yielded");
    expect(message.status, "yielded turn complete").toBe("complete");
    expect(await turn.usage, "stream usage").toMatchObject({
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
    });
    expect(message.metadata?.usage, "message usage").toMatchObject({
      inputTokens: 11,
      outputTokens: 7,
      totalTokens: 18,
    });
    expect(model.doStreamCalls, "stopped after step 1").toHaveLength(1);
    expect(externalized, "externalized once").toHaveLength(1);
    expect(externalized[0]?.sessionId, "externalized sessionId").toBe("s-step");

    const persisted = await store.listMessages("s-step");
    const assistants = persisted.filter((m) => m.role === "assistant");
    expect(assistants, "checkpointed in place").toHaveLength(1);
    expect(assistants[0]?.id, "same assistant id").toBe(message.id);
    expect(JSON.stringify(persisted), "secret redacted").not.toContain(
      "sk-live-secret"
    );
    expect(JSON.stringify(persisted), "externalized ref persisted").toContain(
      "blob://part-1"
    );

    const big = tool({
      description: "big",
      execute: async () => "z".repeat(2000),
      inputSchema: z.object({}),
    });
    const truncatedReply = await new SessionHarness({
      authorization: await createPermissiveAuthorization(),
      maxPartBytes: 300,
      model: createScriptedMockModel({
        stream: [
          toolCallStreamResult("c1", "big", {}),
          textStreamResult("done"),
        ],
      }),
      sessionId: "s-trunc",
      store: new MemorySessionStore(),
      tools: { big },
    }).generate("go");
    const resultPart = truncatedReply.parts.find(
      (part): part is Extract<SessionPart, { type: "tool_result" }> =>
        part.type === "tool_result"
    );
    expect(resultPart?.output, "truncated without externalizer").toEqual(
      expect.objectContaining({ truncated: true })
    );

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
        ...(part.output === undefined
          ? {}
          : {
              output: JSON.parse(
                JSON.stringify(part.output).replaceAll(
                  "sk-secret",
                  "[redacted]"
                )
              ),
            }),
        ...(part.reason === undefined
          ? {}
          : { reason: part.reason.replaceAll("sk-secret", "[redacted]") }),
      };
    };
    const redactedStream = transformStream(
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
    for await (const event of redactedStream) {
      emitted.push(event);
    }
    const redactedMsg = await redactedStream.message;
    expect(JSON.stringify(emitted), "emitted redacted").not.toContain(
      "sk-secret"
    );
    expect(JSON.stringify(redactedMsg), "persisted redacted").not.toContain(
      "sk-secret"
    );
    expect(emitted, "approval input redacted").toContainEqual(
      expect.objectContaining({
        input: { token: "[redacted]" },
        type: "tool-approval-request",
      })
    );
    expect(emitted, "preliminary output redacted").toContainEqual(
      expect.objectContaining({
        output: { partial: "[redacted]" },
        preliminary: true,
        type: "tool-result",
      })
    );

    const quoteStream = transformStream(
      {
        async *[Symbol.asyncIterator]() {
          yield textDelta('"'.repeat(40));
        },
      },
      { partPolicy: { maxPartBytes: 64 } }
    );
    await Array.fromAsync(quoteStream);
    const [quotePart] = (await quoteStream.message).parts;
    expect(
      encoder.encode(JSON.stringify(quotePart)).byteLength,
      "quote-heavy JSON stays within maxPartBytes"
    ).toBeLessThanOrEqual(64);

    const unshrinkableStream = transformStream(
      {
        async *[Symbol.asyncIterator]() {
          yield {
            input: {},
            output: "z".repeat(200),
            toolCallId: "very-long-tool-call-id",
            toolName: "big",
            type: "tool-result",
          };
        },
      },
      { partPolicy: { maxPartBytes: 64 } }
    );
    await Array.fromAsync(unshrinkableStream);
    const unshrinkableMsg = await unshrinkableStream.message;
    expect(unshrinkableMsg.status, "unshrinkable part errors").toBe("error");
    expect(unshrinkableMsg.parts, "mentions maxPartBytes").toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining("maxPartBytes"),
        type: "error",
      })
    );
  });

  it("handles automatic approvals, denied tool outputs, approvalMode, and denied truncation", async () => {
    const encoder = new TextEncoder();
    const seenToolResults: unknown[] = [];
    const seenApprovals: unknown[] = [];
    const flatUsage = usage({
      inputTokens: 1,
      outputTokens: 1,
      totalTokens: 2,
    });
    const redactToolPart = (
      part: Extract<SessionPart, { type: "tool_call" | "tool_result" }>
    ) =>
      part.type === "tool_call"
        ? {
            ...part,
            input: JSON.parse(
              JSON.stringify(part.input).replaceAll("sk-secret", "[redacted]")
            ),
          }
        : {
            ...part,
            ...(part.reason === undefined
              ? {}
              : { reason: part.reason.replaceAll("sk-secret", "[redacted]") }),
          };

    const stream = transformStream(
      from([
        toolCall("c-allow", "read", { path: "a.ts" }),
        {
          approvalId: "ap-allow",
          isAutomatic: true,
          toolCall: toolCall("c-allow", "read", { path: "a.ts" }),
          type: "tool-approval-request",
        },
        {
          approvalId: "ap-allow",
          approved: true,
          toolCall: toolCall("c-allow", "read", { path: "a.ts" }),
          type: "tool-approval-response",
        },
        toolResult("c-allow", { ok: true }),
        toolCall("c-deny", "bash", { cmd: "rm -rf /" }),
        {
          approvalId: "ap-deny",
          isAutomatic: true,
          toolCall: toolCall("c-deny", "bash", { cmd: "rm -rf /" }),
          type: "tool-approval-request",
        },
        {
          approvalId: "ap-deny",
          approved: false,
          reason: "blocked by deny restriction sk-secret",
          toolCall: toolCall("c-deny", "bash", { cmd: "rm -rf /" }),
          type: "tool-approval-response",
        },
        { toolCallId: "c-deny", toolName: "bash", type: "tool-output-denied" },
        toolCall("c-bare", "bash", { cmd: "sudo" }),
        { toolCallId: "c-bare", toolName: "bash", type: "tool-output-denied" },
        {
          approvalId: "ap-harness",
          approvalMode: "live",
          capability: { kind: "tool.call", source: "harness", tool: "Bash" },
          input: { token: "sk-secret" },
          toolCallId: "c-harness",
          toolName: "Bash",
          type: "harness-approval-request",
        },
        finish(flatUsage),
      ]),
      {
        handlers: {
          onApprovalRequest: (event) => seenApprovals.push(event),
          onToolResult: (event) => seenToolResults.push(event),
        },
        partPolicy: { redactToolPart },
      }
    );
    const events = await drain(stream);
    const msg = await stream.message;
    expect(
      await stream.outcome,
      "automatic and live approvals do not suspend"
    ).toBe("complete");
    expect(
      msg.parts.filter((part) => part.type === "tool_approval_request"),
      "automatic approvals not persisted"
    ).toEqual([]);
    const expectedResults = [
      { output: { ok: true }, status: "complete", toolCallId: "c-allow" },
      {
        reason: "blocked by deny restriction [redacted]",
        status: "denied",
        toolCallId: "c-deny",
      },
      { status: "denied", toolCallId: "c-bare" },
    ];
    expect(
      msg.parts.filter((part) => part.type === "tool_result"),
      "persisted tool results"
    ).toEqual(
      expectedResults.map((item) => ({ ...item, type: "tool_result" }))
    );
    const expectedEvents = expectedResults.map((item) => ({
      output: undefined,
      ...item,
    }));
    expect(seenToolResults, "onToolResult payloads").toEqual(expectedEvents);
    expect(
      events.filter((event) => event.type === "tool-result"),
      "emitted tool-result events"
    ).toEqual(expectedEvents.map((item) => ({ ...item, type: "tool-result" })));
    expect(seenApprovals, "harness approval preserves approvalMode").toEqual([
      expect.objectContaining({
        approvalId: "ap-harness",
        approvalMode: "live",
        input: { token: "[redacted]" },
        toolCallId: "c-harness",
      }),
    ]);

    const deferredStream = transformStream(
      from([
        {
          approvalId: "ap-harness-deferred",
          approvalMode: "deferred",
          capability: { kind: "tool.call", source: "harness", tool: "Bash" },
          input: { token: "sk-secret" },
          toolCallId: "c-harness-deferred",
          toolName: "Bash",
          type: "harness-approval-request",
        },
      ]),
      { partPolicy: { redactToolPart } }
    );
    await drain(deferredStream);
    expect(
      await deferredStream.outcome,
      "deferred harness approval suspends turn"
    ).toBe("awaiting-approval");

    const truncated = transformStream(
      from([
        {
          approvalId: "ap-long",
          approved: false,
          reason: "denied because ".repeat(40),
          toolCall: toolCall("tc-d", "bash", {}),
          type: "tool-approval-response",
        },
        { toolCallId: "tc-d", toolName: "bash", type: "tool-output-denied" },
        toolResult("tc-ok", "v".repeat(400)),
        finish(flatUsage),
      ]),
      { partPolicy: { maxPartBytes: 128 } }
    );
    const truncEvents = await drain(truncated);
    const truncMsg = await truncated.message;
    const deniedPart = truncMsg.parts.find(
      (part) => part.type === "tool_result" && part.toolCallId === "tc-d"
    );
    expect(deniedPart, "denied truncation preserves status").toEqual({
      reason: expect.stringContaining("...[truncated]"),
      status: "denied",
      toolCallId: "tc-d",
      type: "tool_result",
    });
    expect(
      encoder.encode(JSON.stringify(deniedPart)).byteLength,
      "truncated denied part fits maxPartBytes"
    ).toBeLessThanOrEqual(128);
    expect(
      truncEvents,
      "emitted denied carries truncated reason"
    ).toContainEqual({
      output: undefined,
      reason:
        deniedPart?.type === "tool_result" ? deniedPart.reason : undefined,
      status: "denied",
      toolCallId: "tc-d",
      type: "tool-result",
    });
    expect(
      truncMsg.parts.find(
        (part) => part.type === "tool_result" && part.toolCallId === "tc-ok"
      ),
      "truncated complete preserves status"
    ).toEqual({
      output: { originalBytes: expect.any(Number), truncated: true },
      status: "complete",
      toolCallId: "tc-ok",
      type: "tool_result",
    });

    const tightDenied = transformStream(
      from([
        {
          approvalId: "ap-tight",
          approved: false,
          reason: "x".repeat(120),
          toolCall: toolCall("c1", "bash", {}),
          type: "tool-approval-response",
        },
        { toolCallId: "c1", toolName: "bash", type: "tool-output-denied" },
        finish(flatUsage),
      ]),
      { partPolicy: { maxPartBytes: 64 } }
    );
    await drain(tightDenied);
    const tightMsg = await tightDenied.message;
    expect(
      tightMsg.status,
      "tight denied part drops reason instead of failing"
    ).toBe("complete");
    expect(tightMsg.parts, "tight denied part keeps status").toEqual([
      { status: "denied", toolCallId: "c1", type: "tool_result" },
    ]);

    const badExternalizeDenied = transformStream(
      from([
        {
          approvalId: "ap-ext",
          approved: false,
          reason: "x".repeat(200),
          toolCall: toolCall("c2", "bash", {}),
          type: "tool-approval-response",
        },
        { toolCallId: "c2", toolName: "bash", type: "tool-output-denied" },
        finish(flatUsage),
      ]),
      {
        partPolicy: {
          externalizePart: ({ part }) =>
            part.type === "tool_result"
              ? {
                  output: { ref: "blob://d" },
                  toolCallId: part.toolCallId,
                  type: "tool_result",
                }
              : part,
          maxPartBytes: 80,
        },
      }
    );
    await drain(badExternalizeDenied);
    const badExtMsg = await badExternalizeDenied.message;
    expect(badExtMsg.status, "externalizer dropping denied status fails").toBe(
      "error"
    );
    expect(badExtMsg.parts, "names missing tool_result status").toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining(
          'preserve tool_result status "denied"'
        ),
        type: "error",
      })
    );

    let commitCount = 0;
    let seenTimestamp: Date | undefined;
    const customOutput: Output.Output<string, string> = {
      ...Output.text(),
      parseCompleteOutput: (input, context) => {
        seenTimestamp = context.response.timestamp;
        return Promise.resolve(input.text);
      },
      parsePartialOutput: () => {
        throw new Error("sync partial boom");
      },
    };
    const throwingFinish = transformStream(
      from([textDelta('{"ok":true}'), finish(flatUsage)]),
      {
        clock: () => 1_700_000_000_000,
        commit: async (message) => {
          commitCount += 1;
          return message;
        },
        handlers: {
          onFinish: () => {
            throw new Error("observer boom");
          },
        },
        output: customOutput,
      }
    );
    await drain(throwingFinish);
    expect(commitCount, "throwing onFinish never double-commits").toBe(1);
    expect(
      (await throwingFinish.message).status,
      "committed message remains complete"
    ).toBe("complete");
    expect(seenTimestamp?.getTime(), "outputContext uses injected clock").toBe(
      1_700_000_000_000
    );

    const longErrStream = transformStream(
      {
        [Symbol.asyncIterator]: () => ({
          next: () =>
            Promise.reject(new Error(`secret-err-${"x".repeat(300)}`)),
        }),
      },
      { partPolicy: { maxPartBytes: 80 } }
    );
    await drain(longErrStream);
    const longErrMsg = await longErrStream.message;
    expect(
      encoder.encode(JSON.stringify(longErrMsg.parts[0])).byteLength,
      "terminal error part bounded by maxPartBytes"
    ).toBeLessThanOrEqual(80);

    const policyBoomStream = transformStream(
      from([textDelta("x".repeat(120)), finish(flatUsage)]),
      {
        output: Output.text(),
        partPolicy: {
          externalizePart: () =>
            Promise.reject(new Error(`raw-secret-policy-${"z".repeat(120)}`)),
          maxPartBytes: 64,
        },
      }
    );
    await drain(policyBoomStream);
    const [policyBoomMsg, policyBoomOutcome, policyBoomText, policyBoomUsage] =
      await Promise.all([
        policyBoomStream.message,
        policyBoomStream.outcome,
        policyBoomStream.text,
        policyBoomStream.usage,
      ]);
    await expect(
      policyBoomStream.output,
      "output rejects when final partPolicy fails"
    ).rejects.toThrow("raw-secret-policy");
    expect(
      policyBoomMsg.status,
      "final partPolicy throw settles message as error instead of hanging"
    ).toBe("error");
    expect(policyBoomOutcome, "outcome settles").toBe("complete");
    expect(policyBoomText, "text settles").toBe("x".repeat(120));
    expect(policyBoomUsage, "usage settles").toBeDefined();
    expect(
      encoder.encode(JSON.stringify(policyBoomMsg.parts[0])).byteLength,
      "fallback terminal error stays bounded by maxPartBytes"
    ).toBeLessThanOrEqual(64);

    const invalidMaxStream = transformStream(
      from([textDelta("oversized open text payload"), finish(flatUsage)]),
      {
        partPolicy: { maxPartBytes: 20 },
      }
    );
    await drain(invalidMaxStream);
    const invalidMaxMsg = await invalidMaxStream.message;
    expect(
      invalidMaxMsg.parts.some(
        (part) =>
          part.type === "error" && part.message === "Turn error (redacted)."
      ),
      "terminal error falls back to fixed redacted message when maxPartBytes itself fails"
    ).toBe(true);
  });
});

describe("SessionStream.ending, per-step usage, and telemetry", () => {
  const pingTool = tool({
    execute: () => "pong",
    inputSchema: z.object({}),
  });

  function stepUsage(input: number, output: number, cached = 0) {
    return {
      inputTokens: {
        cacheRead: cached,
        cacheWrite: 0,
        noCache: input - cached,
        total: input,
      },
      outputTokens: {
        reasoning: 0,
        text: output,
        total: output,
      },
    };
  }

  function step1ToolCallWithMeta() {
    return {
      stream: simulateReadableStream({
        chunks: [
          {
            input: "{}",
            toolCallId: "c1",
            toolName: "ping",
            type: "tool-call" as const,
          },
          {
            finishReason: { raw: undefined, unified: "tool-calls" as const },
            providerMetadata: { anthropic: { requestId: "req-step-1" } },
            type: "finish" as const,
            usage: stepUsage(100, 10, 25),
          },
        ],
      }),
    };
  }

  it("accumulates completed steps on step-2 failure, step-2 abort, first-call 500, and 429 retry", async () => {
    const auth = await createPermissiveAuthorization();

    // 1. Multi-step: step 1 succeeds (100/10 + providerMetadata), step 2 throws 500
    const err500 = Object.assign(new Error("Internal Server Error"), {
      statusCode: 500,
    });
    let step2FailCall = 0;
    const step2FailHarness = new SessionHarness({
      authorization: auth,
      instructions: "x",
      maxRetries: 0,
      model: new MockLanguageModelV4({
        doStream: () => {
          step2FailCall += 1;
          if (step2FailCall === 1) {
            return Promise.resolve(step1ToolCallWithMeta());
          }
          return Promise.reject(err500);
        },
      }),
      stopWhen: stepCountIs(4),
      tools: { ping: pingTool },
    });
    const orderFail: string[] = [];
    const step2FailStream = step2FailHarness.stream("run");
    step2FailStream.ending.then(() => orderFail.push("ending"));
    step2FailStream.message.then(() => orderFail.push("message"));
    const [step2FailEnding, step2FailUsage, step2FailMsg] = await Promise.all([
      step2FailStream.ending,
      step2FailStream.usage,
      step2FailStream.message,
    ]);
    expect(orderFail, "ending resolves before message on failure").toEqual([
      "ending",
      "message",
    ]);
    expect(step2FailEnding.status, "step-2 500 status").toBe("failed");
    expect(step2FailEnding.error, "step-2 500 preserves error instance").toBe(
      err500
    );
    expect(
      (step2FailEnding.error as { statusCode?: number }).statusCode,
      "step-2 500 preserves statusCode"
    ).toBe(500);
    expect(step2FailEnding.calls, "step-2 500 keeps step-1 call").toEqual([
      expect.objectContaining({
        providerMetadata: { anthropic: { requestId: "req-step-1" } },
        usage: expect.objectContaining({ inputTokens: 100, outputTokens: 10 }),
      }),
    ]);
    expect(step2FailUsage, "step-2 500 stream usage keeps step-1").toEqual({
      cachedInputTokens: 25,
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
    });
    expect(
      step2FailMsg.metadata?.usage,
      "step-2 500 saved message usage keeps step-1"
    ).toEqual(step2FailUsage);
    expect(step2FailMsg.status, "step-2 500 message status").toBe("error");

    // 2. Multi-step: step 1 succeeds (100/10), step 2 aborts
    const abortController = new AbortController();
    let step2AbortCall = 0;
    const step2AbortHarness = new SessionHarness({
      authorization: auth,
      instructions: "x",
      maxRetries: 0,
      model: new MockLanguageModelV4({
        doStream: ({ abortSignal }) => {
          step2AbortCall += 1;
          if (step2AbortCall === 1) {
            return Promise.resolve(step1ToolCallWithMeta());
          }
          return Promise.resolve({
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ id: "t", type: "text-start" });
                controller.enqueue({
                  delta: "partial",
                  id: "t",
                  type: "text-delta",
                });
                abortSignal?.addEventListener(
                  "abort",
                  () => {
                    controller.close();
                  },
                  { once: true }
                );
              },
            }),
          });
        },
      }),
      stopWhen: stepCountIs(4),
      tools: { ping: pingTool },
    });
    const step2AbortStream = step2AbortHarness.stream("run", {
      signal: abortController.signal,
    });
    for await (const event of step2AbortStream) {
      if (event.type === "text-delta") {
        abortController.abort();
      }
    }
    const [step2AbortEnding, step2AbortUsage, step2AbortMsg] =
      await Promise.all([
        step2AbortStream.ending,
        step2AbortStream.usage,
        step2AbortStream.message,
      ]);
    expect(step2AbortEnding.status, "step-2 abort status").toBe("cancelled");
    expect(
      step2AbortEnding.calls,
      "step-2 abort keeps step-1 call"
    ).toHaveLength(1);
    expect(
      step2AbortEnding.calls[0]?.usage,
      "step-2 abort call usage"
    ).toMatchObject({
      inputTokens: 100,
      outputTokens: 10,
    });
    expect(step2AbortUsage, "step-2 abort stream usage keeps step-1").toEqual({
      cachedInputTokens: 25,
      inputTokens: 100,
      outputTokens: 10,
      totalTokens: 110,
    });
    expect(
      step2AbortMsg.metadata?.usage,
      "step-2 abort saved usage keeps step-1"
    ).toEqual(step2AbortUsage);

    // 3. First call fails with 500 (no retry) -> calls: []
    const first500 = Object.assign(new Error("Upstream 500"), {
      statusCode: 500,
    });
    const firstFailStream = new SessionHarness({
      instructions: "x",
      maxRetries: 0,
      model: new MockLanguageModelV4({
        doStream: () => Promise.reject(first500),
      }),
    }).stream("hello");
    const firstFailEnding = await firstFailStream.ending;
    expect(firstFailEnding.status, "first-call 500 status").toBe("failed");
    expect(firstFailEnding.error, "first-call 500 preserves error").toBe(
      first500
    );
    expect(firstFailEnding.calls, "first-call 500 has empty calls").toEqual([]);

    // 4. 429 retried then 200/20 -> status: complete, 1 call (200/20)
    let retryAttempts = 0;
    const retryStream = new SessionHarness({
      instructions: "x",
      maxRetries: 2,
      model: new MockLanguageModelV4({
        doStream: () => {
          retryAttempts += 1;
          if (retryAttempts === 1) {
            return Promise.reject(
              new APICallError({
                isRetryable: true,
                message: "Rate limited",
                requestBodyValues: {},
                statusCode: 429,
                url: "https://example.test/v1/messages",
              })
            );
          }
          return Promise.resolve({
            stream: simulateReadableStream({
              chunks: [
                { id: "t", type: "text-start" },
                { delta: "ok", id: "t", type: "text-delta" },
                { id: "t", type: "text-end" },
                {
                  finishReason: { raw: undefined, unified: "stop" as const },
                  type: "finish" as const,
                  usage: stepUsage(200, 20),
                },
              ],
            }),
          });
        },
      }),
    }).stream("retry me");
    const orderComplete: string[] = [];
    retryStream.ending.then(() => orderComplete.push("ending"));
    retryStream.message.then(() => orderComplete.push("message"));
    const [retryEnding, retryUsage] = await Promise.all([
      retryStream.ending,
      retryStream.usage,
      retryStream.message,
    ]);
    expect(orderComplete, "ending resolves before message on complete").toEqual(
      ["ending", "message"]
    );
    expect(retryAttempts, "retried once after 429").toBe(2);
    expect(retryEnding.status, "429 retry status").toBe("complete");
    expect(retryEnding.error, "429 retry has no error").toBeUndefined();
    expect(retryEnding.calls, "429 retry has 1 completed call").toHaveLength(1);
    expect(retryEnding.calls[0]?.usage, "429 retry call usage").toMatchObject({
      inputTokens: 200,
      outputTokens: 20,
    });
    expect(retryUsage, "429 retry stream usage").toEqual({
      inputTokens: 200,
      outputTokens: 20,
      totalTokens: 220,
    });
  });

  it("preserves driver error instances with statusCode and avoids fabricating calls on CLI failure", async () => {
    const auth = await createPermissiveAuthorization();
    const err401 = Object.assign(new Error("Unauthorized CLI token"), {
      statusCode: 401,
    });
    const failingDriver = createDriverSession(
      {
        agentId: "cli-agent",
        authorization: auth,
        model: { harness: "cli-test", id: "cli-model" },
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "scheduled",
          unresolved: "deny",
        },
        store: new MemorySessionStore(),
      },
      {
        capabilities: { interruption: true, steering: false },
        id: "cli-test",
        run: () => Promise.reject(err401),
      }
    );
    const failedCliStream = failingDriver.stream("hi");
    const failedCliEnding = await failedCliStream.ending;
    expect(failedCliEnding.status, "CLI 401 status").toBe("failed");
    expect(
      failedCliEnding.error,
      "CLI 401 preserves exact error instance"
    ).toBe(err401);
    expect(
      (failedCliEnding.error as { statusCode?: number }).statusCode,
      "CLI 401 preserves statusCode"
    ).toBe(401);
    expect(failedCliEnding.calls, "CLI 401 fabricates no calls").toEqual([]);

    const succeedingDriver = createDriverSession(
      {
        agentId: "cli-agent",
        authorization: auth,
        model: { harness: "cli-test", id: "cli-model" },
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "scheduled",
          unresolved: "deny",
        },
        store: new MemorySessionStore(),
      },
      {
        capabilities: { interruption: true, steering: false },
        id: "cli-test",
        run: () =>
          Promise.resolve(
            from([
              textDelta("done"),
              {
                finishReason: "stop",
                providerMetadata: { foundry: { claudeCodeCostUsd: 0.02 } },
                rawFinishReason: "end_turn",
                totalUsage: usage({
                  inputTokens: 50,
                  outputTokens: 12,
                  totalTokens: 62,
                }),
                type: "finish",
              },
            ])
          ),
      }
    );
    const okCliStream = succeedingDriver.stream("hi");
    const okCliEnding = await okCliStream.ending;
    expect(okCliEnding.status, "CLI single-finish status").toBe("complete");
    expect(okCliEnding.calls, "CLI single-finish records 1 call").toEqual([
      {
        providerMetadata: { foundry: { claudeCodeCostUsd: 0.02 } },
        usage: expect.objectContaining({
          inputTokens: 50,
          outputTokens: 12,
          totalTokens: 62,
        }),
      },
    ]);

    const abortCli = new AbortController();
    const abortingDriver = createDriverSession(
      {
        agentId: "cli-agent",
        authorization: auth,
        model: { harness: "cli-test", id: "cli-model" },
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "scheduled",
          unresolved: "deny",
        },
        store: new MemorySessionStore(),
      },
      {
        capabilities: { interruption: true, steering: false },
        id: "cli-test",
        run: ({ signal }) =>
          Promise.resolve(
            (async function* () {
              yield textDelta("working");
              await new Promise<void>((resolve) => {
                signal.addEventListener("abort", () => resolve(), {
                  once: true,
                });
              });
            })()
          ),
      }
    );
    const abortedCliStream = abortingDriver.stream("hi", {
      signal: abortCli.signal,
    });
    for await (const event of abortedCliStream) {
      if (event.type === "text-delta") {
        abortCli.abort();
      }
    }
    const abortedCliEnding = await abortedCliStream.ending;
    expect(abortedCliEnding.status, "CLI abort status").toBe("cancelled");
    expect(abortedCliEnding.calls, "CLI abort fabricates no calls").toEqual([]);
  });

  it("does not overwrite a caller's globally registered AI SDK telemetry integration", async () => {
    const prev = globalThis.AI_SDK_TELEMETRY_INTEGRATIONS;
    const ended: string[] = [];
    const integration: Telemetry = {
      onEnd: () => {
        ended.push("onEnd");
      },
    };
    try {
      globalThis.AI_SDK_TELEMETRY_INTEGRATIONS = undefined;
      registerTelemetry(integration);
      const harness = new SessionHarness({
        instructions: "x",
        model: createScriptedMockModel({ stream: [textStreamResult("hi")] }),
      });
      const stream = harness.stream("hello");
      await stream.message;
      expect(
        ended,
        "global AI SDK telemetry integration received onEnd"
      ).toEqual(["onEnd"]);
    } finally {
      globalThis.AI_SDK_TELEMETRY_INTEGRATIONS = prev;
    }
  });
});
