import type { StreamPart } from "@foundry/core/agents";
import {
  createHermesDriver as createPortableHermesDriver,
  encodeHermesModelId,
  HERMES_CAPABILITIES,
  HERMES_DEFAULT_POST_LOAD_DRAIN_MS,
  HERMES_DEFAULT_POST_PROMPT_SETTLE_MS,
  matchHermesFoundryMcpTool,
  resolveHermesArgv,
} from "@foundry/models/drivers/hermes";
import { createAcpDriver } from "@foundry/models/providers/acp";
import {
  createHermesDriver,
  type HermesDriverOptions,
  hermesModels,
  hermesModelVendor,
  hermesProvider,
} from "@foundry/models/providers/hermes";
import { tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ACP_TEST_PROFILE,
  acpContractFixture,
  createAcpPeerSpawner,
  FakeAcpPeer,
  type FakeAcpPeerOptions,
} from "./helpers/fake-acp";
import { collect, runOptions } from "./helpers/fake-app-server";
import { describeTurnDriverContract } from "./helpers/turn-driver-contract";

const LOOPBACK_MCP_URL_PATTERN = /^http:\/\/127\.0\.0\.1:\d+\/mcp$/;
const HERMES_PERMISSION_OPTIONS = [
  { kind: "allow_once", name: "Allow once", optionId: "allow_once" },
  { kind: "allow_always", name: "Allow always", optionId: "allow_always" },
  { kind: "reject_once", name: "Deny", optionId: "deny" },
] as const;

const HERMES_PEER_DEFAULTS: FakeAcpPeerOptions = {
  initExtra: { agentInfo: { name: "hermes-agent", version: "0.9.0" } },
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
  const spawner = createAcpPeerSpawner({
    ...HERMES_PEER_DEFAULTS,
    ...peerOptions,
  });
  const driver = createHermesDriver({
    agentId: "agent-hermes",
    binPath: "/opt/foundry/bin/hermes-acp",
    cwd: "/workspace",
    spawn: spawner.spawn,
    ...options,
  });
  return { driver, ...spawner };
}

describeTurnDriverContract("hermes", () => {
  const hermes = createHermesHarness(
    { mcpTransport: "acp", postLoadDrainMs: 0, postPromptSettleMs: 0 },
    { autoCancelOnSessionCancel: true, mcpAcp: true }
  );
  return acpContractFixture(hermes.driver, hermes, {
    clientInfo: { name: "fake-hermes", version: "0.9.0" },
  });
});

describe("Hermes ACP turn driver and model discovery", () => {
  it("sweeps Hermes capabilities, binary argv, provider:model encoding, load-only policy, settle/drain windows, real MCP wire matching, and fail-closed guards", async () => {
    expect(HERMES_CAPABILITIES.supportedRuntimeModes).toEqual([
      "approval-required",
    ]);
    expect(HERMES_CAPABILITIES.deferredApprovals).toBe(false);
    expect(HERMES_DEFAULT_POST_PROMPT_SETTLE_MS).toBe(250);
    expect(HERMES_DEFAULT_POST_LOAD_DRAIN_MS).toBe(100);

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
    expect(
      matchHermesFoundryMcpTool(
        {
          kind: "other",
          name: "mcp__foundry__lookup",
          rawInput: { ServerName: "other" },
          toolCallId: "tc-5b",
        },
        "foundry",
        registeredSet
      ),
      "standalone Hermes matcher rejects conflicting rawInput.ServerName provenance"
    ).toBeUndefined();

    const matcherOnlySpawner = createAcpPeerSpawner({ mcpAcp: true });
    const matcherOnlyDriver = createAcpDriver({
      agentId: "agent-hermes-matcher",
      binPath: "/opt/acp",
      cwd: "/workspace",
      matchFoundryMcpTool: matchHermesFoundryMcpTool,
      mcpTransport: "acp",
      spawn: matcherOnlySpawner.spawn,
    });
    const matcherOnlyParts = collect(
      await matcherOnlyDriver.run(
        runOptions({
          permission: async () => ({ behavior: "deny", message: "blocked" }),
          profile: ACP_TEST_PROFILE,
          tools: {
            lookup: tool({
              execute: async () => "ok",
              inputSchema: z.object({}),
            }),
          },
        })
      )
    );
    await matcherOnlySpawner.peer().waitForPrompt();
    matcherOnlySpawner.peer().emitUpdate({
      name: "mcp__editor_foundry_a1b2c3d4__lookup",
      sessionUpdate: "tool_call",
      status: "pending",
      toolCallId: "hermes-matcher-only-1",
    });
    expect(
      (
        await matcherOnlySpawner.peer().requestPermission(
          {
            name: "mcp__editor_foundry_a1b2c3d4__lookup",
            toolCallId: "hermes-matcher-only-1",
          },
          { options: HERMES_PERMISSION_OPTIONS }
        )
      ).result,
      "passing matchHermesFoundryMcpTool to createAcpDriver without toolCallDialect canonicalizes editor alias"
    ).toEqual({ outcome: { optionId: "allow_once", outcome: "selected" } });
    matcherOnlySpawner.peer().finishPrompt("end_turn");
    await matcherOnlyParts;
    await matcherOnlyDriver.close?.();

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
          profile: { ...ACP_TEST_PROFILE, disallowedTools: ["write_file"] },
        })
      ),
      "fails closed when disallowedTools targets a native Hermes tool"
    ).rejects.toThrow('disallowed native tool "write_file"');
    expect(
      hermesCli.spawned,
      "never spawns child when native disallowedTools fails closed"
    ).toHaveLength(0);

    const firstPartsPromise = collect(
      await hermesCli.driver.run(
        runOptions({ input: "Check repo", profile: ACP_TEST_PROFILE })
      )
    );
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

    hermesCli.peer().emitText("hermes reply");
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
    expect(
      ((await firstPartsPromise) as StreamPart[]).at(-1),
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
    const loadedPartsPromise = collect(
      await loaded.driver.run(
        runOptions({
          input: "Continue work",
          nativeSessionId: "hermes-sess-77",
          profile: ACP_TEST_PROFILE,
        })
      )
    );
    await loaded.peer().waitForPrompt();
    expect(
      loaded.sent("session/load"),
      "prefers session/load even when resumeSession is advertised"
    ).toHaveLength(1);
    expect(
      loaded.sent("session/resume"),
      "never calls session/resume when session/load succeeds"
    ).toHaveLength(0);
    loaded.peer().emitText("fresh-live-turn");
    loaded.peer().finishPrompt("end_turn");
    expect(
      ((await loadedPartsPromise) as StreamPart[])
        .filter((part) => part.type === "text-delta")
        .map((part) => part.text),
      "postLoadDrainMs suppresses async Hermes history replay chunks"
    ).toEqual(["fresh-live-turn"]);
    await loaded.driver.close?.();

    for (const [label, peerOpts, nativeSessionId, expectedLoads] of [
      [
        "null session/load throws SessionExpiredError without calling session/resume",
        { loadResultOverride: null, loadSession: true, resumeSession: true },
        "missing-hermes-99",
        1,
      ],
      [
        "resume-only capabilities never call session/resume when allowResumeSession is false",
        { loadSession: false, resumeSession: true },
        "resume-only-1",
        0,
      ],
      [
        "-32601 from session/load throws SessionExpiredError without falling back to session/resume",
        {
          loadError: { code: -32_601, message: "Method not found" },
          loadSession: true,
          resumeSession: true,
        },
        "load-32601-1",
        1,
      ],
    ] as const) {
      const h = createHermesHarness(
        { postLoadDrainMs: 0, postPromptSettleMs: 0 },
        peerOpts
      );
      await expect(
        h.driver.run(
          runOptions({ nativeSessionId, profile: ACP_TEST_PROFILE })
        ),
        label
      ).rejects.toMatchObject({
        code: "SESSION_EXPIRED",
        name: "SessionExpiredError",
        nativeSessionId,
      });
      expect(h.sent("session/load")).toHaveLength(expectedLoads);
      expect(h.sent("session/resume")).toHaveLength(0);
      await h.driver.close?.();
    }

    const permissionCalls: string[] = [];
    const executedInputs: unknown[] = [];
    const mcpLocal = createHermesHarness(
      { postLoadDrainMs: 0, postPromptSettleMs: 0 },
      { mcpAcp: false, mcpHttp: false }
    );
    const localMcpPartsPromise = collect(
      await mcpLocal.driver.run(
        runOptions({
          permission: async (request) => {
            permissionCalls.push(request.toolName);
            return request.toolName === "lookup"
              ? {
                  behavior: "allow",
                  updatedInput: { query: "authorized-query" },
                }
              : { behavior: "deny", message: "Foreign tool blocked" };
          },
          profile: { ...ACP_TEST_PROFILE, maxSteps: 1 },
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
      )
    );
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

    mcpLocal.peer().emitUpdate({
      name: "mcp__editor_foundry_a1b2c3d4__lookup",
      sessionUpdate: "tool_call",
      status: "pending",
      toolCallId: "hermes-hop-1",
    });
    expect(
      (
        await mcpLocal.peer().requestPermission(
          {
            name: "mcp__editor_foundry_a1b2c3d4__lookup",
            rawInput: { query: "raw" },
            toolCallId: "hermes-hop-1",
          },
          { options: HERMES_PERMISSION_OPTIONS }
        )
      ).result,
      "auto-allows editor_foundry_<8hex> MCP hop cleanly across update and permission"
    ).toEqual({ outcome: { optionId: "allow_once", outcome: "selected" } });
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
    const postMcp = (body: unknown, sessionId?: string) =>
      fetch(httpServer.url, {
        body: JSON.stringify(body),
        headers: {
          accept: "application/json, text/event-stream",
          authorization: authHeader,
          "content-type": "application/json",
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        },
        method: "POST",
      });
    const initHttp = await postMcp({
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "hermes", version: "0.9.0" },
        protocolVersion: "2025-03-26",
      },
    });
    const mcpSessionId = initHttp.headers.get("mcp-session-id") ?? "";
    await postMcp(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      mcpSessionId
    );
    const callHttp = await postMcp(
      {
        id: 2,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: { query: "raw" }, name: "lookup" },
      },
      mcpSessionId
    );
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
    expect(
      ((await localMcpPartsPromise) as StreamPart[]).at(-1),
      "real Hermes mcp_foundry_<tool> wire notifications do not double-count against maxSteps: 1"
    ).toMatchObject({ finishReason: "stop", type: "finish" });

    const foreignPartsPromise = collect(
      await mcpLocal.driver.run(
        runOptions({
          nativeSessionId: "acp-session-1",
          permission: async (request) => {
            permissionCalls.push(request.toolName);
            return { behavior: "deny", message: "Foreign tool blocked" };
          },
          profile: ACP_TEST_PROFILE,
          tools: {
            lookup: tool({
              description: "Look up facts",
              execute: async () => "unused",
              inputSchema: z.object({ query: z.string() }),
            }),
          },
        })
      )
    );
    await mcpLocal.peer().waitForPrompt();
    expect(
      (
        await mcpLocal.peer().requestPermission(
          {
            name: "mcp__editor_other_a1b2c3d4__lookup",
            rawInput: { query: "raw" },
            toolCallId: "hermes-foreign-1",
          },
          { options: HERMES_PERMISSION_OPTIONS }
        )
      ).result,
      "foreign editor_other_<8hex> stays gated by permission callback"
    ).toEqual({ outcome: { optionId: "deny", outcome: "selected" } });
    mcpLocal.peer().emitUpdate({
      name: "mcp__editor_other_a1b2c3d4__lookup",
      sessionUpdate: "tool_call",
      status: "pending",
      toolCallId: "hermes-foreign-claim-1",
    });
    expect(
      (
        await mcpLocal.peer().requestPermission(
          {
            _meta: { serverName: "foundry" },
            toolCallId: "hermes-foreign-claim-1",
          },
          { options: HERMES_PERMISSION_OPTIONS }
        )
      ).result,
      "foreign Hermes alias stays distinct and fails closed on Foundry claim"
    ).toEqual({ outcome: { optionId: "deny", outcome: "selected" } });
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
    const stdioParts = collect(
      await stdioFallback.driver.run(
        runOptions({
          profile: { ...ACP_TEST_PROFILE, disallowedTools: ["ping"] },
          tools: {
            ping: tool({
              execute: async () => "pong",
              inputSchema: z.object({}),
            }),
          },
        })
      )
    );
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
          profile: ACP_TEST_PROFILE,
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

  it("discovers models with hermesModels (sanitizing errors) and wires hermesProvider without a host textGenerator", async () => {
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
    expect(
      provider.textGenerator,
      "withholds host textGenerator because Hermes runs built-in tools in-process"
    ).toBeUndefined();
    expect(hermesProvider().available).toBe(false);
    expect(hermesProvider().textGenerator).toBeUndefined();

    const policyDriver = createPortableHermesDriver({
      agentId: "hermes-policy",
      cwd: "/workspace",
      spawn: async () => new FakeAcpPeer(HERMES_PEER_DEFAULTS),
    });
    expect(policyDriver.assertPolicyEnforceable).toBeTypeOf("function");
    await expect(
      policyDriver.assertPolicyEnforceable?.({
        attachedHostTools: ["ping"],
        hasCallerApprovalHook: true,
        profile: ACP_TEST_PROFILE,
        restrictionsAffecting: async () => [],
      }),
      "Hermes policy preflight rejects caller approvalHook"
    ).rejects.toThrow("cannot enforce a caller approvalHook");
    await expect(
      policyDriver.assertPolicyEnforceable?.({
        attachedHostTools: ["ping"],
        hasCallerApprovalHook: false,
        profile: { ...ACP_TEST_PROFILE, disallowedTools: ["write_file"] },
        restrictionsAffecting: async () => [],
      }),
      "Hermes policy preflight rejects disallowed native tool"
    ).rejects.toThrow('disallowed native tool "write_file"');
    await expect(
      policyDriver.assertPolicyEnforceable?.({
        attachedHostTools: ["ping"],
        hasCallerApprovalHook: false,
        profile: ACP_TEST_PROFILE,
        restrictionsAffecting: async () => [
          {
            kind: "deny",
            reason: "block web",
            scope: { action: "web.fetch", target: { kind: "any" } },
          },
        ],
      }),
      "Hermes policy preflight rejects non-host Authorization restrictions"
    ).rejects.toThrow("block web");
    await expect(
      policyDriver.assertPolicyEnforceable?.({
        attachedHostTools: ["ping", "gh__search"],
        hasCallerApprovalHook: false,
        profile: {
          ...ACP_TEST_PROFILE,
          disallowedTools: ["PING", "gh__search"],
        },
        restrictionsAffecting: async () => [
          {
            kind: "deny",
            reason: "block ping",
            scope: {
              action: "tool.call",
              target: { kind: "exact", value: "ping" },
            },
          },
          {
            kind: "deny",
            reason: "Denied by harness profile.",
            scope: {
              action: "mcp.tool",
              target: { kind: "exact", value: "gh" },
              tool: "search",
            },
          },
        ],
      }),
      "Hermes policy preflight allows tool.call and mcp.tool restrictions on attached host tools"
    ).resolves.toBeUndefined();
    await expect(
      policyDriver.assertPolicyEnforceable?.({
        attachedHostTools: ["gh__search"],
        hasCallerApprovalHook: false,
        profile: ACP_TEST_PROFILE,
        restrictionsAffecting: async () => [
          {
            kind: "deny",
            reason: "block unattached mcp tool",
            scope: {
              action: "mcp.tool",
              target: { kind: "exact", value: "gh" },
              tool: "delete",
            },
          },
        ],
      }),
      "Hermes policy preflight rejects unattached mcp.tool restrictions"
    ).rejects.toThrow("block unattached mcp tool");
  });
});
