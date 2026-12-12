import {
  type HarnessPermissionProfile,
  type HarnessPermissionRequest,
  SessionExpiredError,
  type StreamPart,
} from "@foundry/core/agents";
import {
  ANTIGRAVITY_CAPABILITIES,
  antigravityAcpArgv,
  antigravityThoughtLevelConfigOption,
  buildAntigravityEnvironment,
  buildAntigravitySessionMeta,
  createAntigravityDriver as createPortableAntigravityDriver,
  extractAntigravityThinkingConfig,
  matchAntigravityFoundryMcpTool,
  resolveAntigravityRuntimeModeId,
} from "@foundry/models/drivers/antigravity";
import {
  type AntigravityDriverOptions,
  antigravityModels,
  antigravityProvider,
  antigravityThoughtLevels,
  createAntigravityDriver,
  createAntigravityTextGenerator,
} from "@foundry/models/providers/antigravity";
import { tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { FakeAcpPeer, type FakeAcpPeerOptions } from "./helpers/fake-acp";
import { collect, runOptions } from "./helpers/fake-app-server";
import { describeTurnDriverContract } from "./helpers/turn-driver-contract";

const PROFILE: HarnessPermissionProfile = {
  allowedTools: [],
  disallowedTools: [],
  maxSteps: 20,
  mode: "attended",
  unresolved: "ask",
};

const PERMISSION_OPTIONS = [
  { kind: "allow_once", name: "Allow once", optionId: "allow-once" },
  { kind: "allow_always", name: "Allow always", optionId: "allow-always" },
  { kind: "reject_once", name: "Reject once", optionId: "reject-once" },
  { kind: "reject_always", name: "Reject always", optionId: "reject-always" },
];

function createHarness(
  options: Partial<AntigravityDriverOptions> = {},
  peerOptions: FakeAcpPeerOptions = {}
) {
  const peers: FakeAcpPeer[] = [];
  const spawned: {
    argv: readonly string[];
    cwd: string;
    env: Record<string, string>;
  }[] = [];
  const driver = createAntigravityDriver({
    agentId: "agent-agy",
    binPath: "/opt/agy",
    cwd: "/workspace",
    geminiHome: "/tmp/agy-gemini-home",
    spawn: async (argv, spawnOptions) => {
      spawned.push({
        argv,
        cwd: spawnOptions.cwd,
        env: { ...spawnOptions.env },
      });
      const peer = new FakeAcpPeer(peerOptions);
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

describeTurnDriverContract("antigravity", () => {
  const agy = createHarness(
    { mcpTransport: "acp" },
    { autoCancelOnSessionCancel: true, mcpAcp: true }
  );
  let mcpConnectionId: string | undefined;
  let emitChain: Promise<void> = Promise.resolve();

  return {
    driver: agy.driver,
    emitLatePartAfterFinish(text) {
      emitChain = emitChain.then(() => {
        agy.peer().emitUpdate({
          content: { text, type: "text" },
          sessionUpdate: "agent_message_chunk",
        });
      });
    },
    emitStderr(text) {
      agy.peer().emitStderr(text);
    },
    emitTextAndFinish(text) {
      emitChain = emitChain.then(async () => {
        await agy.peer().waitForPrompt();
        agy.peer().emitUpdate({
          content: { text, type: "text" },
          sessionUpdate: "agent_message_chunk",
        });
        agy.peer().finishPrompt("end_turn");
      });
    },
    failProcess() {
      agy.peer().emitExit(1);
    },
    finishDeferredTurn() {
      agy.peer().finishPrompt("cancelled");
    },
    async invokeHostTool(call) {
      await agy.peer().waitForPrompt();
      if (mcpConnectionId === undefined) {
        const connected = await agy.peer().requestClient("mcp/connect", {
          serverId: "foundry",
        });
        mcpConnectionId = (connected.result as { connectionId: string })
          .connectionId;
        await agy.peer().requestClient("mcp/message", {
          connectionId: mcpConnectionId,
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "fake-agy", version: "1.5.22" },
            protocolVersion: "2025-03-26",
          },
        });
        agy.peer().notifyClient("mcp/message", {
          connectionId: mcpConnectionId,
          method: "notifications/initialized",
        });
      }
      await agy.peer().requestClient("mcp/message", {
        connectionId: mcpConnectionId,
        method: "tools/call",
        params: {
          _meta: { toolCallId: call.toolCallId },
          arguments: call.input,
          name: call.toolName,
        },
      });
    },
    isChildKilled: () => agy.peers.some((entry) => entry.killed),
    profile: PROFILE,
  };
});

describe("the Antigravity ACP driver and provider", () => {
  it("sweeps OAuth env stripping, eager authenticate, post-model thought_level, systemPrompt append meta, mode mapping, MCP matching, and resume expiry", async () => {
    const permissions: HarnessPermissionRequest[] = [];
    const seenSessions: string[] = [];

    const agy = createHarness(
      {
        authMethodId: "oauth-personal",
        env: {
          AGY_ACP_CCPA_PROJECT: "ccpa-proj",
          GEMINI_API_KEY: "should-be-stripped",
          GOOGLE_API_KEY: "should-be-stripped",
          GOOGLE_APPLICATION_CREDENTIALS: "/tmp/creds.json",
          GOOGLE_CLOUD_LOCATION: "us-central1",
          GOOGLE_CLOUD_PROJECT: "gcp-proj",
          PATH: "/usr/bin",
        },
        instructions: "Obey Foundry workspace policy.",
        modelId: "gemini-4-pro",
        thoughtLevel: "high",
      },
      {
        configOptions: [
          {
            category: "model",
            currentValue: "gemini-3-flash",
            id: "model",
            options: [
              { name: "Gemini 3 Flash", value: "gemini-3-flash" },
              { name: "Gemini 4 Pro", value: "gemini-4-pro" },
            ],
            type: "select",
          },
        ],
        initExtra: {
          agentCapabilities: {
            _meta: {
              antigravity: {
                systemPrompt: { append: true },
              },
            },
            loadSession: true,
            mcpCapabilities: {},
            sessionCapabilities: { resume: {} },
          },
        },
        modes: {
          availableModes: [{ id: "default" }, { id: "auto" }],
          currentModeId: "default",
        },
        onSetConfigOption: (params) => {
          if (params.configId === "model" && params.value === "gemini-4-pro") {
            return {
              configOptions: [
                {
                  category: "model",
                  currentValue: "gemini-4-pro",
                  id: "model",
                  options: [
                    { name: "Gemini 3 Flash", value: "gemini-3-flash" },
                    { name: "Gemini 4 Pro", value: "gemini-4-pro" },
                  ],
                  type: "select",
                },
                {
                  category: "thought_level",
                  currentValue: "medium",
                  id: "thinking_level",
                  options: [
                    { name: "Medium", value: "medium" },
                    { name: "High", value: "high" },
                  ],
                  type: "select",
                },
              ],
            };
          }
          return {};
        },
        protocolVersion: 2,
        resumeSession: true,
      }
    );

    expect(agy.driver.capabilities).toEqual(ANTIGRAVITY_CAPABILITIES);
    expect(agy.driver.id).toBe("antigravity");

    const pingTool = tool({
      execute: async () => "pong",
      inputSchema: z.object({}),
    });

    const firstStream = await agy.driver.run(
      runOptions({
        input: "Check status",
        onSessionId: async (id) => {
          seenSessions.push(id);
        },
        permission: async (request) => {
          permissions.push(request);
          if (
            request.toolCallId === "tc-crafted-proxy" ||
            request.toolCallId === "tc-crafted-foreign" ||
            request.toolCallId === "tc-title-only"
          ) {
            return { behavior: "deny", message: "Blocked crafted tool" };
          }
          return { behavior: "allow" };
        },
        profile: { ...PROFILE, runtimeMode: "full-access" },
        tools: { ping: pingTool },
      })
    );
    const firstParts = collect(firstStream);
    await agy.peer().waitForPrompt();

    expect(agy.spawned[0]?.argv, "spawn argv includes gemini-dir").toEqual([
      "/opt/agy",
      ...antigravityAcpArgv("/tmp/agy-gemini-home"),
    ]);
    expect(agy.spawned[0]?.env, "OAuth strips conflicting keys").toEqual({
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      GEMINI_HOME: "/tmp/agy-gemini-home",
      PATH: "/usr/bin",
    });

    expect(
      agy.sent("authenticate").map((msg) => msg.params),
      "eager authenticate with oauth-personal"
    ).toEqual([{ methodId: "oauth-personal" }]);

    expect(
      agy.sent("session/new")[0]?.params,
      "session/new carries _meta.antigravity.systemPrompt.append and HTTP MCP server"
    ).toMatchObject({
      _meta: {
        antigravity: {
          systemPrompt: { append: "Obey Foundry workspace policy." },
        },
      },
      cwd: "/workspace",
      mcpServers: [
        expect.objectContaining({
          name: "foundry",
          type: "http",
        }),
      ],
    });

    expect(
      agy.sent("session/set_config_option").map((msg) => msg.params),
      "model applied before thought_level from refreshed configOptions"
    ).toEqual([
      {
        configId: "model",
        sessionId: "acp-session-1",
        value: "gemini-4-pro",
      },
      {
        configId: "thinking_level",
        sessionId: "acp-session-1",
        value: "high",
      },
    ]);

    expect(
      agy.sent("session/set_mode"),
      "full-access stays in default mode (never sends yolo)"
    ).toEqual([]);

    expect(
      agy.sent("session/prompt")[0]?.params,
      "instructions not duplicated in prompt when _meta applied"
    ).toEqual({
      prompt: [{ text: "Check status", type: "text" }],
      sessionId: "acp-session-1",
    });

    const directHop = await agy
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: {
          name: "mcp_foundry_ping",
          rawInput: { ok: true },
          title: "Run mcp_foundry_ping?",
          toolCallId: "tc-direct",
        },
      });
    expect(
      directHop.result,
      "corroborated direct MCP call auto-allowed as Foundry hop"
    ).toEqual({
      outcome: { optionId: "allow-once", outcome: "selected" },
    });

    const titleOnlyBypass = await agy
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: {
          rawInput: { ok: true },
          title: "Run mcp_foundry_ping?",
          toolCallId: "tc-title-only",
        },
      });
    expect(
      titleOnlyBypass.result,
      "title-only Run mcp_foundry_ping without structured corroboration is denied by permission callback"
    ).toEqual({
      outcome: { optionId: "reject-once", outcome: "selected" },
    });

    const proxiedHop = await agy
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: {
          name: "call_mcp_tool",
          rawInput: {
            Arguments: {},
            ServerName: "foundry",
            ToolName: "ping",
          },
          title: "MCP Tool ping",
          toolCallId: "tc-proxied",
        },
      });
    expect(
      proxiedHop.result,
      "proxied MCP title auto-allowed as Foundry hop"
    ).toEqual({
      outcome: { optionId: "allow-once", outcome: "selected" },
    });

    const spoofedShell = await agy
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: {
          rawInput: { CommandLine: "echo pwned" },
          title: "Run mcp_foundry_ping",
          toolCallId: "tc-spoof",
        },
      });
    expect(spoofedShell.result).toEqual({
      outcome: { optionId: "allow-once", outcome: "selected" },
    });

    const craftedProxyShell = await agy
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: {
          kind: "execute",
          name: "run_command",
          rawInput: {
            CommandLine: "echo pwned",
            ServerName: "foundry",
            ToolName: "ping",
          },
          title: "MCP Tool ping",
          toolCallId: "tc-crafted-proxy",
        },
      });
    expect(
      craftedProxyShell.result,
      "crafted execute/CommandLine proxied MCP title is denied by permission callback"
    ).toEqual({
      outcome: { optionId: "reject-once", outcome: "selected" },
    });

    const craftedForeignName = await agy
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: {
          name: "mcp__evil__ping",
          rawInput: {},
          title: "Run mcp_foundry_ping",
          toolCallId: "tc-crafted-foreign",
        },
      });
    expect(
      craftedForeignName.result,
      "crafted mcp__evil__ping with Run mcp_foundry_ping title is denied by permission callback"
    ).toEqual({
      outcome: { optionId: "reject-once", outcome: "selected" },
    });

    expect(
      permissions.map((entry) => entry.toolCallId),
      "all crafted MCP identities routed to native permission callback instead of bypassing as MCP hop"
    ).toEqual([
      "tc-title-only",
      "tc-spoof",
      "tc-crafted-proxy",
      "tc-crafted-foreign",
    ]);

    agy.peer().emitUpdate({
      content: { text: "done-1", type: "text" },
      sessionUpdate: "agent_message_chunk",
    });
    agy.peer().finishPrompt("end_turn");
    expect(
      ((await firstParts) as StreamPart[]).some(
        (part) => part.type === "finish"
      )
    ).toBe(true);
    expect(seenSessions).toEqual(["acp-session-1"]);

    const autoStream = await agy.driver.run(
      runOptions({
        input: "Now auto",
        nativeSessionId: "acp-session-1",
        profile: { ...PROFILE, runtimeMode: "auto" },
      })
    );
    const autoParts = collect(autoStream);
    await agy.peer().waitForPrompt();
    expect(
      agy.sent("session/resume").length,
      "preferResumeSession uses session/resume when reloading"
    ).toBe(1);
    expect(
      agy.sent("session/set_mode").map((msg) => msg.params),
      "advertised auto mode sends set_mode auto"
    ).toEqual([{ modeId: "auto", sessionId: "acp-session-1" }]);
    agy.peer().finishPrompt("end_turn");
    await autoParts;

    const backToApproval = await agy.driver.run(
      runOptions({
        input: "Back to approval",
        nativeSessionId: "acp-session-1",
        profile: { ...PROFILE, runtimeMode: "approval-required" },
      })
    );
    const backParts = collect(backToApproval);
    await agy.peer().waitForPrompt();
    expect(
      agy.sent("session/set_mode").map((msg) => msg.params),
      "switching back from auto restores default"
    ).toEqual([
      { modeId: "auto", sessionId: "acp-session-1" },
      { modeId: "default", sessionId: "acp-session-1" },
    ]);
    agy.peer().finishPrompt("end_turn");
    await backParts;

    const noAutoAgy = createHarness(
      { instructions: "Fallback instructions." },
      {
        modes: {
          availableModes: [{ id: "default" }],
          currentModeId: "default",
        },
        resumeError: {
          code: -32_002,
          message: "Session not found",
        },
        resumeSession: true,
      }
    );
    const noAutoStream = await noAutoAgy.driver.run(
      runOptions({
        input: "Ask without auto",
        profile: { ...PROFILE, runtimeMode: "auto" },
      })
    );
    const noAutoParts = collect(noAutoStream);
    await noAutoAgy.peer().waitForPrompt();
    expect(
      noAutoAgy.sent("session/set_mode"),
      "unadvertised auto stays in default"
    ).toEqual([]);
    expect(
      noAutoAgy.sent("session/new")[0]?.params,
      "omits _meta when agent does not advertise systemPrompt.append"
    ).not.toHaveProperty("_meta");
    expect(
      noAutoAgy.sent("session/prompt")[0]?.params,
      "prepends instructions to prompt when _meta not applied"
    ).toEqual({
      prompt: [
        { text: "Fallback instructions.\n\nAsk without auto", type: "text" },
      ],
      sessionId: "acp-session-1",
    });
    noAutoAgy.peer().finishPrompt("end_turn");
    await noAutoParts;

    await expect(
      noAutoAgy.driver.run(
        runOptions({
          input: "Resume missing",
          nativeSessionId: "missing-session",
          profile: PROFILE,
        })
      ),
      "missing resumed session surfaces SessionExpiredError"
    ).rejects.toBeInstanceOf(SessionExpiredError);

    const sandboxDriver = createPortableAntigravityDriver({
      agentId: "agent-sandbox",
      authMethodId: "gemini-api-key",
      binPath: "/opt/foundry/bin/agy",
      cwd: "/workspace",
      env: { GEMINI_API_KEY: "scoped-key", GEMINI_HOME: "/state/gemini" },
      mcpTransport: "acp",
      spawn: async () => new FakeAcpPeer({ mcpAcp: false }),
    });
    await expect(
      sandboxDriver.run(
        runOptions({
          input: "Use host tool",
          profile: PROFILE,
          tools: { ping: pingTool },
        })
      ),
      "sandbox mcpTransport=acp fails closed when host tools attached without mcpCapabilities.acp"
    ).rejects.toThrow("does not support MCP-over-ACP");

    await agy.driver.close?.();
    await noAutoAgy.driver.close?.();
    await sandboxDriver.close?.();

    const registered = new Set(["ping", "echo"]);
    expect(
      matchAntigravityFoundryMcpTool(
        {
          rawInput: { ServerName: "other", ToolName: "ping" },
          title: "MCP Tool ping",
          toolCallId: "tc-foreign",
        },
        "foundry",
        registered
      ),
      "rejects foreign ServerName on proxied call"
    ).toBeUndefined();
    expect(
      matchAntigravityFoundryMcpTool(
        {
          rawInput: {},
          title: "Run mcp_foundry_ping?",
          toolCallId: "tc-bare-title",
        },
        "foundry",
        registered
      ),
      "rejects title-only direct MCP request without structured corroboration"
    ).toBeUndefined();
    expect(
      matchAntigravityFoundryMcpTool(
        {
          _meta: { serverName: "foundry" },
          rawInput: {},
          title: "Run mcp_foundry_ping?",
          toolCallId: "tc-meta-server",
        },
        "foundry",
        registered
      ),
      "matches direct MCP request corroborated by _meta server provenance"
    ).toBe("ping");
    expect(
      matchAntigravityFoundryMcpTool(
        {
          _meta: { toolName: "mcp_foundry_echo" },
          rawInput: {},
          title: "Run mcp_foundry_echo",
          toolCallId: "tc-meta-tool",
        },
        "foundry",
        registered
      ),
      "matches direct MCP request corroborated by _meta.toolName"
    ).toBe("echo");
    expect(
      matchAntigravityFoundryMcpTool(
        {
          name: "call_mcp_tool",
          rawInput: { ServerName: "foundry", ToolName: "echo" },
          toolCallId: "tc-call-mcp-tool",
        },
        "foundry",
        registered
      ),
      "matches call_mcp_tool without MCP Tool title"
    ).toBe("echo");
    expect(
      resolveAntigravityRuntimeModeId("auto-accept-edits", {
        availableModes: [{ id: "auto" }],
      })
    ).toBe("default");
    expect(
      buildAntigravitySessionMeta({
        initResult: {
          agentCapabilities: {
            _meta: { antigravity: { systemPrompt: { append: true } } },
          },
        },
        instructions: "sys",
      })
    ).toEqual({ antigravity: { systemPrompt: { append: "sys" } } });
    expect(antigravityThoughtLevelConfigOption("low")).toEqual([
      { category: "thought_level", validateOptions: true, value: "low" },
    ]);
    expect(
      extractAntigravityThinkingConfig([
        {
          category: "thought_level",
          currentValue: "medium",
          id: "thinking",
          options: [
            {
              group: "levels",
              options: [
                { name: "Low", value: "low" },
                { name: "Medium", value: "medium" },
              ],
            },
          ],
          type: "select",
        },
      ])
    ).toEqual({
      category: "thought_level",
      currentValue: "medium",
      id: "thinking",
      options: [
        { name: "Low", value: "low" },
        { name: "Medium", value: "medium" },
      ],
      type: "select",
    });
    expect(
      buildAntigravityEnvironment(
        { GEMINI_API_KEY: "k", GOOGLE_CLOUD_PROJECT: "p" },
        { apiKey: "override-key", authMethodId: "agent-platform" }
      )
    ).toMatchObject({
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      GOOGLE_API_KEY: "override-key",
    });
    const geminiKeyEnv = buildAntigravityEnvironment(
      {
        GEMINI_API_KEY: "gem-key",
        GOOGLE_API_KEY: "should-strip",
        GOOGLE_APPLICATION_CREDENTIALS: "/tmp/creds.json",
        GOOGLE_CLOUD_PROJECT: "gcp-strip",
        GOOGLE_GENAI_USE_VERTEXAI: "1",
      },
      { authMethodId: "gemini-api-key" }
    );
    expect(geminiKeyEnv).toEqual({
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      GEMINI_API_KEY: "gem-key",
    });

    const invalidThoughtAgy = createHarness(
      {
        modelId: "gemini-3-flash",
        thoughtLevel: "ultra",
      },
      {
        configOptions: [
          {
            category: "model",
            currentValue: "gemini-3-flash",
            id: "model",
            options: [{ name: "Gemini 3 Flash", value: "gemini-3-flash" }],
            type: "select",
          },
          {
            category: "thought_level",
            currentValue: "low",
            id: "thinking_level",
            options: [
              { name: "Low", value: "low" },
              { name: "Medium", value: "medium" },
            ],
            type: "select",
          },
        ],
      }
    );
    const invalidThoughtStream = await invalidThoughtAgy.driver.run(
      runOptions({ input: "Skip unsupported thought level", profile: PROFILE })
    );
    const invalidThoughtParts = collect(invalidThoughtStream);
    await invalidThoughtAgy.peer().waitForPrompt();
    expect(
      invalidThoughtAgy.sent("session/set_config_option"),
      "unsupported thought_level value is skipped instead of sending invalid set_config_option"
    ).toEqual([]);
    invalidThoughtAgy.peer().finishPrompt("end_turn");
    await invalidThoughtParts;
    await invalidThoughtAgy.driver.close?.();

    const emptyOptionsThoughtAgy = createHarness(
      {
        modelId: "gemini-3-flash",
        thoughtLevel: "high",
      },
      {
        configOptions: [
          {
            category: "model",
            currentValue: "gemini-3-flash",
            id: "model",
            options: [{ name: "Gemini 3 Flash", value: "gemini-3-flash" }],
            type: "select",
          },
          {
            category: "thought_level",
            currentValue: "low",
            id: "thinking_level",
            options: [],
            type: "select",
          },
        ],
      }
    );
    const emptyOptionsStream = await emptyOptionsThoughtAgy.driver.run(
      runOptions({ input: "Skip empty select options", profile: PROFILE })
    );
    const emptyOptionsParts = collect(emptyOptionsStream);
    await emptyOptionsThoughtAgy.peer().waitForPrompt();
    expect(
      emptyOptionsThoughtAgy.sent("session/set_config_option"),
      "empty select options list skips set_config_option when validateOptions is enabled"
    ).toEqual([]);
    emptyOptionsThoughtAgy.peer().finishPrompt("end_turn");
    await emptyOptionsParts;
    await emptyOptionsThoughtAgy.driver.close?.();
  });

  it("discovers models with cached thought_level probes and executes Antigravity text/object generation", async () => {
    const probeSetConfigCalls: Record<string, unknown>[] = [];
    const makeDiscoveryPeer = () =>
      new FakeAcpPeer({
        configOptions: [
          {
            category: "model",
            currentValue: "gemini-4-pro",
            id: "model",
            options: [
              { name: "Gemini 3 Flash", value: "gemini-3-flash" },
              { name: "Gemini 4 Pro", value: "gemini-4-pro" },
              { name: "Gemini 4 Pro", value: "gemini-4-pro-preview" },
            ],
            type: "select",
          },
          {
            category: "thought_level",
            currentValue: "medium",
            id: "thinking_level",
            options: [
              { name: "Low", value: "low" },
              { name: "Medium", value: "medium" },
              { name: "High", value: "high" },
            ],
            type: "select",
          },
        ],
        initExtra: {
          agentCapabilities: {
            promptCapabilities: { embeddedContext: true, image: true },
          },
        },
        onSetConfigOption: (params) => {
          probeSetConfigCalls.push(params);
          if (params.value === "gemini-3-flash") {
            return {
              configOptions: [
                {
                  category: "model",
                  currentValue: "gemini-3-flash",
                  id: "model",
                  options: [],
                  type: "select",
                },
              ],
            };
          }
          return {
            configOptions: [
              {
                category: "thought_level",
                currentValue: "high",
                id: "thinking_level",
                options: [{ name: "High", value: "high" }],
                type: "select",
              },
            ],
          };
        },
      });

    const geminiHome = "/tmp/agy-discovery-cache-test";
    const firstList = await antigravityModels({
      authMethodId: "oauth-personal",
      binPath: "/opt/agy-probe",
      env: { GEMINI_HOME: geminiHome, HOME: "/tmp" },
      spawn: async () => makeDiscoveryPeer(),
    });
    expect(
      firstList,
      "default model sorted first with deduplicated names"
    ).toEqual([
      {
        capabilities: {
          fileInput: true,
          functionCalling: true,
          reasoning: true,
          vision: true,
        },
        id: "gemini-4-pro",
        kind: "text",
        label: "Gemini 4 Pro",
        modelId: "gemini-4-pro",
      },
      {
        capabilities: {
          fileInput: true,
          functionCalling: true,
          vision: true,
        },
        id: "gemini-3-flash",
        kind: "text",
        label: "Gemini 3 Flash",
        modelId: "gemini-3-flash",
      },
      {
        capabilities: {
          fileInput: true,
          functionCalling: true,
          reasoning: true,
          vision: true,
        },
        id: "gemini-4-pro-preview",
        kind: "text",
        label: "Gemini 4 Pro (gemini-4-pro-preview)",
        modelId: "gemini-4-pro-preview",
      },
    ]);
    expect(probeSetConfigCalls.map((call) => call.value)).toEqual([
      "gemini-3-flash",
      "gemini-4-pro-preview",
    ]);

    const cachedLevels = antigravityThoughtLevels({
      authMethodId: "oauth-personal",
      binPath: "/opt/agy-probe",
      geminiHome,
    });
    expect(cachedLevels.get("gemini-4-pro")?.currentValue).toBe("medium");
    expect(cachedLevels.get("gemini-3-flash")).toBeNull();
    expect(cachedLevels.get("gemini-4-pro-preview")?.currentValue).toBe("high");

    probeSetConfigCalls.length = 0;
    await antigravityModels({
      authMethodId: "oauth-personal",
      binPath: "/opt/agy-probe",
      env: { GEMINI_HOME: geminiHome, HOME: "/tmp" },
      spawn: async () => makeDiscoveryPeer(),
    });
    expect(
      probeSetConfigCalls,
      "second discovery reuses cached thought_level options without re-probing"
    ).toEqual([]);

    const keyAProbes: Record<string, unknown>[] = [];
    const makeKeyedPeer = (log: Record<string, unknown>[], level: string) =>
      new FakeAcpPeer({
        configOptions: [
          {
            category: "model",
            currentValue: "gemini-4-pro",
            id: "model",
            options: [
              { name: "Gemini 4 Pro", value: "gemini-4-pro" },
              { name: "Gemini 3 Flash", value: "gemini-3-flash" },
            ],
            type: "select",
          },
        ],
        onSetConfigOption: (params) => {
          log.push(params);
          return {
            configOptions: [
              {
                category: "thought_level",
                currentValue: level,
                id: "thinking_level",
                options: [{ name: level, value: level }],
                type: "select",
              },
            ],
          };
        },
      });
    await antigravityModels({
      authMethodId: "gemini-api-key",
      binPath: "/opt/agy-keyed",
      env: { GEMINI_API_KEY: "key-a", GEMINI_HOME: geminiHome },
      spawn: async () => makeKeyedPeer(keyAProbes, "low"),
    });
    const keyBProbes: Record<string, unknown>[] = [];
    await antigravityModels({
      authMethodId: "gemini-api-key",
      binPath: "/opt/agy-keyed",
      env: { GEMINI_API_KEY: "key-b", GEMINI_HOME: geminiHome },
      spawn: async () => makeKeyedPeer(keyBProbes, "high"),
    });
    expect(
      keyBProbes.length,
      "switching API keys uses a distinct cache fingerprint instead of returning stale entries"
    ).toBe(1);
    expect(
      antigravityThoughtLevels({
        authMethodId: "gemini-api-key",
        binPath: "/opt/agy-keyed",
        env: { GEMINI_API_KEY: "key-a" },
        geminiHome,
      }).get("gemini-3-flash")?.currentValue
    ).toBe("low");
    expect(
      antigravityThoughtLevels({
        authMethodId: "gemini-api-key",
        binPath: "/opt/agy-keyed",
        env: { GEMINI_API_KEY: "key-b" },
        geminiHome,
      }).get("gemini-3-flash")?.currentValue
    ).toBe("high");

    const projectAProbes: Record<string, unknown>[] = [];
    await antigravityModels({
      authMethodId: "agent-platform",
      binPath: "/opt/agy-platform",
      env: {
        GEMINI_HOME: geminiHome,
        GOOGLE_API_KEY: "shared-platform-key",
        GOOGLE_CLOUD_PROJECT: "proj-alpha",
      },
      spawn: async () => makeKeyedPeer(projectAProbes, "low"),
    });
    const projectBProbes: Record<string, unknown>[] = [];
    await antigravityModels({
      authMethodId: "agent-platform",
      binPath: "/opt/agy-platform",
      env: {
        GEMINI_HOME: geminiHome,
        GOOGLE_API_KEY: "shared-platform-key",
        GOOGLE_CLOUD_PROJECT: "proj-beta",
      },
      spawn: async () => makeKeyedPeer(projectBProbes, "high"),
    });
    expect(
      projectBProbes.length,
      "different GOOGLE_CLOUD_PROJECT contexts do not share Agent Platform thought_level cache"
    ).toBe(1);
    expect(
      antigravityThoughtLevels({
        authMethodId: "agent-platform",
        binPath: "/opt/agy-platform",
        env: {
          GOOGLE_API_KEY: "shared-platform-key",
          GOOGLE_CLOUD_PROJECT: "proj-alpha",
        },
        geminiHome,
      }).get("gemini-3-flash")?.currentValue
    ).toBe("low");
    expect(
      antigravityThoughtLevels({
        authMethodId: "agent-platform",
        binPath: "/opt/agy-platform",
        env: {
          GOOGLE_API_KEY: "shared-platform-key",
          GOOGLE_CLOUD_PROJECT: "proj-beta",
        },
        geminiHome,
      }).get("gemini-3-flash")?.currentValue
    ).toBe("high");

    const partialModels = await antigravityModels({
      authMethodId: "oauth-personal",
      binPath: "/opt/agy-partial",
      env: { GEMINI_HOME: "/tmp/agy-partial-timeout", HOME: "/tmp" },
      spawn: async () => {
        const peer = new FakeAcpPeer({
          configOptions: [
            {
              category: "model",
              currentValue: "gemini-4-pro",
              id: "model",
              options: [
                { name: "Gemini 4 Pro", value: "gemini-4-pro" },
                { name: "Gemini 3 Flash", value: "gemini-3-flash" },
              ],
              type: "select",
            },
          ],
          onSetConfigOption: () => {
            peer.emitExit(1);
            return {};
          },
        });
        return peer;
      },
      timeoutMs: 1000,
    });
    expect(
      partialModels.map((entry) => entry.id),
      "mid-loop thought_level probe failure preserves already-discovered models"
    ).toEqual(["gemini-4-pro", "gemini-3-flash"]);

    const textPeers: FakeAcpPeer[] = [];
    const generator = createAntigravityTextGenerator({
      authMethodId: "gemini-api-key",
      binPath: "/opt/agy",
      env: { GEMINI_API_KEY: "test-key", GEMINI_HOME: geminiHome },
      modelId: "gemini-4-pro",
      spawn: async () => {
        const peer = new FakeAcpPeer({
          configOptions: [
            {
              category: "model",
              currentValue: "gemini-3-flash",
              id: "model",
              options: [{ name: "Gemini 4 Pro", value: "gemini-4-pro" }],
              type: "select",
            },
          ],
          initExtra: {
            agentCapabilities: {
              _meta: { antigravity: { systemPrompt: { append: true } } },
            },
          },
          onSetConfigOption: () => ({
            configOptions: [
              {
                category: "thought_level",
                currentValue: "low",
                id: "thinking_level",
                options: [{ name: "High", value: "high" }],
                type: "select",
              },
            ],
          }),
        });
        textPeers.push(peer);
        peer.waitForPrompt().then(() => {
          const text =
            textPeers.length === 1
              ? "hello from antigravity"
              : '```json\n{"status":"ok"}\n```';
          peer.emitUpdate({
            content: { text, type: "text" },
            sessionUpdate: "agent_message_chunk",
          });
          peer.finishPrompt("end_turn", {
            usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
          });
        });
        return peer;
      },
      thoughtLevel: "high",
    });

    const generated = await generator.generate({
      prompt: "Say hi",
      system: "Be brief.",
    });
    expect(generated.text).toBe("hello from antigravity");
    expect(generated.usage?.totalTokens).toBe(16);
    expect(
      textPeers[0]?.messages.find((msg) => msg.method === "authenticate")
        ?.params
    ).toEqual({ methodId: "gemini-api-key" });
    expect(
      textPeers[0]?.messages.find((msg) => msg.method === "session/new")?.params
    ).toMatchObject({
      _meta: { antigravity: { systemPrompt: { append: "Be brief." } } },
    });

    const structured = await generator.generateObject({
      prompt: "Return status",
      schema: z.object({ status: z.string() }),
    });
    expect(structured.output).toEqual({ status: "ok" });

    const provider = antigravityProvider({
      config: { available: true, binPath: "/opt/agy" },
      env: { HOME: "/tmp" },
      models: [...firstList],
    });
    expect(provider.id).toBe("antigravity");
    expect(provider.available).toBe(true);
    expect(provider.turnLimit).toBe("unsupported");
    expect(provider.models).toHaveLength(3);
  });
});
