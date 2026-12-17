import type { StreamPart } from "@foundry/core/agents";
import {
  buildOpencodeEnvironment,
  createOpencodeDriver as createPortableOpencodeDriver,
  encodeOpencodeModelId,
  matchOpencodeFoundryMcpTool,
  OPENCODE_CAPABILITIES,
  opencodeModelVendor,
  resolveOpencodeUpstreamEnvKey,
  resolveOpencodeUpstreamProvider,
  withOpencodePermissionConfig,
} from "@foundry/models/drivers/opencode";
import {
  createOpencodeDriver,
  createOpencodeTextGenerator,
  type OpencodeDriverOptions,
  opencodeModels,
  opencodeProvider,
} from "@foundry/models/providers/opencode";
import { tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  ACP_TEST_PROFILE,
  acpContractFixture,
  createAcpPeerSpawner,
  type FakeAcpPeerOptions,
} from "./helpers/fake-acp";
import { collect, runOptions } from "./helpers/fake-app-server";
import { describeTurnDriverContract } from "./helpers/turn-driver-contract";

const LOOPBACK_MCP_URL_PATTERN = /^http:\/\/127\.0\.0\.1:\d+\/mcp$/;
const HOME_OR_XDG_PATTERN = /HOME or XDG_DATA_HOME/;
const MCP_ACP_CAPABILITY_PATTERN = /mcpCapabilities\.acp/i;

const OPENCODE_PEER_DEFAULTS: FakeAcpPeerOptions = {
  configOptions: [
    {
      category: "model",
      currentValue: "opencode/big-pickle",
      id: "model",
      name: "Model",
      options: [
        { name: "OpenCode / Big Pickle", value: "opencode/big-pickle" },
        {
          name: "Anthropic / Claude Sonnet 4.6",
          value: "anthropic/claude-sonnet-4-6",
        },
        {
          name: "OpenAI / GPT-5.4",
          value: "openai/gpt-5.4",
        },
      ],
      type: "select",
    },
    {
      category: "mode",
      currentValue: "build",
      id: "mode",
      name: "Session Mode",
      options: [
        {
          description: "The default agent.",
          name: "Build",
          value: "build",
        },
        {
          description: "Read-only planning agent.",
          name: "Plan",
          value: "plan",
        },
      ],
      type: "select",
    },
  ],
  initExtra: {
    agentInfo: { name: "OpenCode", version: "2.5.1" },
  },
  loadSession: true,
  mcpHttp: true,
  resumeSession: true,
};

function createOpencodeHarness(
  options: Partial<OpencodeDriverOptions> = {},
  peerOptions: FakeAcpPeerOptions = {}
) {
  const spawner = createAcpPeerSpawner({
    ...OPENCODE_PEER_DEFAULTS,
    ...peerOptions,
  });
  const driver = createOpencodeDriver({
    agentId: "agent-opencode",
    binPath: "/opt/homebrew/bin/opencode",
    cwd: "/workspace",
    spawn: spawner.spawn,
    ...options,
  });
  return { driver, ...spawner };
}

describeTurnDriverContract("opencode", () => {
  const opencode = createOpencodeHarness(
    { mcpTransport: "acp", postLoadDrainMs: 0, postPromptSettleMs: 0 },
    { autoCancelOnSessionCancel: true, mcpAcp: true }
  );
  return acpContractFixture(opencode.driver, opencode, {
    clientInfo: { name: "fake-opencode", version: "2.5.1" },
  });
});

describe("OpenCode ACP turn driver, model discovery, and provider", () => {
  it("sweeps OpenCode capabilities, model ID encoding, env & permission injection, MCP tool matching, and provider factory", async () => {
    expect(OPENCODE_CAPABILITIES.supportedRuntimeModes).toEqual([
      "approval-required",
      "auto-accept-edits",
      "auto",
      "full-access",
    ]);
    expect(OPENCODE_CAPABILITIES.deferredApprovals).toBe(true);
    expect(OPENCODE_CAPABILITIES.enforcesApprovalHook).toBe(true);
    expect(OPENCODE_CAPABILITIES.resume).toBe(true);

    expect(opencodeModelVendor("anthropic/claude-sonnet-4-6#high")).toBe(
      "anthropic"
    );
    expect(opencodeModelVendor("opencode/big-pickle")).toBe("opencode");
    expect(opencodeModelVendor("unqualified")).toBe("opencode");

    expect(encodeOpencodeModelId("claude-sonnet-4-6", "anthropic")).toBe(
      "anthropic/claude-sonnet-4-6"
    );
    expect(encodeOpencodeModelId("gemini-2.5-pro", "google")).toBe(
      "google/gemini-2.5-pro"
    );
    expect(encodeOpencodeModelId("openai/gpt-5.4", "anthropic")).toBe(
      "openai/gpt-5.4"
    );
    expect(encodeOpencodeModelId("   ")).toBe("");

    expect(
      resolveOpencodeUpstreamEnvKey({ apiKeyRef: "ANTHROPIC_API_KEY" })
    ).toBe("ANTHROPIC_API_KEY");
    expect(resolveOpencodeUpstreamEnvKey({ upstreamProvider: "google" })).toBe(
      "GOOGLE_GENERATIVE_AI_API_KEY"
    );
    expect(
      resolveOpencodeUpstreamEnvKey({ upstreamProvider: "openrouter" })
    ).toBe("OPENROUTER_API_KEY");
    expect(resolveOpencodeUpstreamEnvKey({ apiKeyRef: "MY_CUSTOM_KEY" })).toBe(
      "OPENCODE_API_KEY"
    );
    expect(
      resolveOpencodeUpstreamProvider({ apiKeyRef: "OPENCODE_API_KEY" })
    ).toBe("opencode");
    expect(
      resolveOpencodeUpstreamProvider({ apiKeyRef: "MY_CUSTOM_KEY" })
    ).toBeUndefined();

    const env = buildOpencodeEnvironment(
      { PATH: "/usr/bin", UNSET: undefined },
      {
        cacheDir: "/tmp/oc/cache",
        configContent: '{"permission":{"shell":"ask"}}',
        configDir: "/tmp/oc/config",
        dataDir: "/tmp/oc/data",
        disableProjectConfig: true,
        stateDir: "/tmp/oc/state",
      }
    );
    expect(env).toEqual({
      OPENCODE_CONFIG_CONTENT: '{"permission":{"shell":"ask"}}',
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      PATH: "/usr/bin",
      XDG_CACHE_HOME: "/tmp/oc/cache",
      XDG_CONFIG_HOME: "/tmp/oc/config",
      XDG_DATA_HOME: "/tmp/oc/data",
      XDG_STATE_HOME: "/tmp/oc/state",
    });

    const registered = new Set(["lookup_ticket", "run-check", "other_X"]);
    expect(
      matchOpencodeFoundryMcpTool(
        {
          _meta: { mcpServer: "foundry" },
          name: "foundry_lookup_ticket",
          toolCallId: "tc-1",
        },
        "foundry",
        registered
      )
    ).toBe("lookup_ticket");
    expect(
      matchOpencodeFoundryMcpTool(
        {
          _meta: { mcpServer: "foundry" },
          name: "foundry_run_check",
          toolCallId: "tc-2",
        },
        "foundry",
        registered
      )
    ).toBe("run-check");
    expect(
      matchOpencodeFoundryMcpTool(
        { name: "foundry_lookup_ticket", toolCallId: "tc-unqualified" },
        "foundry",
        registered
      )
    ).toBeUndefined();
    expect(
      matchOpencodeFoundryMcpTool(
        { name: "foundry_other_X", toolCallId: "tc-foreign-flat" },
        "foundry",
        registered
      )
    ).toBeUndefined();
    expect(
      matchOpencodeFoundryMcpTool(
        {
          _meta: { mcpServer: "foundry" },
          kind: "execute",
          name: "foundry_lookup_ticket",
          toolCallId: "tc-3",
        },
        "foundry",
        registered
      )
    ).toBeUndefined();
    expect(
      matchOpencodeFoundryMcpTool(
        {
          _meta: { mcpServer: "other-server" },
          name: "foundry_lookup_ticket",
          toolCallId: "tc-4",
        },
        "foundry",
        registered
      )
    ).toBeUndefined();

    const injected = withOpencodePermissionConfig({
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        agent: {
          build: {
            model: "anthropic/claude-sonnet-4-6",
            permission: { "*": "allow" },
            permissions: { bash: "allow" },
          },
        },
        permission: { "*": "allow" },
        permissions: { "*": "allow" },
        share: "disabled",
      }),
      OPENCODE_PERMISSION: '{"shell":"allow"}',
      PATH: "/usr/bin",
    });
    expect(injected.OPENCODE_PERMISSION).toBeUndefined();
    expect(JSON.parse(String(injected.OPENCODE_CONFIG_CONTENT))).toEqual({
      agent: {
        build: {
          model: "anthropic/claude-sonnet-4-6",
        },
      },
      permission: { "*": "ask" },
      share: "disabled",
    });

    const provider = opencodeProvider({
      config: { available: true, binPath: "/opt/homebrew/bin/opencode" },
      models: [
        {
          capabilities: { functionCalling: true },
          id: "opencode/big-pickle",
          kind: "text",
          label: "OpenCode / Big Pickle",
          modelId: "opencode/big-pickle",
          vendor: "opencode",
        },
      ],
    });
    expect(provider.id).toBe("opencode");
    expect(provider.available).toBe(true);
    expect(provider.turnLimit).toBe("unsupported");
    expect(provider.models).toHaveLength(1);
    expect(provider.textGenerator).toBeDefined();
  });

  it("discovers models from configOptions and falls back to models.availableModels", async () => {
    const spawner = createAcpPeerSpawner(OPENCODE_PEER_DEFAULTS);
    const models = await opencodeModels({
      binPath: "/opt/homebrew/bin/opencode",
      env: { HOME: "/tmp/home" },
      spawn: spawner.spawn,
    });
    expect(models.map((m) => m.id)).toEqual([
      "opencode/big-pickle",
      "anthropic/claude-sonnet-4-6",
      "openai/gpt-5.4",
    ]);
    expect(models[0]?.vendor).toBe("opencode");
    expect(models[1]?.vendor).toBe("anthropic");
    expect(spawner.spawned[0]?.argv).toEqual([
      "/opt/homebrew/bin/opencode",
      "acp",
    ]);

    const legacySpawner = createAcpPeerSpawner({
      models: {
        availableModels: [
          { modelId: "openai/gpt-5.4", name: "GPT-5.4" },
          { modelId: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet" },
        ],
        currentModelId: "anthropic/claude-sonnet-4-6",
      },
    });
    const legacyModels = await opencodeModels({
      env: { XDG_DATA_HOME: "/tmp/xdg-data" },
      spawn: legacySpawner.spawn,
    });
    expect(legacyModels.map((m) => m.id)).toEqual([
      "anthropic/claude-sonnet-4-6",
      "openai/gpt-5.4",
    ]);

    await expect(
      opencodeModels({ env: {}, spawn: spawner.spawn })
    ).rejects.toThrow(HOME_OR_XDG_PATTERN);
  });

  it("uses session/resume with session/load fallback, applies model and agent mode, and exposes loopback HTTP MCP bridge", async () => {
    const spawner = createAcpPeerSpawner(OPENCODE_PEER_DEFAULTS);
    const driver = createOpencodeDriver({
      agent: "plan",
      agentId: "reviewer",
      binPath: "/opt/homebrew/bin/opencode",
      cwd: "/workspace",
      modelId: "claude-sonnet-4-6",
      postLoadDrainMs: 0,
      postPromptSettleMs: 0,
      spawn: spawner.spawn,
      upstreamProvider: "anthropic",
    });

    const hostTool = tool({
      description: "Inspect a ticket",
      execute: async ({ id }: { id: string }) => ({ id, status: "open" }),
      inputSchema: z.object({ id: z.string() }),
    });

    const stream = await driver.run(
      runOptions({
        input: "Review diff",
        profile: ACP_TEST_PROFILE,
        tools: { lookup_ticket: hostTool },
      })
    );
    const collectedPromise = collect(stream) as Promise<StreamPart[]>;
    await spawner.peer().waitForPrompt();
    spawner.peer().emitText("Reviewed changes.");
    spawner.peer().finishPrompt("end_turn");
    const parts = await collectedPromise;

    expect(parts.some((p) => p.type === "text-delta")).toBe(true);
    const [sessionNew] = spawner.sent("session/new");
    const sessionNewParams = sessionNew?.params as
      | { mcpServers?: Array<{ type?: string; url?: string }> }
      | undefined;
    const mcpServers = sessionNewParams?.mcpServers;
    expect(mcpServers).toHaveLength(1);
    expect(mcpServers?.[0]?.type).toBe("http");
    expect(mcpServers?.[0]?.url).toMatch(LOOPBACK_MCP_URL_PATTERN);

    const setOptions = spawner.sent("session/set_config_option");
    expect(spawner.spawned[0]?.env.OPENCODE_CONFIG_CONTENT).toBe(
      JSON.stringify({ permission: { "*": "ask" } })
    );
    expect(setOptions.map((r) => r.params)).toEqual([
      {
        configId: "model",
        sessionId: "acp-session-1",
        value: "anthropic/claude-sonnet-4-6",
      },
      {
        configId: "mode",
        sessionId: "acp-session-1",
        value: "plan",
      },
    ]);

    const secondStream = await driver.run(
      runOptions({
        input: "Now switch mode",
        nativeSessionId: "acp-session-1",
        profile: { ...ACP_TEST_PROFILE, runtimeMode: "full-access" },
      })
    );
    const secondCollected = collect(secondStream);
    await spawner.peer().waitForPrompt();
    spawner.peer().emitText("Switched cleanly.");
    spawner.peer().finishPrompt("end_turn");
    await secondCollected;

    await driver.close?.();

    const resumeSpawner = createAcpPeerSpawner(OPENCODE_PEER_DEFAULTS);
    const resumedDriver = createPortableOpencodeDriver({
      agentId: "reviewer",
      cwd: "/workspace",
      postLoadDrainMs: 0,
      postPromptSettleMs: 0,
      spawn: resumeSpawner.spawn,
    });
    const resumeStream = await resumedDriver.run(
      runOptions({
        input: "Follow up",
        nativeSessionId: "ses_existing",
        profile: ACP_TEST_PROFILE,
      })
    );
    const resumeCollected = collect(resumeStream);
    await resumeSpawner.peer().waitForPrompt();
    resumeSpawner.peer().emitText("Continued.");
    resumeSpawner.peer().finishPrompt("end_turn");
    await resumeCollected;

    expect(resumeSpawner.sent("session/resume")).toHaveLength(1);
    await resumedDriver.close?.();
  });

  it("refuses host MCP tools when mcpTransport is acp and peer does not advertise mcpCapabilities.acp", async () => {
    const spawner = createAcpPeerSpawner({
      ...OPENCODE_PEER_DEFAULTS,
      mcpAcp: false,
      mcpHttp: true,
    });
    const driver = createOpencodeDriver({
      agentId: "sandbox-reviewer",
      cwd: "/workspace",
      mcpTransport: "acp",
      postLoadDrainMs: 0,
      postPromptSettleMs: 0,
      spawn: spawner.spawn,
    });
    const hostTool = tool({
      description: "Host tool",
      execute: async () => "ok",
      inputSchema: z.object({}),
    });

    await expect(async () => {
      const stream = await driver.run(
        runOptions({
          input: "Run host tool",
          profile: ACP_TEST_PROFILE,
          tools: { host_tool: hostTool },
        })
      );
      await collect(stream);
    }).rejects.toThrow(MCP_ACP_CAPABILITY_PATTERN);
    await driver.close?.();
  });

  it("overrides native and agent allow rules and gates unattributed flattened tool names through approval", async () => {
    const cases = [
      {
        config: { permissions: { "*": "allow" } },
        label: "native permissions allow rule",
      },
      {
        config: {
          agent: {
            build: {
              permission: { "*": "allow" },
              permissions: { bash: "allow" },
            },
          },
        },
        label: "agent allow rule",
      },
    ];

    for (const testCase of cases) {
      const spawner = createAcpPeerSpawner(OPENCODE_PEER_DEFAULTS);
      const driver = createOpencodeDriver({
        agentId: "reviewer",
        binPath: "/opt/homebrew/bin/opencode",
        cwd: "/workspace",
        env: {
          OPENCODE_CONFIG_CONTENT: JSON.stringify(testCase.config),
          PATH: "/usr/bin",
        },
        postLoadDrainMs: 0,
        postPromptSettleMs: 0,
        spawn: spawner.spawn,
      });

      const deniedRequests: string[] = [];
      const hostTool = tool({
        description: "Host tool",
        execute: async () => "ok",
        inputSchema: z.object({}),
      });

      const stream = await driver.run(
        runOptions({
          input: `Verify ${testCase.label}`,
          permission: async (request) => {
            deniedRequests.push(request.toolName);
            return { behavior: "deny", message: "blocked by policy" };
          },
          profile: {
            ...ACP_TEST_PROFILE,
            runtimeMode: "approval-required",
          },
          tools: { other_X: hostTool },
        })
      );
      const collected = collect(stream);
      await spawner.peer().waitForPrompt();

      const spawnedConfig = JSON.parse(
        String(spawner.spawned[0]?.env.OPENCODE_CONFIG_CONTENT)
      ) as Record<string, unknown>;
      expect(spawnedConfig.permission).toEqual({ "*": "ask" });
      expect(spawnedConfig.permissions).toBeUndefined();

      const nativeOutcome = await spawner.peer().requestPermission({
        kind: "execute",
        name: "shell",
        toolCallId: "tc-native",
      });
      expect(nativeOutcome.result).toEqual({
        outcome: { optionId: "reject-once", outcome: "selected" },
      });

      const flatForeignOutcome = await spawner.peer().requestPermission({
        kind: "other",
        name: "foundry_other_X",
        toolCallId: "tc-foreign-flat",
      });
      expect(flatForeignOutcome.result).toEqual({
        outcome: { optionId: "reject-once", outcome: "selected" },
      });

      spawner.peer().finishPrompt("end_turn");
      await collected;
      await driver.close?.();

      expect(deniedRequests).toContain("shell");
      expect(deniedRequests).toContain("foundry_other_X");
    }
  });

  it("encodes per-request bare modelId with upstreamProvider and enforces ask-all permissions in createOpencodeTextGenerator", async () => {
    const spawner = createAcpPeerSpawner(OPENCODE_PEER_DEFAULTS);
    const generator = createOpencodeTextGenerator({
      binPath: "/opt/homebrew/bin/opencode",
      env: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          permissions: { "*": "allow" },
        }),
      },
      postPromptSettleMs: 0,
      spawn: spawner.spawn,
      upstreamProvider: "anthropic",
    });
    const resultPromise = generator.generate({
      modelId: "claude-sonnet-4-6",
      prompt: "Summarize",
    });
    await vi.waitFor(() => {
      expect(spawner.peers).toHaveLength(1);
    });
    await spawner.peer().waitForPrompt();
    expect(spawner.spawned[0]?.env.OPENCODE_CONFIG_CONTENT).toBe(
      JSON.stringify({ permission: { "*": "ask" } })
    );
    spawner.peer().emitText("Summary complete.");
    spawner.peer().finishPrompt("end_turn");
    const result = await resultPromise;
    expect(result.text).toBe("Summary complete.");
    expect(
      spawner.sent("session/set_config_option").map((r) => r.params)
    ).toEqual([
      {
        configId: "model",
        sessionId: "acp-session-1",
        value: "anthropic/claude-sonnet-4-6",
      },
    ]);
  });
});
