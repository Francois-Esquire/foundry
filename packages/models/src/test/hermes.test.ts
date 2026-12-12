import type {
  HarnessPermissionProfile,
  StreamPart,
} from "@foundry/core/agents";
import {
  createHermesDriver as createPortableHermesDriver,
  encodeHermesModelId,
  HERMES_CAPABILITIES,
  HERMES_DEFAULT_POST_LOAD_DRAIN_MS,
  HERMES_DEFAULT_POST_PROMPT_SETTLE_MS,
  matchHermesFoundryMcpTool,
  resolveHermesArgv,
} from "@foundry/models/drivers/hermes";
import {
  createHermesDriver,
  createHermesTextGenerator,
  HERMES_DEFAULT_TEXT_TIMEOUT_MS,
  type HermesDriverOptions,
  hermesModels,
  hermesModelVendor,
  hermesProvider,
} from "@foundry/models/providers/hermes";
import { tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FakeAcpPeer, type FakeAcpPeerOptions } from "./helpers/fake-acp";
import { collect, runOptions } from "./helpers/fake-app-server";
import { describeTurnDriverContract } from "./helpers/turn-driver-contract";

const LOOPBACK_MCP_URL_PATTERN = /^http:\/\/127\.0\.0\.1:\d+\/mcp$/;

const PROFILE: HarnessPermissionProfile = {
  allowedTools: [],
  disallowedTools: [],
  maxSteps: 20,
  mode: "attended",
  unresolved: "ask",
};

const PERMISSION_OPTIONS = [
  { kind: "allow_once", name: "Allow once", optionId: "allow_once" },
  { kind: "allow_always", name: "Allow always", optionId: "allow_always" },
  { kind: "reject_once", name: "Deny", optionId: "deny" },
];

const HERMES_PEER_DEFAULTS: FakeAcpPeerOptions = {
  initExtra: {
    agentInfo: { name: "hermes-agent", version: "0.9.0" },
  },
  loadSession: true,
  models: {
    availableModels: [
      {
        description: "Provider: OpenRouter • current",
        modelId: "openrouter:moonshotai/kimi-k2.6",
        name: "moonshotai/kimi-k2.6",
      },
      {
        description: "Provider: OpenRouter",
        modelId: "openrouter:anthropic/claude-sonnet-4.6",
        name: "anthropic/claude-sonnet-4.6",
      },
    ],
    currentModelId: "openrouter:moonshotai/kimi-k2.6",
  },
  resumeSession: true,
};

function createHermesHarness(
  options: Partial<HermesDriverOptions> = {},
  peerOptions: FakeAcpPeerOptions = {}
) {
  const peers: FakeAcpPeer[] = [];
  const spawned: { argv: readonly string[]; cwd: string; env: unknown }[] = [];
  const driver = createHermesDriver({
    agentId: "agent-hermes",
    binPath: "/opt/foundry/bin/hermes-acp",
    cwd: "/workspace",
    spawn: async (argv, spawnOptions) => {
      spawned.push({ argv, cwd: spawnOptions.cwd, env: spawnOptions.env });
      const peer = new FakeAcpPeer({ ...HERMES_PEER_DEFAULTS, ...peerOptions });
      peers.push(peer);
      return peer;
    },
    ...options,
  });
  const peer = () => peers.at(-1) as FakeAcpPeer;
  const sent = (method: string) =>
    peer().messages.filter((message) => message.method === method);
  return { driver, peer, peers, sent, spawned };
}

describeTurnDriverContract("hermes", () => {
  const hermes = createHermesHarness(
    {
      mcpTransport: "acp",
      postLoadDrainMs: 0,
      postPromptSettleMs: 0,
    },
    { autoCancelOnSessionCancel: true, mcpAcp: true }
  );
  let mcpConnectionId: string | undefined;
  let emitChain: Promise<void> = Promise.resolve();

  return {
    driver: hermes.driver,
    emitLatePartAfterFinish(text) {
      emitChain = emitChain.then(() => {
        hermes.peer().emitUpdate({
          content: { text, type: "text" },
          sessionUpdate: "agent_message_chunk",
        });
      });
    },
    emitStderr(text) {
      hermes.peer().emitStderr(text);
    },
    emitTextAndFinish(text) {
      emitChain = emitChain.then(async () => {
        await hermes.peer().waitForPrompt();
        hermes.peer().emitUpdate({
          content: { text, type: "text" },
          sessionUpdate: "agent_message_chunk",
        });
        hermes.peer().finishPrompt("end_turn");
      });
    },
    failProcess() {
      hermes.peer().emitExit(1);
    },
    finishDeferredTurn() {
      hermes.peer().finishPrompt("cancelled");
    },
    async invokeHostTool(call) {
      await hermes.peer().waitForPrompt();
      if (mcpConnectionId === undefined) {
        const connected = await hermes.peer().requestClient("mcp/connect", {
          serverId: "foundry",
        });
        mcpConnectionId = (connected.result as { connectionId: string })
          .connectionId;
        await hermes.peer().requestClient("mcp/message", {
          connectionId: mcpConnectionId,
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "fake-hermes", version: "0.9.0" },
            protocolVersion: "2025-03-26",
          },
        });
        hermes.peer().notifyClient("mcp/message", {
          connectionId: mcpConnectionId,
          method: "notifications/initialized",
        });
      }
      await hermes.peer().requestClient("mcp/message", {
        connectionId: mcpConnectionId,
        method: "tools/call",
        params: {
          _meta: { toolCallId: call.toolCallId },
          arguments: call.input,
          name: call.toolName,
        },
      });
    },
    isChildKilled: () => hermes.peers.some((entry) => entry.killed),
    profile: PROFILE,
  };
});

describe("Hermes ACP turn driver, model discovery, and text generator", () => {
  it("sweeps Hermes capabilities, binary argv, provider:model encoding, load-only policy, settle/drain windows, real MCP wire matching, and fail-closed guards", async () => {
    expect(HERMES_CAPABILITIES.supportedRuntimeModes).toEqual([
      "approval-required",
    ]);
    expect(HERMES_CAPABILITIES.deferredApprovals).toBe(false);
    expect(HERMES_DEFAULT_POST_PROMPT_SETTLE_MS).toBe(250);
    expect(HERMES_DEFAULT_POST_LOAD_DRAIN_MS).toBe(100);
    expect(HERMES_DEFAULT_TEXT_TIMEOUT_MS).toBe(120_000);

    expect(resolveHermesArgv("/opt/foundry/bin/hermes-acp")).toEqual([]);
    expect(resolveHermesArgv("hermes-acp")).toEqual([]);
    expect(resolveHermesArgv("C:\\bin\\hermes-acp.exe")).toEqual([]);
    expect(resolveHermesArgv("/usr/local/bin/hermes")).toEqual(["acp"]);
    expect(resolveHermesArgv("hermes")).toEqual(["acp"]);
    expect(resolveHermesArgv("C:\\bin\\hermes.exe")).toEqual(["acp"]);
    expect(resolveHermesArgv("hermes", ["acp", "--verbose"])).toEqual([
      "acp",
      "--verbose",
    ]);

    expect(
      encodeHermesModelId("anthropic/claude-sonnet-4.6", "openrouter")
    ).toBe("openrouter:anthropic/claude-sonnet-4.6");
    expect(encodeHermesModelId("minimax/minimax-m2.5:free", "openrouter")).toBe(
      "openrouter:minimax/minimax-m2.5:free"
    );
    expect(encodeHermesModelId("qwen2.5:7b", "openrouter")).toBe(
      "openrouter:qwen2.5:7b"
    );
    expect(encodeHermesModelId("ft:gpt-4o:org:x", "openai")).toBe(
      "openai:ft:gpt-4o:org:x"
    );
    expect(
      encodeHermesModelId(
        "openrouter:anthropic/claude-sonnet-4.6",
        "openrouter"
      )
    ).toBe("openrouter:anthropic/claude-sonnet-4.6");
    expect(
      encodeHermesModelId("anthropic:claude-sonnet-4.6", "openrouter")
    ).toBe("anthropic:claude-sonnet-4.6");
    expect(encodeHermesModelId("anthropic/claude-sonnet-4.6")).toBe(
      "anthropic/claude-sonnet-4.6"
    );

    expect(hermesModelVendor("openrouter:qwen2.5:7b")).toBe("openrouter");
    expect(hermesModelVendor("qwen2.5:7b")).toBe("hermes");
    expect(hermesModelVendor("ft:gpt-4o:org:x")).toBe("hermes");
    expect(hermesModelVendor("anthropic:claude-sonnet-4.6")).toBe("anthropic");

    const registeredSet = new Set(["lookup", "read-file"]);
    expect(
      matchHermesFoundryMcpTool(
        { kind: "other", title: "mcp_foundry_lookup", toolCallId: "tc-1" },
        "foundry",
        registeredSet
      ),
      "matches real Hermes single-underscore mcp_foundry_<tool> wire notification"
    ).toBe("lookup");
    expect(
      matchHermesFoundryMcpTool(
        {
          kind: "other",
          title: "mcp_editor_foundry_deadbeef_read_file",
          toolCallId: "tc-2",
        },
        "foundry",
        registeredSet
      ),
      "matches sanitized editor_foundry_<8hex> wire notification"
    ).toBe("read-file");
    expect(
      matchHermesFoundryMcpTool(
        {
          kind: "execute",
          title: "terminal: mcp_foundry_lookup",
          toolCallId: "tc-3",
        },
        "foundry",
        registeredSet
      ),
      "rejects spoofed terminal command title"
    ).toBeUndefined();
    expect(
      matchHermesFoundryMcpTool(
        { kind: "other", title: "mcp_other_lookup", toolCallId: "tc-4" },
        "foundry",
        registeredSet
      ),
      "rejects foreign MCP server"
    ).toBeUndefined();
    expect(
      matchHermesFoundryMcpTool(
        {
          _meta: { serverId: "other" },
          kind: "other",
          title: "mcp_foundry_lookup",
          toolCallId: "tc-5",
        },
        "foundry",
        registeredSet
      ),
      "rejects conflicting foreign _meta provenance"
    ).toBeUndefined();

    const hermesCli = createHermesHarness({
      binPath: "/usr/local/bin/hermes",
      modelId: "anthropic/claude-sonnet-4.6",
      postPromptSettleMs: 120,
      upstreamProvider: "openrouter",
    });
    expect(hermesCli.driver.id).toBe("hermes");
    expect(hermesCli.driver.capabilities.supportedRuntimeModes).toEqual([
      "approval-required",
    ]);
    expect(hermesCli.driver.capabilities.deferredApprovals).toBe(false);

    await expect(
      hermesCli.driver.run(
        runOptions({
          input: "Disallowed native tool",
          profile: { ...PROFILE, disallowedTools: ["write_file"] },
        })
      ),
      "fails closed when disallowedTools targets a native Hermes tool"
    ).rejects.toThrow('disallowed native tool "write_file"');
    expect(
      hermesCli.spawned,
      "never spawns child when native disallowedTools fails closed"
    ).toHaveLength(0);

    const firstStream = await hermesCli.driver.run(
      runOptions({ input: "Check repo", profile: PROFILE })
    );
    const firstPartsPromise = collect(firstStream);
    await hermesCli.peer().waitForPrompt();

    expect(hermesCli.spawned[0]?.argv, "hermes binary appends acp").toEqual([
      "/usr/local/bin/hermes",
      "acp",
    ]);
    expect(
      hermesCli.sent("session/set_model"),
      "encodes provider:model for session/set_model"
    ).toEqual([
      expect.objectContaining({
        params: {
          modelId: "openrouter:anthropic/claude-sonnet-4.6",
          sessionId: "acp-session-1",
        },
      }),
    ]);

    hermesCli.peer().emitUpdate({
      content: { text: "hermes reply", type: "text" },
      sessionUpdate: "agent_message_chunk",
    });
    hermesCli.peer().finishPrompt("end_turn");
    hermesCli.peer().emitUpdate({
      sessionUpdate: "usage_update",
      usage: {
        cachedReadTokens: 16,
        inputTokens: 200,
        outputTokens: 64,
        thoughtTokens: 10,
        totalTokens: 264,
      },
    });
    const firstParts = (await firstPartsPromise) as StreamPart[];
    expect(
      firstParts.at(-1),
      "postPromptSettleMs captures trailing usage_update"
    ).toMatchObject({
      finishReason: "stop",
      totalUsage: {
        inputTokenDetails: { cacheReadTokens: 16 },
        inputTokens: 200,
        outputTokenDetails: { reasoningTokens: 10 },
        outputTokens: 64,
        totalTokens: 264,
      },
      type: "finish",
    });
    await hermesCli.driver.close?.();

    const loaded = createHermesHarness(
      { postLoadDrainMs: 80, postPromptSettleMs: 0 },
      {
        loadAsyncReplayUpdates: [
          {
            delayMs: 5,
            update: {
              content: { text: "replayed-history-1", type: "text" },
              sessionUpdate: "agent_message_chunk",
            },
          },
          {
            delayMs: 15,
            update: {
              content: { text: "replayed-history-2", type: "text" },
              sessionUpdate: "agent_message_chunk",
            },
          },
        ],
        loadSession: true,
        resumeSession: true,
      }
    );
    const loadedStream = await loaded.driver.run(
      runOptions({
        input: "Continue work",
        nativeSessionId: "hermes-sess-77",
        profile: PROFILE,
      })
    );
    const loadedPartsPromise = collect(loadedStream);
    await loaded.peer().waitForPrompt();

    expect(
      loaded.sent("session/load"),
      "prefers session/load even when resumeSession is advertised"
    ).toHaveLength(1);
    expect(
      loaded.sent("session/resume"),
      "never calls session/resume when session/load succeeds"
    ).toHaveLength(0);

    loaded.peer().emitUpdate({
      content: { text: "fresh-live-turn", type: "text" },
      sessionUpdate: "agent_message_chunk",
    });
    loaded.peer().finishPrompt("end_turn");
    const loadedParts = (await loadedPartsPromise) as StreamPart[];
    expect(
      loadedParts
        .filter((part) => part.type === "text-delta")
        .map((part) => part.text),
      "postLoadDrainMs suppresses async Hermes history replay chunks"
    ).toEqual(["fresh-live-turn"]);
    await loaded.driver.close?.();

    const nullLoad = createHermesHarness(
      { postLoadDrainMs: 0, postPromptSettleMs: 0 },
      { loadResultOverride: null, loadSession: true, resumeSession: true }
    );
    await expect(
      nullLoad.driver.run(
        runOptions({ nativeSessionId: "missing-hermes-99", profile: PROFILE })
      ),
      "null session/load throws SessionExpiredError without calling session/resume"
    ).rejects.toMatchObject({
      code: "SESSION_EXPIRED",
      name: "SessionExpiredError",
      nativeSessionId: "missing-hermes-99",
    });
    expect(nullLoad.sent("session/load")).toHaveLength(1);
    expect(nullLoad.sent("session/resume")).toHaveLength(0);
    await nullLoad.driver.close?.();

    const resumeOnly = createHermesHarness(
      { postLoadDrainMs: 0, postPromptSettleMs: 0 },
      { loadSession: false, resumeSession: true }
    );
    await expect(
      resumeOnly.driver.run(
        runOptions({ nativeSessionId: "resume-only-1", profile: PROFILE })
      ),
      "resume-only capabilities never call session/resume when allowResumeSession is false"
    ).rejects.toMatchObject({
      code: "SESSION_EXPIRED",
      name: "SessionExpiredError",
      nativeSessionId: "resume-only-1",
    });
    expect(resumeOnly.sent("session/load")).toHaveLength(0);
    expect(resumeOnly.sent("session/resume")).toHaveLength(0);
    await resumeOnly.driver.close?.();

    const loadMethodNotFound = createHermesHarness(
      { postLoadDrainMs: 0, postPromptSettleMs: 0 },
      {
        loadError: { code: -32_601, message: "Method not found" },
        loadSession: true,
        resumeSession: true,
      }
    );
    await expect(
      loadMethodNotFound.driver.run(
        runOptions({ nativeSessionId: "load-32601-1", profile: PROFILE })
      ),
      "-32601 from session/load throws SessionExpiredError without falling back to session/resume"
    ).rejects.toMatchObject({
      code: "SESSION_EXPIRED",
      name: "SessionExpiredError",
      nativeSessionId: "load-32601-1",
    });
    expect(loadMethodNotFound.sent("session/load")).toHaveLength(1);
    expect(loadMethodNotFound.sent("session/resume")).toHaveLength(0);
    await loadMethodNotFound.driver.close?.();

    const permissionCalls: string[] = [];
    const executedInputs: unknown[] = [];
    const mcpLocal = createHermesHarness(
      { postLoadDrainMs: 0, postPromptSettleMs: 0 },
      { mcpAcp: false, mcpHttp: false }
    );
    const localMcpStream = await mcpLocal.driver.run(
      runOptions({
        permission: async (request) => {
          permissionCalls.push(request.toolName);
          if (request.toolName === "lookup") {
            return {
              behavior: "allow",
              updatedInput: { query: "authorized-query" },
            };
          }
          return { behavior: "deny", message: "Foreign tool blocked" };
        },
        profile: { ...PROFILE, maxSteps: 1 },
        tools: {
          lookup: tool({
            description: "Look up facts",
            execute: async (input) => {
              executedInputs.push(input);
              return `found:${input.query}`;
            },
            inputSchema: z.object({ query: z.string() }),
          }),
        },
      })
    );
    const localMcpPartsPromise = collect(localMcpStream);
    await mcpLocal.peer().waitForPrompt();

    expect(
      mcpLocal.peer().lastMcpServers,
      "defaults local Hermes driver to HTTP MCP transport"
    ).toEqual([
      expect.objectContaining({
        name: "foundry",
        type: "http",
        url: expect.stringMatching(LOOPBACK_MCP_URL_PATTERN),
      }),
    ]);

    const hermesFoundryHop = await mcpLocal
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: {
          name: "mcp__editor_foundry_a1b2c3d4__lookup",
          rawInput: { query: "raw" },
          toolCallId: "hermes-hop-1",
        },
      });
    expect(
      hermesFoundryHop.result,
      "auto-allows editor_foundry_<8hex> MCP transport hop"
    ).toEqual({
      outcome: { optionId: "allow_once", outcome: "selected" },
    });
    expect(
      permissionCalls,
      "single-authority rule avoids double-prompting on Foundry MCP hop"
    ).toEqual([]);

    mcpLocal.peer().emitUpdate({
      kind: "other",
      rawInput: { query: "raw" },
      sessionUpdate: "tool_call",
      title: "mcp_foundry_lookup",
      toolCallId: "tc-hermes-real-1",
    });

    const httpServer = mcpLocal.peer().lastMcpServers[0] as {
      headers: { name: string; value: string }[];
      url: string;
    };
    const authHeader =
      httpServer.headers.find((h) => h.name === "Authorization")?.value ?? "";
    const initHttp = await fetch(httpServer.url, {
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name: "hermes", version: "0.9.0" },
          protocolVersion: "2025-03-26",
        },
      }),
      headers: {
        accept: "application/json, text/event-stream",
        authorization: authHeader,
        "content-type": "application/json",
      },
      method: "POST",
    });
    const mcpSessionId = initHttp.headers.get("mcp-session-id") ?? "";
    await fetch(httpServer.url, {
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
      headers: {
        accept: "application/json, text/event-stream",
        authorization: authHeader,
        "content-type": "application/json",
        "mcp-session-id": mcpSessionId,
      },
      method: "POST",
    });
    const callHttp = await fetch(httpServer.url, {
      body: JSON.stringify({
        id: 2,
        jsonrpc: "2.0",
        method: "tools/call",
        params: {
          arguments: { query: "raw" },
          name: "lookup",
        },
      }),
      headers: {
        accept: "application/json, text/event-stream",
        authorization: authHeader,
        "content-type": "application/json",
        "mcp-session-id": mcpSessionId,
      },
      method: "POST",
    });
    expect(await callHttp.text()).toContain("found:authorized-query");
    expect(executedInputs).toEqual([{ query: "authorized-query" }]);
    expect(permissionCalls).toEqual(["lookup"]);

    mcpLocal.peer().emitUpdate({
      kind: "other",
      sessionUpdate: "tool_call_update",
      status: "completed",
      toolCallId: "tc-hermes-real-1",
    });
    mcpLocal.peer().finishPrompt("end_turn");
    const localMcpParts = (await localMcpPartsPromise) as StreamPart[];
    expect(
      localMcpParts.at(-1),
      "real Hermes mcp_foundry_<tool> wire notifications do not double-count against maxSteps: 1"
    ).toMatchObject({
      finishReason: "stop",
      type: "finish",
    });

    const foreignStream = await mcpLocal.driver.run(
      runOptions({
        nativeSessionId: "acp-session-1",
        permission: async (request) => {
          permissionCalls.push(request.toolName);
          return { behavior: "deny", message: "Foreign tool blocked" };
        },
        profile: PROFILE,
        tools: {
          lookup: tool({
            description: "Look up facts",
            execute: async () => "unused",
            inputSchema: z.object({ query: z.string() }),
          }),
        },
      })
    );
    const foreignPartsPromise = collect(foreignStream);
    await mcpLocal.peer().waitForPrompt();
    const foreignHermesHop = await mcpLocal
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: {
          name: "mcp__editor_other_a1b2c3d4__lookup",
          rawInput: { query: "raw" },
          toolCallId: "hermes-foreign-1",
        },
      });
    expect(
      foreignHermesHop.result,
      "foreign editor_other_<8hex> stays gated by permission callback"
    ).toEqual({
      outcome: { optionId: "deny", outcome: "selected" },
    });
    expect(permissionCalls).toEqual([
      "lookup",
      "mcp__editor_other_a1b2c3d4__lookup",
    ]);
    mcpLocal.peer().finishPrompt("end_turn");
    await foreignPartsPromise;
    await mcpLocal.driver.close?.();

    const stdioFallback = createHermesHarness(
      { mcpTransport: "stdio", postLoadDrainMs: 0, postPromptSettleMs: 0 },
      { mcpAcp: false, mcpHttp: false }
    );
    const stdioStream = await stdioFallback.driver.run(
      runOptions({
        profile: { ...PROFILE, disallowedTools: ["ping"] },
        tools: {
          ping: tool({
            execute: async () => "pong",
            inputSchema: z.object({}),
          }),
        },
      })
    );
    const stdioParts = collect(stdioStream);
    await stdioFallback.peer().waitForPrompt();
    expect(
      stdioFallback.peer().lastMcpServers,
      "supports stdio MCP fallback and allows disallowedTools targeting registered host tools"
    ).toEqual([
      expect.objectContaining({
        command: expect.any(String),
        name: "foundry",
      }),
    ]);
    stdioFallback.peer().finishPrompt("end_turn");
    await stdioParts;
    await stdioFallback.driver.close?.();

    const sandboxDriver = createPortableHermesDriver({
      agentId: "agent-sandbox",
      binPath: "/opt/foundry/bin/hermes-acp",
      cwd: "/workspace",
      mcpTransport: "acp",
      postLoadDrainMs: 0,
      postPromptSettleMs: 0,
      spawn: async () =>
        new FakeAcpPeer({ ...HERMES_PEER_DEFAULTS, mcpAcp: false }),
    });
    await expect(
      sandboxDriver.run(
        runOptions({
          profile: PROFILE,
          tools: {
            delegate: tool({
              execute: async () => "ok",
              inputSchema: z.object({}),
            }),
          },
        })
      ),
      "sandbox mcpTransport acp fails closed when host tools are attached and Hermes lacks mcpAcp"
    ).rejects.toThrow('mcpTransport "acp"');
    await sandboxDriver.close?.();
  });

  it("discovers models with hermesModels (sanitizing errors), wires hermesProvider, and runs createHermesTextGenerator", async () => {
    await expect(
      hermesModels({ env: {} }),
      "hermesModels requires HOME or HERMES_HOME"
    ).rejects.toThrow("HOME or HERMES_HOME");

    const secretErr = await hermesModels({
      env: { HERMES_HOME: "/tmp/hermes-home" },
      spawn: async () =>
        new FakeAcpPeer({
          initError: {
            code: -32_000,
            message: "upstream Bearer sk-secret-leak-123",
          },
        }),
    }).catch((error: unknown) => error);
    expect(secretErr).toBeInstanceOf(Error);
    expect((secretErr as Error).message).toBe(
      "Hermes ACP could not list models."
    );
    expect((secretErr as Error).cause).toBeUndefined();

    const discoverySpawned: (readonly string[])[] = [];
    const discovered = await hermesModels({
      binPath: "/usr/local/bin/hermes",
      env: { HERMES_HOME: "/tmp/hermes-home" },
      spawn: async (argv) => {
        discoverySpawned.push(argv);
        return new FakeAcpPeer({
          models: {
            availableModels: [
              {
                description: "Provider: OpenRouter",
                modelId: "openrouter:anthropic/claude-sonnet-4.6",
                name: "anthropic/claude-sonnet-4.6",
              },
              {
                description: "Local Ollama",
                modelId: "qwen2.5:7b",
                name: "qwen2.5:7b",
              },
              {
                description: "Provider: OpenRouter • current",
                modelId: "openrouter:moonshotai/kimi-k2.6",
                name: "moonshotai/kimi-k2.6",
              },
            ],
            currentModelId: "openrouter:moonshotai/kimi-k2.6",
          },
        });
      },
    });
    expect(discoverySpawned).toEqual([["/usr/local/bin/hermes", "acp"]]);
    expect(
      discovered.map((row) => ({
        id: row.id,
        label: row.label,
        modelId: row.modelId,
        vendor: row.vendor,
      })),
      "orders currentModelId first and classifies non-provider colon models as vendor hermes"
    ).toEqual([
      {
        id: "openrouter:moonshotai/kimi-k2.6",
        label: "moonshotai/kimi-k2.6",
        modelId: "openrouter:moonshotai/kimi-k2.6",
        vendor: "openrouter",
      },
      {
        id: "openrouter:anthropic/claude-sonnet-4.6",
        label: "anthropic/claude-sonnet-4.6",
        modelId: "openrouter:anthropic/claude-sonnet-4.6",
        vendor: "openrouter",
      },
      {
        id: "qwen2.5:7b",
        label: "qwen2.5:7b",
        modelId: "qwen2.5:7b",
        vendor: "hermes",
      },
    ]);

    const provider = hermesProvider({
      config: { available: true, binPath: "/opt/foundry/bin/hermes-acp" },
      defaults: { text: discovered[0]?.id },
      id: "hermes",
      models: discovered,
    });
    expect(provider.available).toBe(true);
    expect(provider.id).toBe("hermes");
    expect(provider.models).toHaveLength(3);
    expect(provider.turnLimit).toBe("unsupported");
    expect(provider.textGenerator).toBeDefined();
    expect(hermesProvider().available).toBe(false);

    const peers: FakeAcpPeer[] = [];
    const genSpawned: {
      argv: readonly string[];
      env: Readonly<Record<string, string>>;
    }[] = [];
    const generator = createHermesTextGenerator({
      binPath: "/usr/local/bin/hermes",
      env: { HERMES_YOLO_MODE: "1", OPENROUTER_API_KEY: "test-key" },
      postPromptSettleMs: 100,
      spawn: async (argv, spawnOptions) => {
        genSpawned.push({ argv, env: spawnOptions.env });
        const peer = new FakeAcpPeer(HERMES_PEER_DEFAULTS);
        peers.push(peer);
        peer.waitForPrompt().then(() => {
          const promptText = (
            peer.messages.find((m) => m.method === "session/prompt")?.params as
              | { prompt?: { text?: string }[] }
              | undefined
          )?.prompt?.[0]?.text;
          const reply = promptText?.includes("Return only JSON")
            ? '```json\n{"ok":true,"count":3}\n```'
            : "hermes generated text";
          peer.emitUpdate({
            content: { text: reply, type: "text" },
            sessionUpdate: "agent_message_chunk",
          });
          peer.finishPrompt("end_turn");
          peer.emitUpdate({
            sessionUpdate: "usage_update",
            usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
          });
        });
        return peer;
      },
      upstreamProvider: "openrouter",
    });

    const textResult = await generator.generate({
      modelId: "qwen2.5:7b",
      prompt: "Say hello",
    });
    expect(genSpawned[0]?.argv).toEqual(["/usr/local/bin/hermes", "acp"]);
    expect(genSpawned[0]?.env.HERMES_YOLO_MODE).toBeUndefined();
    expect(textResult.text).toBe("hermes generated text");
    expect(textResult.usage).toMatchObject({
      inputTokens: 80,
      outputTokens: 20,
      totalTokens: 100,
    });
    expect(
      peers[0]?.messages.filter((m) => m.method === "session/set_model")
    ).toEqual([
      expect.objectContaining({
        params: {
          modelId: "openrouter:qwen2.5:7b",
          sessionId: "acp-session-1",
        },
      }),
    ]);

    const objectResult = await generator.generateObject({
      prompt: "Return status",
      schema: z.object({ count: z.number(), ok: z.boolean() }),
    });
    expect(objectResult.output).toEqual({ count: 3, ok: true });
  });
});
