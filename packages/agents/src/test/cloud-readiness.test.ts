import type {
  DeferredQuestionRequest,
  HarnessActivity,
  HarnessTurnDriver,
} from "@foundry/core/agents";
import { SessionExpiredError } from "@foundry/core/agents";
import { tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createMemoryAuthorization } from "../authorization/authorization";
import { SessionRevisionError } from "../errors";
import {
  createHarnessActivityRecorder,
  reduceHarnessActivities,
} from "../harness/activity";
import { createDriverSession } from "../harness/driver-session";
import { createEventQueue } from "../harness/event-queue";
import {
  createHarnessPermission,
  resolveHarnessApproval,
} from "../harness/permission";
import {
  createHarnessQuestionTool,
  resolveHarnessQuestion,
} from "../harness/question";
import { SessionHarness } from "../harness/session-harness";
import { transformStream } from "../harness/stream-transform";
import type { TurnLease } from "../harness/turn-gate";
import { McpClient } from "../mcp/client";
import { validateRemoteMcpUrl } from "../mcp/url-guard";
import type { SessionPart } from "../schema";
import { compact } from "../session/compactor";
import { Sessions } from "../session/sessions";
import type { SessionStore } from "../store";
import { MemorySessionStore } from "../store/memory";
import { createPermissiveAuthorization } from "./helpers/authorizer";
import {
  createScriptedMockModel,
  textStreamResult,
  toolCallStreamResult,
} from "./helpers/mock-language-model";
import { textDelta } from "./helpers/stream-parts";

const { createMCPClient } = vi.hoisted(() => ({ createMCPClient: vi.fn() }));
vi.mock("@ai-sdk/mcp", () => ({
  createMCPClient,
  ElicitationRequestSchema: {},
}));

function spyStore(inner: MemorySessionStore) {
  const calls = {
    listActiveMessages: 0,
    listMessages: 0,
    listMessagesPage: 0,
  };
  const store: SessionStore = {
    commit: (write) => inner.commit(write),
    getMessage: (id) => inner.getMessage(id),
    getMessages: (ids) => inner.getMessages(ids),
    getSession: (id) => inner.getSession(id),
    listActiveMessages: (sessionId) => {
      calls.listActiveMessages += 1;
      return inner.listActiveMessages(sessionId);
    },
    listMessages: (sessionId) => {
      calls.listMessages += 1;
      return inner.listMessages(sessionId);
    },
    listMessagesPage: (sessionId, query) => {
      calls.listMessagesPage += 1;
      return inner.listMessagesPage(sessionId, query);
    },
    transaction: (work) => inner.transaction(work),
  };
  return { calls, store };
}

function nonTransactionalStore(inner: MemorySessionStore): SessionStore {
  return {
    commit: (write) => inner.commit(write),
    getMessage: (id) => inner.getMessage(id),
    getMessages: (ids) => inner.getMessages(ids),
    getSession: (id) => inner.getSession(id),
    listActiveMessages: (sessionId) => inner.listActiveMessages(sessionId),
    listMessages: (sessionId) => inner.listMessages(sessionId),
    listMessagesPage: (sessionId, query) =>
      inner.listMessagesPage(sessionId, query),
  };
}

function createMemoryTurnLease(): TurnLease & {
  readonly activeSessions: Set<string>;
  readonly acquires: string[];
  readonly releases: string[];
} {
  const activeSessions = new Set<string>();
  const acquires: string[] = [];
  const releases: string[] = [];
  return {
    acquire({ sessionId }) {
      if (activeSessions.has(sessionId)) {
        return Promise.reject(
          new Error(`Turn lease already held for session "${sessionId}"`)
        );
      }
      activeSessions.add(sessionId);
      acquires.push(sessionId);
      let released = false;
      return Promise.resolve({
        release() {
          if (!released) {
            released = true;
            activeSessions.delete(sessionId);
            releases.push(sessionId);
          }
          return Promise.resolve();
        },
      });
    },
    acquires,
    activeSessions,
    releases,
  };
}

describe("Deliverable 1: Hot-path query pushdown", () => {
  it("avoids full-history listMessages on activeMessages, compact, activity, driver-session, and resolveHarnessApproval", async () => {
    const inner = new MemorySessionStore();
    const { calls, store } = spyStore(inner);
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "s1" });
    const m1 = await sessions.appendMessage({
      parts: [{ text: "one", type: "text" }],
      role: "user",
      sessionId: "s1",
    });
    const m2 = await sessions.appendMessage({
      parts: [{ text: "two", type: "text" }],
      role: "assistant",
      sessionId: "s1",
    });
    const m3 = await sessions.appendMessage({
      parts: [{ text: "three", type: "text" }],
      role: "user",
      sessionId: "s1",
    });
    expect(m1.id).toBeTruthy();
    expect(m2.id).toBeTruthy();

    await compact(store, { summarize: async () => "summary" }, "s1", m3.id);
    const active = await sessions.activeMessages("s1");
    expect(active.map((m) => m.role)).toEqual(["summary", "user"]);
    expect(calls.listMessages).toBe(0);
    expect(calls.listActiveMessages).toBeGreaterThan(0);

    const recordActivity = createHarnessActivityRecorder({
      agentId: "coder",
      harness: "native",
      sessionId: "s1",
      store,
    });
    await recordActivity({
      id: "act-1",
      kind: "task",
      lifetime: "sandbox",
      status: "running",
      title: "Build",
    });
    expect(calls.listMessages).toBe(0);
    expect(calls.listMessagesPage).toBeGreaterThan(0);

    const authorization = createMemoryAuthorization();
    const permission = createHarnessPermission({
      agentId: "coder",
      authorization,
      profile: {
        allowedTools: [],
        disallowedTools: [],
        maxSteps: 10,
        mode: "scheduled",
        unresolved: "ask",
      },
      store,
    });
    await permission({
      input: {},
      sessionId: "s1",
      signal: new AbortController().signal,
      toolCallId: "tc-1",
      toolName: "Bash",
    });
    const [grant] = await authorization.listGrants({ state: "pending" });
    if (!grant) {
      throw new Error("Expected pending grant");
    }
    await resolveHarnessApproval(
      { agentId: "coder", authorization, store },
      "s1",
      grant.id,
      { approved: true, lifetime: "session" }
    );
    expect(calls.listMessages).toBe(0);
  });

  it("falls back cleanly when a custom store omits optional query methods", async () => {
    const inner = new MemorySessionStore();
    const minimal: SessionStore = {
      commit: (write) => inner.commit(write),
      getMessage: (id) => inner.getMessage(id),
      getSession: (id) => inner.getSession(id),
      listMessages: (sessionId) => inner.listMessages(sessionId),
    };
    const sessions = new Sessions({ store: minimal });
    await sessions.createSession({ id: "min" });
    await sessions.appendMessage({
      parts: [{ text: "first", type: "text" }],
      role: "user",
      sessionId: "min",
    });
    const m2 = await sessions.appendMessage({
      parts: [{ text: "second", type: "text" }],
      role: "user",
      sessionId: "min",
    });
    await compact(minimal, { summarize: async () => "sum" }, "min", m2.id);
    const active = await sessions.activeMessages("min");
    expect(active.map((m) => m.role)).toEqual(["summary", "user"]);
  });
});

describe("Deliverable 2: Cross-isolate CAS fencing, TurnLease, and detach()", () => {
  it("prevents silent clobber across isolates without store.transaction via expectedRevision CAS", async () => {
    const inner = new MemorySessionStore();
    let releaseRead!: () => void;
    const readBarrier = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let reads = 0;
    const base = nonTransactionalStore(inner);
    const racedStore: SessionStore = {
      ...base,
      getSession: async (id) => {
        const result = await base.getSession(id);
        if (result !== null) {
          reads += 1;
          if (reads === 2) {
            releaseRead();
          }
          await readBarrier;
        }
        return result;
      },
    };
    await new Sessions({ store: base }).createSession({
      id: "s-cas",
      title: "initial",
    });

    const isolateA = new Sessions({ store: racedStore });
    const isolateB = new Sessions({ store: racedStore });
    const results = await Promise.allSettled([
      isolateA.updateSession("s-cas", { title: "from-A" }),
      isolateB.updateSession("s-cas", { status: "archived" }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(SessionRevisionError);
  });

  it("enforces TurnLease across two SessionHarness isolates sharing a store", async () => {
    const store = new MemorySessionStore();
    const lease = createMemoryTurnLease();
    let finishFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const slowModel = createScriptedMockModel({
      stream: [
        {
          stream: new ReadableStream({
            async start(controller) {
              controller.enqueue({ id: "t1", type: "text-start" });
              controller.enqueue({
                delta: "working",
                id: "t1",
                type: "text-delta",
              });
              await gate;
              controller.enqueue({ id: "t1", type: "text-end" });
              controller.enqueue({
                finishReason: { raw: "stop", unified: "stop" },
                type: "finish",
                usage: {
                  inputTokens: {
                    cacheRead: undefined,
                    cacheWrite: undefined,
                    noCache: 1,
                    total: 1,
                  },
                  outputTokens: { reasoning: undefined, text: 1, total: 1 },
                },
              });
              controller.close();
            },
          }),
        },
      ],
    });
    const isolateA = new SessionHarness({
      model: slowModel,
      sessionId: "leased",
      store,
      turnLease: lease,
    });
    const isolateB = new SessionHarness({
      model: createScriptedMockModel({ stream: [textStreamResult("second")] }),
      sessionId: "leased",
      store,
      turnLease: lease,
    });

    const firstTurn = isolateA.generate("one");
    await vi.waitFor(() =>
      expect(lease.activeSessions.has("leased")).toBe(true)
    );

    const conflict = await isolateB.generate("two");
    expect(conflict.status).toBe("error");
    expect(conflict.parts).toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining("Turn lease already held"),
        type: "error",
      })
    );

    finishFirst();
    const completed = await firstTurn;
    expect(completed.status).toBe("complete");
    expect(lease.activeSessions.size).toBe(0);
    expect(lease.releases).toEqual(["leased"]);

    const resumed = await isolateB.generate("two-retry");
    expect(resumed.status).toBe("complete");
    await isolateA.detach();
    await isolateB.detach();
  });

  it("detach() preserves live sandbox activities and calls driver.detach instead of driver.close", async () => {
    const store = new MemorySessionStore();
    const closeSpy = vi.fn(async () => undefined);
    const detachSpy = vi.fn(async () => undefined);
    const sandboxActivity: HarnessActivity = {
      id: "sb-1",
      kind: "watch",
      lifetime: "sandbox",
      status: "running",
      title: "Dev server",
    };
    const sessionActivity: HarnessActivity = {
      id: "sess-1",
      kind: "task",
      lifetime: "session",
      status: "running",
      title: "One-shot lint",
    };
    const driver: HarnessTurnDriver = {
      capabilities: { detach: true, interruption: true, steering: false },
      close: closeSpy,
      detach: detachSpy,
      id: "cloud",
      async run(options) {
        await options.onSessionId("native-1");
        await options.onActivity(sandboxActivity);
        await options.onActivity(sessionActivity);
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta("ok");
          },
        };
      },
    };
    const session = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "cloud", id: "model" },
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "scheduled",
          unresolved: "deny",
        },
        sessionId: "s-detach",
        store,
      },
      driver
    );

    await session.generate("turn 1");
    await session.detach?.();

    expect(detachSpy).toHaveBeenCalledOnce();
    expect(closeSpy).not.toHaveBeenCalled();

    const activities = reduceHarnessActivities(
      await store.listMessages("s-detach")
    );
    expect(activities.find((a) => a.id === "sb-1")?.status).toBe("running");
    expect(activities.find((a) => a.id === "sess-1")?.status).toBe("unknown");
    expect(() => session.stream("after detach")).toThrow("closed");
  });
});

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
    expect(queue.push(4)).toBe(false);
    expect(await queue.enqueue(5)).toBe(false);
  });

  it("stops upstream iterator cleanly when consumer breaks out of transformStream", async () => {
    let upstreamClosed = false;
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
    for await (const event of stream) {
      if (event.type === "text-delta") {
        break;
      }
    }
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
        toolCallStreamResult("call-1", "echo", { q: "step1" }),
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
      maxPartBytes: 180,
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
});

describe("Deliverable 4: Deferred questions, expired session recovery, and MCP hardening", () => {
  it("suspends on a deferred question in SessionHarness and resumes cleanly in a second turn", async () => {
    const store = new MemorySessionStore();
    const requested: DeferredQuestionRequest[] = [];
    const askTool = createHarnessQuestionTool({
      mode: "deferred",
      onQuestionRequest: (req) => {
        requested.push(req);
      },
      sessionId: "s-q",
    });

    const model1 = createScriptedMockModel({
      stream: [
        toolCallStreamResult("q-call-1", "ask_user", {
          questions: [{ id: "env", question: "Deploy to staging or prod?" }],
        }),
        textStreamResult("should not run in turn 1"),
      ],
    });
    const harness1 = new SessionHarness({
      model: model1,
      sessionId: "s-q",
      store,
      tools: { ask_user: askTool },
    });

    const turn1 = harness1.stream("deploy");
    expect(await turn1.outcome).toBe("awaiting-question");
    expect((await turn1.message).status).toBe("complete");
    expect(model1.doStreamCalls).toHaveLength(1);
    expect(requested).toHaveLength(1);
    expect(requested[0]?.questionId).toBe("q-call-1");
    await harness1.detach();

    await resolveHarnessQuestion(
      {
        harness: "builtin",
        questions: requested[0]?.questions,
        store,
      },
      "s-q",
      "q-call-1",
      { answers: { env: ["staging"] }, outcome: "answered" }
    );

    const model2 = createScriptedMockModel({
      stream: [textStreamResult("Deploying to staging now.")],
    });
    const harness2 = new SessionHarness({
      model: model2,
      sessionId: "s-q",
      store,
      tools: { ask_user: askTool },
    });
    const turn2 = await harness2.generate("Answer: staging");
    expect(turn2.status).toBe("complete");
    expect(turn2.parts).toContainEqual({
      text: "Deploying to staging now.",
      type: "text",
    });
    await harness2.detach();
  });

  it("recovers from SessionExpiredError in createDriverSession without losing state or duplicating user input", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "s-exp" });
    await sessions.appendMessage({
      parts: [
        {
          harness: "remote",
          nativeSessionId: "stale-native-1",
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "s-exp",
    });

    const attempts: (string | undefined)[] = [];
    const driver: HarnessTurnDriver = {
      capabilities: {
        detach: true,
        interruption: true,
        resume: true,
        steering: false,
      },
      id: "remote",
      async run(options) {
        attempts.push(options.nativeSessionId);
        if (options.nativeSessionId === "stale-native-1") {
          throw new SessionExpiredError("stale-native-1");
        }
        await options.onSessionId("fresh-native-2");
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta(`recovered:${String(options.input)}`);
          },
        };
      },
    };

    const session = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "remote", id: "model" },
        onSessionExpired: ({ nativeSessionId }) =>
          `[reconnected from ${nativeSessionId}] continue`,
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "scheduled",
          unresolved: "deny",
        },
        sessionId: "s-exp",
        store,
      },
      driver
    );

    const reply = await session.generate("continue");
    expect(reply.status).toBe("complete");
    expect(reply.parts).toContainEqual({
      text: "recovered:[reconnected from stale-native-1] continue",
      type: "text",
    });
    expect(attempts).toEqual(["stale-native-1", undefined]);

    const history = await store.listMessages("s-exp");
    expect(history.filter((m) => m.role === "user")).toHaveLength(1);
    expect(
      history
        .flatMap((m) => m.parts)
        .filter((p) => p.type === "harness_session")
        .at(-1)
    ).toEqual({
      harness: "remote",
      nativeSessionId: "fresh-native-2",
      type: "harness_session",
    });
  });

  it("hardens McpClient with SSRF URL validation, dynamic resolveHeaders + redaction, timeouts, resource caps, and tracked relist cleanup", async () => {
    for (const blocked of [
      "file:///etc/passwd",
      "https://user:pass@mcp.example.com/mcp",
      "http://localhost:3000/mcp",
      "http://127.0.0.1/mcp",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5/mcp",
      "http://[::1]/mcp",
      "http://[::ffff:169.254.169.254]/mcp",
      "https://metadata.google.internal/mcp",
    ]) {
      expect(() => validateRemoteMcpUrl(blocked)).toThrow();
    }
    expect(
      validateRemoteMcpUrl("http://127.0.0.1:8080/mcp", {
        allowPrivateHosts: true,
      }).hostname
    ).toBe("127.0.0.1");

    createMCPClient.mockReset();
    createMCPClient.mockRejectedValueOnce(
      new Error("401 bearer-dynamic-secret")
    );
    const failing = new McpClient(
      {
        enabled: true,
        id: "dyn",
        transport: {
          headers: { "X-Static": "v1" },
          kind: "remote",
          protocol: "http",
          url: "https://mcp.example.com/mcp",
        },
      },
      {
        resolveHeaders: async () => ({
          Authorization: "bearer-dynamic-secret",
        }),
      }
    );
    await failing.connect();
    expect(failing.status).toBe("failed");
    expect(failing.error).toBe("401 [redacted]");
    expect(createMCPClient).toHaveBeenCalledWith(
      expect.objectContaining({
        transport: expect.objectContaining({
          headers: {
            Authorization: "bearer-dynamic-secret",
            "X-Static": "v1",
          },
        }),
      })
    );

    createMCPClient.mockReset();
    createMCPClient.mockImplementationOnce(() => new Promise(() => undefined));
    const timedOut = new McpClient(
      {
        enabled: true,
        id: "slow",
        transport: {
          kind: "remote",
          protocol: "http",
          url: "https://mcp.example.com/slow",
        },
      },
      { connectTimeoutMs: 25 }
    );
    await timedOut.connect();
    expect(timedOut.status).toBe("failed");
    expect(timedOut.error).toContain("timed out");

    createMCPClient.mockReset();
    createMCPClient.mockResolvedValueOnce({
      close: vi.fn(() => Promise.resolve()),
      onElicitationRequest: vi.fn(),
      readResource: vi.fn(async () => ({
        contents: [{ text: "a".repeat(200), uri: "file://huge" }],
      })),
      tools: () => Promise.resolve({}),
    });
    const capped = new McpClient(
      {
        enabled: true,
        id: "capped",
        transport: {
          kind: "remote",
          protocol: "http",
          url: "https://mcp.example.com/capped",
        },
      },
      { maxResourceBytes: 64 }
    );
    await capped.connect();
    await expect(capped.readResource("file://huge")).rejects.toThrow(
      RangeError
    );
    await capped.close();

    // Tracked #relist cleanup on close: stale notification relist must not overwrite closed state
    createMCPClient.mockReset();
    let resolveRelist!: (tools: Record<string, unknown>) => void;
    let toolsCallCount = 0;
    let transportRef: { onmessage?: (msg: unknown) => void } = {};
    createMCPClient.mockResolvedValueOnce({
      close: vi.fn(() => Promise.resolve()),
      onElicitationRequest: vi.fn(),
      tools: () => {
        toolsCallCount += 1;
        if (toolsCallCount === 1) {
          return Promise.resolve({});
        }
        return new Promise((resolve) => {
          resolveRelist = resolve;
        });
      },
    });
    const stdioClient = new McpClient(
      {
        enabled: true,
        id: "relist-close",
        transport: { command: "node", kind: "stdio" },
      },
      {
        spawnStdio: () => {
          transportRef = {};
          return transportRef as never;
        },
      }
    );
    const toolsEvents = vi.fn();
    stdioClient.on("tools", toolsEvents);
    await stdioClient.connect();
    transportRef.onmessage?.({ method: "notifications/tools/list_changed" });
    await vi.waitFor(() => expect(toolsCallCount).toBe(2));
    const closing = stdioClient.close();
    resolveRelist({
      late: tool({
        description: "late",
        execute: async () => "late",
        inputSchema: z.object({}),
      }),
    });
    await closing;
    expect(stdioClient.status).toBe("off");
    expect(stdioClient.tools()).toEqual({});
    expect(toolsEvents).not.toHaveBeenCalled();
  });
});
