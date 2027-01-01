import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";
import {
  createMemoryAuthorization,
  HOST_APPROVER,
} from "@foundry/agents/authorization";
import {
  createDriverSession,
  type HarnessSession,
  SessionHarness,
} from "@foundry/agents/harness";
import type {
  SessionMessage,
  SessionStream,
  TurnCall,
  TurnEnding,
} from "@foundry/agents/session";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { DomainError } from "@foundry/core/errors";
import { APICallError, simulateReadableStream, stepCountIs, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { step } from "~/authoring/builder";
import { agent } from "~/authoring/resources";
import type { Engine } from "~/lib/engine";
import type {
  ExecutionObservation,
  ModelTurnObservation,
} from "~/lib/executions";
import {
  observeTurn,
  toolObserver,
  usageFromCalls,
} from "~/lib/executions/observations";
import { testEngine } from "../helpers/engine";
import { storedExecution } from "../helpers/executions";

let root: string;
const engines: Engine[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "marbles-observations-"));
});

afterEach(async () => {
  await Promise.allSettled(engines.splice(0).map((engine) => engine.dispose()));
  await rm(root, { force: true, recursive: true });
});

function recorder() {
  const recorded: ExecutionObservation[] = [];
  return {
    latest: () => [
      ...new Map(recorded.map((item) => [item.id, item])).values(),
    ],
    record: (observation: ExecutionObservation) => {
      recorded.push(observation);
    },
    recorded,
  };
}

function callUsage(
  input: number | undefined,
  output: number | undefined,
  extras: {
    readonly cached?: number;
    readonly cacheWrite?: number;
    readonly reasoning?: number;
    readonly total?: number;
  } = {}
): TurnCall {
  return {
    usage: {
      inputTokenDetails: {
        cacheReadTokens: extras.cached,
        cacheWriteTokens: extras.cacheWrite,
        noCacheTokens: undefined,
      },
      inputTokens: input,
      outputTokenDetails: {
        reasoningTokens: extras.reasoning,
        textTokens: undefined,
      },
      outputTokens: output,
      totalTokens: extras.total,
    },
  };
}

function v4Usage(
  input: number | undefined,
  output: number | undefined,
  cached?: number
): LanguageModelV4Usage {
  return {
    inputTokens: {
      cacheRead: cached,
      cacheWrite: undefined,
      noCache: undefined,
      total: input,
    },
    outputTokens: { reasoning: undefined, text: undefined, total: output },
  };
}

function fakeStream(ending: Promise<TurnEnding>): SessionStream {
  return {
    ending,
    message: ending.then(() => message("complete")),
  } as unknown as SessionStream;
}

it("keeps usage a provider did not report unknown, and sums what every call reported", () => {
  expect(usageFromCalls([])).toBeUndefined();
  expect(
    usageFromCalls([callUsage(3, undefined), callUsage(4, undefined)])
  ).toEqual({
    inputTokens: 7,
    source: "provider",
  });
  expect(
    usageFromCalls([callUsage(3, 1), callUsage(undefined, undefined)])
  ).toBeUndefined();
  expect(
    usageFromCalls([
      callUsage(Number.NaN, Number.POSITIVE_INFINITY, { total: Number.NaN }),
    ])
  ).toBeUndefined();
  expect(
    usageFromCalls([
      callUsage(10, 5, { cached: 2, total: 15 }),
      callUsage(20, 10, { cached: 3, total: 30 }),
    ])
  ).toEqual({
    cachedInputTokens: 5,
    inputTokens: 30,
    outputTokens: 15,
    source: "provider",
    totalTokens: 45,
  });
});

it("records a failed turn's error code, never its message, preserves DomainError.code, and handles sync throws", async () => {
  const { recorded, latest, record } = recorder();
  const apiError = Object.assign(new Error("key sk-live-123 rejected"), {
    name: "APICallError",
    statusCode: 401,
  });
  const s1 = observeTurn(record, { model: "m", sessionId: "s" }, () =>
    fakeStream(
      Promise.resolve({ calls: [], error: apiError, status: "failed" })
    )
  );
  await s1.ending;
  expect(recorded).toHaveLength(2);
  expect(recorded.at(-1)).toMatchObject({
    errorCode: "APICallError:401",
    status: "failed",
  });
  expect((recorded.at(-1) as ModelTurnObservation).usage).toBeUndefined();
  expect((recorded.at(-1) as ModelTurnObservation).provider).toBeUndefined();
  expect(JSON.stringify(recorded)).not.toContain("sk-live-123");

  const s2 = observeTurn(record, { model: "m", sessionId: "s" }, () =>
    fakeStream(
      Promise.resolve({
        calls: [],
        error: new DOMException("stopped", "AbortError"),
        status: "cancelled",
      })
    )
  );
  await s2.ending;
  expect(recorded.at(-1)).toMatchObject({
    errorCode: "AbortError",
    status: "cancelled",
  });

  const s3 = observeTurn(record, { model: "m", sessionId: "s" }, () =>
    fakeStream(
      Promise.resolve({
        calls: [],
        error: new DomainError(
          "provider_unavailable",
          "secret token sk-live-999"
        ),
        status: "failed",
      })
    )
  );
  await s3.ending;
  expect(recorded.at(-1)).toMatchObject({
    errorCode: "DomainError:provider_unavailable",
    status: "failed",
  });
  expect(JSON.stringify(recorded)).not.toContain("sk-live-999");

  expect(() =>
    observeTurn(record, { model: "m", sessionId: "s" }, () => {
      throw new DomainError("bad_request", "secret sk-sync-456");
    })
  ).toThrow("secret sk-sync-456");
  expect(latest().at(-1)).toMatchObject({
    errorCode: "DomainError:bad_request",
    status: "failed",
  });
  expect(JSON.stringify(recorded)).not.toContain("sk-sync-456");

  const controller = new AbortController();
  controller.abort(new DOMException("cancelled", "AbortError"));
  expect(() =>
    observeTurn(
      record,
      { model: "m", sessionId: "s", signal: controller.signal },
      () => {
        throw controller.signal.reason;
      }
    )
  ).toThrow();
  expect(latest().at(-1)).toMatchObject({
    errorCode: "AbortError",
    status: "cancelled",
  });
});

it("records a CLI harness's own tool events, and closes calls a turn left open", () => {
  const { latest, record } = recorder();
  const tools = toolObserver(record, "s");
  const event = (
    outcome: "started" | "ran" | "denied" | "refused" | "failed",
    toolCallId: string
  ) =>
    tools.event({
      event: {
        agentId: "a",
        harness: "codex",
        inputSummary: "rm -rf /secret",
        outcome,
        sessionId: "s",
        toolCallId,
        toolName: "shell",
      },
      type: "harness-tool",
    });
  event("started", "1");
  event("ran", "1");
  event("refused", "2");
  event("denied", "2b");
  event("started", "3");
  event("failed", "3");
  tools.event({
    input: { path: "/secret" },
    name: "read",
    toolCallId: "4",
    type: "tool-call",
  });
  tools.event({
    isError: true,
    output: "boom",
    toolCallId: "4",
    type: "tool-result",
  });
  tools.event({
    input: {},
    name: "write",
    toolCallId: "4b",
    type: "tool-call",
  });
  tools.event({
    output: undefined,
    reason: "blocked by deny restriction",
    status: "denied",
    toolCallId: "4b",
    type: "tool-result",
  });
  tools.event({
    input: {},
    name: "bash",
    toolCallId: "5",
    type: "tool-call",
  });
  tools.end();
  expect(
    latest().map((item) => [
      item.id,
      item.status,
      item.errorCode,
      "name" in item ? item.name : undefined,
    ])
  ).toEqual([
    ["s:1", "complete", undefined, "shell"],
    ["s:2", "denied", "refused", "shell"],
    ["s:2b", "denied", "denied", "shell"],
    ["s:3", "failed", "failed", "shell"],
    ["s:4", "failed", "tool_error", "read"],
    ["s:4b", "denied", "denied", "write"],
    ["s:5", "cancelled", undefined, "bash"],
  ]);
  expect(JSON.stringify(latest())).not.toContain("secret");
});

it("records a workflow step's agent turns on its run", async () => {
  const reviewer = agent({ prompt: "Review in private." });
  const review = step("review").do(async () => {
    const session = await reviewer.session();
    return (await session.generate("look at the private tests")).text;
  });
  const engine = testEngine({
    collect: [reviewer, review],
    dataDir: join(root, "state"),
    root,
  });
  engines.push(engine);
  await engine.start();
  const launched = await engine.launch<string>("review", {});
  await launched.result;
  const run = engine.executions.get(launched.id);
  expect(run?.observations).toEqual([
    expect.objectContaining({
      kind: "model-turn",
      status: "complete",
      usage: expect.objectContaining({
        inputTokens: expect.any(Number),
        source: "provider",
      }),
    }),
  ]);
  const stored = JSON.stringify(
    await storedExecution(join(root, "state"), launched.id)
  );
  expect(stored).toContain("model-turn");
  expect(stored).not.toContain("private");
});

it("records an agent definition's one-turn call on its workflow run", async () => {
  const reviewer = agent({ prompt: "Review in private." });
  const oneTurn = step("one-turn-review").do(
    async () => (await reviewer.generate("look at the private tests")).text
  );
  const engine = testEngine({ collect: [reviewer, oneTurn], root });
  engines.push(engine);
  await engine.start();
  const launched = await engine.launch<string>("one-turn-review", {});
  expect(await launched.result).toContain("private tests");
  expect(engine.executions.get(launched.id)?.observations).toEqual([
    expect.objectContaining({ kind: "model-turn", status: "complete" }),
  ]);
});

it("records a host task's agent turns on its run, correlated to the agent session", async () => {
  const engine = testEngine({ root });
  engines.push(engine);
  engine.task<string, string>({
    name: "authoring-turn",
    pool: "module:notes:authoring",
    run: async (prompt, { agents }) => {
      const session = await agents.session({
        id: "works-coder",
        kind: "agent",
        prompt: "Edit the module.",
      });
      return (await session.generate(prompt)).text;
    },
  });
  await engine.start();
  const launched = await engine.launch<string>("authoring-turn", "rename", {
    correlation: { agentSessionId: "chat-1", moduleId: "notes" },
  });
  expect(await launched.result).toContain("rename");
  const run = engine.executions.get(launched.id);
  expect(run).toMatchObject({
    correlation: { agentSessionId: "chat-1", moduleId: "notes" },
    pool: "module:notes:authoring",
    status: "complete",
  });
  expect(run?.observations).toEqual([
    expect.objectContaining({ kind: "model-turn", status: "complete" }),
  ]);
});

it("observes AI SDK turns across multi-step partial failures, 429 retries, first-call failures, and cancellations", async () => {
  const { latest, record } = recorder();
  const authorization = createMemoryAuthorization();
  await authorization.grant({
    holder: { kind: "any" },
    issuer: HOST_APPROVER,
    requestedBy: HOST_APPROVER,
    scope: { action: "tool.call", target: { kind: "any" } },
  });
  const ping = tool({
    execute: () => "pong",
    inputSchema: z.object({}),
  });

  // 1. Multi-step partial failure: step 1 succeeds (100/10), step 2 fails with 500
  let step2Calls = 0;
  const partialHarness = new SessionHarness({
    authorization,
    instructions: "x",
    maxRetries: 0,
    model: new MockLanguageModelV4({
      doStream: () => {
        step2Calls += 1;
        if (step2Calls === 1) {
          return Promise.resolve({
            stream: simulateReadableStream<LanguageModelV4StreamPart>({
              chunks: [
                {
                  input: "{}",
                  toolCallId: "c1",
                  toolName: "ping",
                  type: "tool-call",
                },
                {
                  finishReason: { raw: undefined, unified: "tool-calls" },
                  type: "finish",
                  usage: v4Usage(100, 10, 25),
                },
              ],
            }),
          });
        }
        return Promise.reject(
          Object.assign(new Error("Upstream secret-500"), { statusCode: 500 })
        );
      },
    }),
    stopWhen: stepCountIs(4),
    tools: { ping },
  });
  const partialStream = observeTurn(
    record,
    { model: "m", provider: "p", sessionId: "s" },
    () => partialHarness.stream("go")
  );
  await partialStream.message;
  expect(latest()[0]).toMatchObject({
    errorCode: "Error:500",
    kind: "model-turn",
    model: "m",
    provider: "p",
    status: "failed",
    usage: {
      cachedInputTokens: 25,
      inputTokens: 100,
      outputTokens: 10,
      source: "provider",
      totalTokens: 110,
    },
  });
  expect(JSON.stringify(latest()[0])).not.toContain("secret-500");

  // 2. 429 retry then success -> counts only the succeeded request
  let retryCalls = 0;
  const retryHarness = new SessionHarness({
    instructions: "x",
    maxRetries: 2,
    model: new MockLanguageModelV4({
      doStream: () => {
        retryCalls += 1;
        if (retryCalls === 1) {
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
          stream: simulateReadableStream<LanguageModelV4StreamPart>({
            chunks: [
              { id: "t", type: "text-start" },
              { delta: "ok", id: "t", type: "text-delta" },
              { id: "t", type: "text-end" },
              {
                finishReason: { raw: undefined, unified: "stop" },
                type: "finish",
                usage: v4Usage(3, 1),
              },
            ],
          }),
        });
      },
    }),
  });
  const retryStream = observeTurn(record, { model: "m", sessionId: "s" }, () =>
    retryHarness.stream("retry")
  );
  await retryStream.message;
  expect(latest()[1]).toMatchObject({
    status: "complete",
    usage: {
      inputTokens: 3,
      outputTokens: 1,
      source: "provider",
      totalTokens: 4,
    },
  });

  // 3. First call fails -> no fabricated usage
  const firstFailHarness = new SessionHarness({
    instructions: "x",
    maxRetries: 0,
    model: new MockLanguageModelV4({
      doStream: () =>
        Promise.reject(
          Object.assign(new Error("Upstream failure"), { statusCode: 503 })
        ),
    }),
  });
  const firstFailStream = observeTurn(
    record,
    { model: "m", sessionId: "s" },
    () => firstFailHarness.stream("fail")
  );
  await firstFailStream.message;
  expect(latest()[2]).toMatchObject({
    errorCode: "Error:503",
    status: "failed",
  });
  expect((latest()[2] as ModelTurnObservation).usage).toBeUndefined();

  // 4. Cancellation mid-stream
  const controller = new AbortController();
  const cancelHarness = new SessionHarness({
    instructions: "x",
    maxRetries: 0,
    model: new MockLanguageModelV4({
      doStream: ({ abortSignal }) =>
        Promise.resolve({
          stream: new ReadableStream<LanguageModelV4StreamPart>({
            start(streamController) {
              streamController.enqueue({ id: "t", type: "text-start" });
              streamController.enqueue({
                delta: "working",
                id: "t",
                type: "text-delta",
              });
              abortSignal?.addEventListener(
                "abort",
                () => streamController.close(),
                { once: true }
              );
            },
          }),
        }),
    }),
  });
  const cancelStream = observeTurn(
    record,
    { model: "m", sessionId: "s", signal: controller.signal },
    () => cancelHarness.stream("stop me", { signal: controller.signal })
  );
  expect(latest()[3]?.status).toBe("running");
  for await (const event of cancelStream) {
    if (event.type === "text-delta") {
      controller.abort();
    }
  }
  await cancelStream.message;
  expect(latest()[3]?.status).toBe("cancelled");
  expect((latest()[3] as ModelTurnObservation).usage).toBeUndefined();
});

it("does not infer denial from business result data, even an exact refusal shape", () => {
  const { latest, record } = recorder();
  const tools = toolObserver(record, "s");
  const outputs = [
    { approved: false, reason: "Denied by harness profile." },
    { approved: false, reason: "out of stock", sku: "a-1" },
    { approved: false, reason: 3 },
    { approved: false },
  ];
  for (const [index, output] of outputs.entries()) {
    const toolCallId = String(index);
    tools.event({ input: {}, name: "check", toolCallId, type: "tool-call" });
    tools.event({ output, toolCallId, type: "tool-result" });
  }
  expect(latest().map((item) => item.status)).toEqual([
    "complete",
    "complete",
    "complete",
    "complete",
  ]);
});

function message(status: SessionMessage["status"]): SessionMessage {
  return {
    createdAt: 1,
    id: "m",
    parts: [],
    role: "assistant",
    sessionId: "cli",
    status,
    updatedAt: 1,
  };
}

function cliSession(
  run: Parameters<typeof createDriverSession>[1]["run"]
): HarnessSession {
  return createDriverSession(
    {
      agentId: "cli-agent",
      authorization: createMemoryAuthorization(),
      model: { harness: "codex", id: "gpt-5", provider: "codex" },
      profile: {
        allowedTools: [],
        disallowedTools: [],
        maxSteps: 10,
        mode: "scheduled",
        unresolved: "deny",
      },
      sessionId: "cli",
      store: new MemorySessionStore(),
    },
    {
      capabilities: { interruption: true, steering: false },
      id: "codex",
      run,
    }
  );
}

it("records a CLI harness's turns through the unified observeTurn path: timing, outcome, and usage", async () => {
  const { latest, record } = recorder();
  const okSession = cliSession(async () => ({
    async *[Symbol.asyncIterator]() {
      yield { id: "t", type: "text-start" as const };
      yield { id: "t", text: "done", type: "text-delta" as const };
      yield { id: "t", type: "text-end" as const };
      yield {
        finishReason: "stop" as const,
        rawFinishReason: "stop",
        totalUsage: {
          inputTokenDetails: {
            cacheReadTokens: 2,
            cacheWriteTokens: undefined,
            noCacheTokens: undefined,
          },
          inputTokens: 10,
          outputTokenDetails: {
            reasoningTokens: undefined,
            textTokens: undefined,
          },
          outputTokens: 5,
          totalTokens: 15,
        },
        type: "finish" as const,
      };
    },
  }));
  await observeTurn(
    record,
    {
      model: okSession.route.id,
      provider: okSession.route.provider,
      sessionId: okSession.sessionId,
    },
    () => okSession.stream("go")
  ).message;
  expect(latest()[0]).toMatchObject({
    endedAt: expect.any(String),
    kind: "model-turn",
    model: "gpt-5",
    provider: "codex",
    sessionId: "cli",
    status: "complete",
    usage: {
      cachedInputTokens: 2,
      inputTokens: 10,
      outputTokens: 5,
      source: "provider",
      totalTokens: 15,
    },
  });

  const failingSession = cliSession(() =>
    Promise.reject(
      Object.assign(new Error("CLI token sk-secret-cli rejected"), {
        statusCode: 401,
      })
    )
  );
  await observeTurn(
    record,
    {
      model: failingSession.route.id,
      provider: failingSession.route.provider,
      sessionId: failingSession.sessionId,
    },
    () => failingSession.stream("go")
  ).message;
  expect(latest()[1]).toMatchObject({
    errorCode: "Error:401",
    status: "failed",
  });
  expect((latest()[1] as ModelTurnObservation).usage).toBeUndefined();
  expect(JSON.stringify(latest()[1])).not.toContain("sk-secret-cli");

  const controller = new AbortController();
  const abortingSession = cliSession(async ({ signal }) => ({
    async *[Symbol.asyncIterator]() {
      yield { id: "t", type: "text-start" as const };
      yield { id: "t", text: "working", type: "text-delta" as const };
      await new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
  }));
  const turn = observeTurn(
    record,
    {
      model: abortingSession.route.id,
      provider: abortingSession.route.provider,
      sessionId: abortingSession.sessionId,
      signal: controller.signal,
    },
    () => abortingSession.stream("go", { signal: controller.signal })
  );
  expect(latest()[2]?.status).toBe("running");
  for await (const event of turn) {
    if (event.type === "text-delta") {
      controller.abort();
    }
  }
  await turn.message;
  expect(latest()[2]?.status).toBe("cancelled");
  expect((latest()[2] as ModelTurnObservation).usage).toBeUndefined();
});

it("records a delegated child's turn and tool calls under its own session, and still hands tool events to the caller", async () => {
  const { latest, record } = recorder();
  const seen: string[] = [];
  const child = observeTurn(
    record,
    { model: "gpt-5", provider: "codex", sessionId: "cli", tools: true },
    (handlers) => {
      handlers.onToolCall?.({ input: {}, name: "read", toolCallId: "1" });
      seen.push("read");
      handlers.onToolResult?.({ output: "ok", toolCallId: "1" });
      handlers.onToolCall?.({ input: {}, name: "bash", toolCallId: "2" });
      seen.push("bash");
      return fakeStream(
        Promise.resolve({ calls: [callUsage(5, 2)], status: "complete" })
      );
    }
  );
  await child.message;
  await vi.waitFor(() => expect(latest()).toHaveLength(3));
  expect(latest().map((item) => [item.kind, item.status])).toEqual([
    ["model-turn", "complete"],
    ["tool-call", "complete"],
    ["tool-call", "cancelled"],
  ]);
  expect(
    latest()
      .slice(1)
      .map((item) => [item.id, item.status])
  ).toEqual([
    ["cli:1", "complete"],
    ["cli:2", "cancelled"],
  ]);
  expect(seen).toEqual(["read", "bash"]);
});

it("stops a turn a host task left streaming before the task's run settles", async () => {
  const engine = testEngine({ hold: () => true, root });
  engines.push(engine);
  let left: SessionStream | undefined;
  engine.task<string, string>({
    name: "fire-and-forget",
    run: async (prompt, { agents }) => {
      const session = await agents.session({
        id: "streamer",
        kind: "agent",
        prompt: "Stream.",
      });
      left = session.stream(prompt);
      return "returned";
    },
  });
  await engine.start();
  const launched = await engine.launch<string>("fire-and-forget", "go on");

  await expect(launched.result).resolves.toBe("returned");
  const run = engine.executions.get(launched.id);
  expect(run?.status).toBe("complete");
  const [turn] = run?.observations ?? [];
  expect(turn).toMatchObject({ kind: "model-turn" });
  expect(turn?.status).toBe("cancelled");
  expect(turn?.endedAt).toEqual(expect.any(String));
  await expect(
    Promise.race([
      left?.message.then(
        () => "settled",
        () => "settled"
      ),
      new Promise((resolve) => setTimeout(() => resolve("running"), 50)),
    ])
  ).resolves.toBe("settled");
});
