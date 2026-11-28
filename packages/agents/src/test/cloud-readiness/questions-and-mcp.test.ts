import type {
  DeferredQuestionRequest,
  HarnessTurnDriver,
} from "@foundry/core/agents";
import { SessionExpiredError } from "@foundry/core/agents";
import { tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createMemoryAuthorization } from "../../authorization/authorization";
import { createDriverSession } from "../../harness/driver-session";
import {
  createHarnessQuestionTool,
  resolveHarnessQuestion,
} from "../../harness/question";
import { SessionHarness } from "../../harness/session-harness";
import { McpClient } from "../../mcp/client";
import { validateRemoteMcpUrl } from "../../mcp/url-guard";
import { toModelMessages } from "../../session/converter";
import { Sessions } from "../../session/sessions";
import { MemorySessionStore } from "../../store/memory";
import {
  createScriptedMockModel,
  textStreamResult,
  toolCallStreamResult,
} from "../helpers/mock-language-model";
import { textDelta } from "../helpers/stream-parts";

const { createMCPClient } = vi.hoisted(() => ({ createMCPClient: vi.fn() }));
vi.mock("@ai-sdk/mcp", () => ({
  createMCPClient,
  ElicitationRequestSchema: {},
}));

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

    await expect(
      resolveHarnessQuestion(
        { harness: "builtin", questions: requested[0]?.questions, store },
        "s-q",
        "unknown-question-id",
        { answers: { env: ["staging"] }, outcome: "answered" }
      )
    ).rejects.toThrow("No pending deferred question");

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

    await expect(
      resolveHarnessQuestion(
        { harness: "builtin", questions: requested[0]?.questions, store },
        "s-q",
        "q-call-1",
        { answers: { env: ["prod"] }, outcome: "answered" }
      )
    ).rejects.toThrow("already been resolved");

    const modelMessages = await toModelMessages(
      await new Sessions({ store }).activeMessages("s-q"),
      { ask_user: askTool }
    );
    expect(JSON.stringify(modelMessages)).toContain('"staging"');
    expect(JSON.stringify(modelMessages)).toContain('"answered"');

    const model2 = createScriptedMockModel({
      stream: [textStreamResult("Deploying to staging now.")],
    });
    const harness2 = new SessionHarness({
      model: model2,
      sessionId: "s-q",
      store,
      tools: { ask_user: askTool },
    });
    const turn2 = await harness2.generate("Continue");
    expect(turn2.status).toBe("complete");
    expect(turn2.parts).toContainEqual({
      text: "Deploying to staging now.",
      type: "text",
    });
    expect(JSON.stringify(model2.doStreamCalls[0]?.prompt)).toContain(
      '"staging"'
    );
    await harness2.detach();
  });

  it("refuses SessionExpiredError retry after a driver has already emitted output", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "s-exp-partial" });
    await sessions.appendMessage({
      parts: [
        {
          harness: "remote",
          nativeSessionId: "stale-native-partial",
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "s-exp-partial",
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
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta("partial-output");
            throw new SessionExpiredError("stale-native-partial");
          },
        };
      },
    };

    const session = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "remote", id: "model" },
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "scheduled",
          unresolved: "deny",
        },
        sessionId: "s-exp-partial",
        store,
      },
      driver
    );

    const reply = await session.generate("go");
    expect(reply.status).toBe("error");
    expect(attempts).toEqual(["stale-native-partial"]);
    expect(reply.parts.filter((p) => p.type === "text")).toEqual([
      { text: "partial-output", type: "text" },
    ]);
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
      "http://198.18.0.1/mcp",
      "http://198.19.255.254/mcp",
      "http://[::1]/mcp",
      "http://[::127.0.0.1]/mcp",
      "http://[::ffff:169.254.169.254]/mcp",
      "http://[::ffff:0:7f00:1]/mcp",
      "http://[64:ff9b::7f00:1]/mcp",
      "http://[fec0::1]/mcp",
      "https://metadata.google.internal/mcp",
    ]) {
      expect(() => validateRemoteMcpUrl(blocked)).toThrow();
    }
    expect(
      validateRemoteMcpUrl("https://[2001:4860:4860::8888]/mcp").hostname
    ).toBe("[2001:4860:4860::8888]");
    expect(validateRemoteMcpUrl("https://198.20.0.1/mcp").hostname).toBe(
      "198.20.0.1"
    );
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

    createMCPClient.mockReset();
    let resolveLateClient!: (client: {
      close: ReturnType<typeof vi.fn>;
      onElicitationRequest: ReturnType<typeof vi.fn>;
      tools: () => Promise<Record<string, unknown>>;
    }) => void;
    const stdioClose = vi.fn(() => Promise.resolve());
    createMCPClient.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLateClient = resolve;
        })
    );
    const timedOutStdio = new McpClient(
      {
        enabled: true,
        id: "slow-stdio",
        transport: { command: "node", kind: "stdio" },
      },
      {
        connectTimeoutMs: 25,
        spawnStdio: () => ({ close: stdioClose }) as never,
      }
    );
    await timedOutStdio.connect();
    expect(timedOutStdio.status).toBe("failed");
    expect(timedOutStdio.error).toContain("timed out");
    expect(stdioClose).toHaveBeenCalledTimes(1);
    const lateClose = vi.fn(() => Promise.resolve());
    resolveLateClient({
      close: lateClose,
      onElicitationRequest: vi.fn(),
      tools: () => Promise.resolve({}),
    });
    await vi.waitFor(() => expect(lateClose).toHaveBeenCalledTimes(1));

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

    createMCPClient.mockReset();
    let syncTransport: { onmessage?: (msg: unknown) => void } = {};
    createMCPClient.mockResolvedValueOnce({
      close: vi.fn(async () => {
        syncTransport.onmessage?.({
          method: "notifications/tools/list_changed",
        });
      }),
      onElicitationRequest: vi.fn(),
      tools: () => Promise.resolve({}),
    });
    const syncCloseClient = new McpClient(
      {
        enabled: true,
        id: "sync-relist-close",
        transport: { command: "node", kind: "stdio" },
      },
      {
        spawnStdio: () => {
          syncTransport = {};
          return syncTransport as never;
        },
      }
    );
    await syncCloseClient.connect();
    await syncCloseClient.close();
    expect(syncCloseClient.status).toBe("off");
  });
});
