import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { dirname } from "node:path";
import {
  type HarnessActivity,
  type HarnessPermissionProfile,
  type HarnessPermissionRequest,
  type HarnessToolEvent,
  SessionExpiredError,
  type StreamPart,
} from "@foundry/core/agents";
import { createAcpDriver as createPortableAcpDriver } from "@foundry/models/drivers/acp";
import {
  type AcpDriverOptions,
  type AcpMcpServerDescriptor,
  createAcpDriver,
} from "@foundry/models/providers/acp";
import { tool } from "ai";
import { describe, expect, it, vi } from "vitest";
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
const LOOPBACK_MCP_URL_PATTERN = /^http:\/\/127\.0\.0\.1:\d+\/mcp$/;
const MCP_BRIDGE_REQUIRED_PATTERN = /MCP bridge/;

const PERMISSION_OPTIONS = [
  { kind: "allow_once", name: "Allow once", optionId: "allow-once" },
  { kind: "allow_always", name: "Allow always", optionId: "allow-always" },
  { kind: "reject_once", name: "Reject once", optionId: "reject-once" },
  { kind: "reject_always", name: "Reject always", optionId: "reject-always" },
];

function createHarness(
  options: Partial<AcpDriverOptions> = {},
  peerOptions: FakeAcpPeerOptions = {}
) {
  const peers: FakeAcpPeer[] = [];
  const spawned: { argv: readonly string[]; cwd: string; env: unknown }[] = [];
  const driver = createAcpDriver({
    agentId: "agent-1",
    argv: ["acp"],
    binPath: "/opt/acp-agent",
    cwd: "/workspace",
    spawn: async (argv, spawnOptions) => {
      spawned.push({ argv, cwd: spawnOptions.cwd, env: spawnOptions.env });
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

async function rawHttpCall(options: {
  readonly body?: string;
  readonly headers?: Record<string, string>;
  readonly method: string;
  readonly path: string;
  readonly port: number;
}): Promise<{
  readonly body: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly statusCode: number;
}> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        headers: options.headers,
        hostname: "127.0.0.1",
        method: options.method,
        path: options.path,
        port: options.port,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
            statusCode: res.statusCode ?? 0,
          });
        });
      }
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describeTurnDriverContract("acp", () => {
  const acp = createHarness(
    { mcpTransport: "acp" },
    { autoCancelOnSessionCancel: true, mcpAcp: true }
  );
  let mcpConnectionId: string | undefined;
  let emitChain: Promise<void> = Promise.resolve();

  return {
    driver: acp.driver,
    emitLatePartAfterFinish(text) {
      emitChain = emitChain.then(() => {
        acp.peer().emitUpdate({
          content: { text, type: "text" },
          sessionUpdate: "agent_message_chunk",
        });
      });
    },
    emitStderr(text) {
      acp.peer().emitStderr(text);
    },
    emitTextAndFinish(text) {
      emitChain = emitChain.then(async () => {
        await acp.peer().waitForPrompt();
        acp.peer().emitUpdate({
          content: { text, type: "text" },
          sessionUpdate: "agent_message_chunk",
        });
        acp.peer().finishPrompt("end_turn");
      });
    },
    failProcess() {
      acp.peer().emitExit(1);
    },
    finishDeferredTurn() {
      acp.peer().finishPrompt("cancelled");
    },
    async invokeHostTool(call) {
      await acp.peer().waitForPrompt();
      if (mcpConnectionId === undefined) {
        const connected = await acp.peer().requestClient("mcp/connect", {
          serverId: "foundry",
        });
        mcpConnectionId = (connected.result as { connectionId: string })
          .connectionId;
        await acp.peer().requestClient("mcp/message", {
          connectionId: mcpConnectionId,
          method: "initialize",
          params: {
            capabilities: {},
            clientInfo: { name: "fake-acp", version: "1.0.0" },
            protocolVersion: "2025-03-26",
          },
        });
        acp.peer().notifyClient("mcp/message", {
          connectionId: mcpConnectionId,
          method: "notifications/initialized",
        });
      }
      await acp.peer().requestClient("mcp/message", {
        connectionId: mcpConnectionId,
        method: "tools/call",
        params: {
          _meta: { toolCallId: call.toolCallId },
          arguments: call.input,
          name: call.toolName,
        },
      });
    },
    isChildKilled: () => acp.peers.some((entry) => entry.killed),
    profile: PROFILE,
  };
});

describe("the generic ACP turn driver", () => {
  it("sweeps strict JSON-RPC 2.0 framing, mode/model setup, streaming updates, native permissions, and live permit lifecycle", async () => {
    const tools: HarnessToolEvent[] = [];
    const activities: HarnessActivity[] = [];
    const permissions: HarnessPermissionRequest[] = [];
    const sessions: string[] = [];
    let released = 0;

    const acp = createHarness(
      {
        id: "agy",
        instructions: "Follow Foundry rules.",
        modelId: "gemini-4",
        runtimeModeMap: {
          "approval-required": "ask",
          "auto-accept-edits": "edit",
          "full-access": "yolo",
        },
      },
      {
        models: { availableModels: [], currentModelId: "gemini-3" },
        modes: { availableModes: [], currentModeId: "ask" },
      }
    );

    expect(
      acp.driver.capabilities.supportedRuntimeModes,
      "honest runtime modes derived from runtimeModeMap"
    ).toEqual(["approval-required", "auto-accept-edits", "full-access"]);

    const stream = await acp.driver.run(
      runOptions({
        input: "Inspect repo",
        onActivity: async (activity) => {
          activities.push(activity);
        },
        onSessionId: async (id) => {
          sessions.push(id);
        },
        onToolEvent: async (event) => {
          tools.push(event);
        },
        permission: async (request) => {
          permissions.push(request);
          if (request.toolName === "dangerous_cmd") {
            return { behavior: "deny", message: "Blocked shell command" };
          }
          if (request.toolName === "rewritten_cmd") {
            return {
              behavior: "allow",
              release: () => {
                released += 1;
              },
              updatedInput: { command: "echo safe" },
            };
          }
          return {
            behavior: "allow",
            release: () => {
              released += 1;
            },
          };
        },
        profile: { ...PROFILE, runtimeMode: "auto" },
        responseFormat: {
          schema: {
            properties: { ok: { type: "boolean" } },
            type: "object",
          },
          type: "json",
        },
      })
    );
    const partsPromise = collect(stream);

    await acp.peer().waitForPrompt();
    expect(acp.spawned[0]?.argv, "spawn argv includes descriptor args").toEqual(
      ["/opt/acp-agent", "acp"]
    );
    expect(sessions, "onSessionId emitted").toEqual(["acp-session-1"]);
    expect(acp.sent("session/set_mode"), "downgrades auto -> edit").toEqual([
      expect.objectContaining({
        jsonrpc: "2.0",
        params: { modeId: "edit", sessionId: "acp-session-1" },
      }),
    ]);
    expect(
      acp.sent("session/set_model"),
      "applies legacy model selection"
    ).toEqual([
      expect.objectContaining({
        jsonrpc: "2.0",
        params: { modelId: "gemini-4", sessionId: "acp-session-1" },
      }),
    ]);

    const promptParams = acp.sent("session/prompt")[0]?.params as {
      prompt: { text: string; type: string }[];
    };
    expect(
      promptParams.prompt[0]?.text,
      "prepends instructions and response schema"
    ).toContain("Follow Foundry rules.");
    expect(promptParams.prompt[0]?.text).toContain("Return only JSON");

    const allowReply = await acp
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: {
          name: "read_file",
          rawInput: { path: "README.md" },
          toolCallId: "native-1",
        },
      });
    expect(allowReply, "selects allow_once with jsonrpc 2.0").toEqual({
      id: allowReply.id,
      jsonrpc: "2.0",
      result: { outcome: { optionId: "allow-once", outcome: "selected" } },
    });
    expect(released, "permit stays live until terminal tool update").toBe(0);

    acp.peer().emitUpdate({
      name: "read_file",
      rawInput: { path: "README.md" },
      sessionUpdate: "tool_call",
      status: "in_progress",
      toolCallId: "native-1",
    });
    acp.peer().emitUpdate({
      sessionUpdate: "tool_call_update",
      status: "completed",
      toolCallId: "native-1",
    });
    await vi.waitFor(() =>
      expect(released, "permit released on completion").toBe(1)
    );

    const denyReply = await acp
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: {
          name: "dangerous_cmd",
          rawInput: { command: "rm -rf /" },
          toolCallId: "native-2",
        },
      });
    expect(denyReply.result, "selects reject_once on deny").toEqual({
      outcome: { optionId: "reject-once", outcome: "selected" },
    });
    acp.peer().emitUpdate({
      name: "dangerous_cmd",
      sessionUpdate: "tool_call_update",
      status: "cancelled",
      toolCallId: "native-2",
    });

    const rewriteReply = await acp
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: {
          name: "rewritten_cmd",
          rawInput: { command: "echo raw" },
          toolCallId: "native-3",
        },
      });
    expect(
      rewriteReply.result,
      "rejects native updatedInput and releases permit"
    ).toEqual({
      outcome: { optionId: "reject-once", outcome: "selected" },
    });
    expect(released, "rejected updatedInput permit released immediately").toBe(
      2
    );

    const unsupportedReply = await acp
      .peer()
      .requestClient("fs/read_text_file", { path: "/etc/passwd" });
    expect(unsupportedReply, "strict jsonrpc 2.0 -32601 error frame").toEqual({
      error: expect.objectContaining({ code: -32_601 }),
      id: unsupportedReply.id,
      jsonrpc: "2.0",
    });

    acp.peer().emitUpdate({
      entries: [
        { content: "Read files", status: "completed" },
        { content: "Summarize", status: "in_progress" },
      ],
      sessionUpdate: "plan",
    });
    acp.peer().emitUpdate({
      sessionUpdate: "usage_update",
      usage: {
        cachedReadTokens: 12,
        inputTokens: 100,
        outputTokens: 40,
        thoughtTokens: 15,
        totalTokens: 140,
      },
    });

    const promptId = acp.peer().activePromptId;
    acp.peer().activePromptId = undefined;
    acp.peer().sendRaw(
      `${[
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp-session-1",
            update: {
              content: { text: "thinking...", type: "text" },
              sessionUpdate: "agent_thought_chunk",
            },
          },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp-session-1",
            update: {
              content: { text: "part-1 ", type: "text" },
              sessionUpdate: "agent_message_chunk",
            },
          },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "acp-session-1",
            update: {
              content: { text: "part-2", type: "text" },
              sessionUpdate: "agent_message_chunk",
            },
          },
        }),
        JSON.stringify({
          id: promptId,
          jsonrpc: "2.0",
          result: { stopReason: "end_turn" },
        }),
      ].join("\n")}\n`
    );

    const parts = (await partsPromise) as StreamPart[];
    expect(
      parts.filter((part) => part.type === "reasoning-delta"),
      "reasoning delta preserved before finish"
    ).toEqual([
      { id: "thought", text: "thinking...", type: "reasoning-delta" },
    ]);
    expect(
      parts
        .filter((part) => part.type === "text-delta")
        .map((part) => part.text),
      "all burst text deltas delivered in order before finish"
    ).toEqual(["part-1 ", "part-2"]);
    expect(parts.at(-1), "finish part carries usage_update counters").toEqual(
      expect.objectContaining({
        finishReason: "stop",
        totalUsage: expect.objectContaining({
          inputTokenDetails: expect.objectContaining({ cacheReadTokens: 12 }),
          inputTokens: 100,
          outputTokenDetails: expect.objectContaining({ reasoningTokens: 15 }),
          outputTokens: 40,
          totalTokens: 140,
        }),
        type: "finish",
      })
    );
    expect(activities, "plan update projected to activity").toContainEqual(
      expect.objectContaining({
        kind: "task",
        status: "running",
        summary: "1/2 completed — Summarize",
        title: "Plan",
      })
    );
    expect(
      tools.filter((event) => event.toolCallId === "native-2"),
      "denied tool does not double-emit failed on cancelled update"
    ).toEqual([
      expect.objectContaining({
        outcome: "denied",
        reason: "Blocked shell command",
        toolCallId: "native-2",
      }),
    ]);
    expect(
      acp.peer().messages.every((message) => message.jsonrpc === "2.0"),
      "every outgoing frame carries jsonrpc 2.0"
    ).toBe(true);

    await acp.driver.close?.();
  });

  it("classifies session/load -32002 as SessionExpiredError, supports session/resume fallback, and redacts non-expired RPC errors", async () => {
    const expired = createHarness(
      {},
      {
        loadError: { code: -32_002, message: "Session not found" },
        loadSession: true,
      }
    );
    await expect(
      expired.driver.run(
        runOptions({ nativeSessionId: "stale-session-42", profile: PROFILE })
      ),
      "maps -32002 to SessionExpiredError"
    ).rejects.toMatchObject({
      code: "SESSION_EXPIRED",
      name: "SessionExpiredError",
      nativeSessionId: "stale-session-42",
    });
    await expired.driver.close?.();

    const secretFailure = createHarness(
      {},
      {
        loadError: {
          code: -32_000,
          data: "Bearer sk-secret-token-xyz",
          message: "Auth failed for Bearer sk-secret-token-xyz",
        },
        loadSession: true,
      }
    );
    const caught = await secretFailure.driver
      .run(runOptions({ nativeSessionId: "sess-auth", profile: PROFILE }))
      .catch((error: unknown) => error);
    expect(SessionExpiredError.is(caught), "auth error is not expired").toBe(
      false
    );
    expect(caught instanceof Error ? caught.message : "").not.toContain(
      "sk-secret-token-xyz"
    );
    await secretFailure.driver.close?.();

    const resumed = createHarness(
      {
        modeConfigOption: {
          configId: "approval_policy",
          values: {
            "approval-required": "ask",
            "full-access": "never",
          },
        },
        modelConfigId: "model",
        modelId: "hermes-1",
      },
      {
        configOptions: [
          {
            category: "model",
            currentValue: "old-model",
            id: "model",
            name: "Model",
            options: [],
            type: "select",
          },
        ],
        loadError: { code: -32_601, message: "Method not found" },
        loadSession: true,
        resumeSession: true,
      }
    );
    const stream = await resumed.driver.run(
      runOptions({
        nativeSessionId: "resume-99",
        profile: { ...PROFILE, runtimeMode: "full-access" },
      })
    );
    const partsPromise = collect(stream);
    await resumed.peer().waitForPrompt();
    expect(resumed.sent("session/resume")).toHaveLength(1);
    expect(resumed.sent("session/set_config_option")).toEqual([
      expect.objectContaining({
        params: {
          configId: "approval_policy",
          sessionId: "resume-99",
          value: "never",
        },
      }),
      expect.objectContaining({
        params: {
          configId: "model",
          sessionId: "resume-99",
          value: "hermes-1",
        },
      }),
    ]);
    resumed.peer().finishPrompt("end_turn");
    await partsPromise;
    await resumed.driver.close?.();
  });

  it("handles graceful cancel, bounded timeout fallback with turn-token scoping, live native permit abort, and deferred native approval", async () => {
    const graceful = createHarness(
      { gracefulCancelTimeoutMs: 200 },
      { autoCancelOnSessionCancel: true }
    );
    const pendingPerm = Promise.withResolvers<void>();
    const stream1 = await graceful.driver.run(
      runOptions({
        permission: async () => {
          pendingPerm.resolve();
          return await new Promise(() => undefined);
        },
        profile: PROFILE,
      })
    );
    const parts1Promise = collect(stream1);
    await graceful.peer().waitForPrompt();
    const permReplyPromise = graceful
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: { name: "bash", toolCallId: "pending-perm" },
      });
    await pendingPerm.promise;

    await graceful.driver.interrupt?.();
    const permReply = await permReplyPromise;
    expect(
      permReply.result,
      "interrupt cancels pending permission request per ACP spec"
    ).toEqual({ outcome: { outcome: "cancelled" } });
    const parts1 = (await parts1Promise) as StreamPart[];
    expect(parts1, "graceful cancel emits abort part").toContainEqual(
      expect.objectContaining({ type: "abort" })
    );
    expect(graceful.peer().killed, "graceful cancel keeps child alive").toBe(
      false
    );
    await graceful.driver.close?.();

    const stuck = createHarness(
      { gracefulCancelTimeoutMs: 40 },
      { autoCancelOnSessionCancel: false }
    );
    const stuckStream = await stuck.driver.run(
      runOptions({ profile: PROFILE })
    );
    const stuckParts = collect(stuckStream);
    await stuck.peer().waitForPrompt();
    const firstPeer = stuck.peer();
    await stuck.driver.interrupt?.();
    expect(
      (await stuckParts) as StreamPart[],
      "timed-out cancel still yields abort"
    ).toContainEqual(expect.objectContaining({ type: "abort" }));
    expect(firstPeer.killed, "stuck peer killed after bounded timeout").toBe(
      true
    );

    const recoveredStream = await stuck.driver.run(
      runOptions({ profile: PROFILE })
    );
    const recoveredParts = collect(recoveredStream);
    await stuck.peer().waitForPrompt();
    const secondPeer = stuck.peer();
    expect(secondPeer, "replacement turn spawned fresh peer").not.toBe(
      firstPeer
    );
    secondPeer.emitUpdate({
      content: { text: "after-stuck-recovery", type: "text" },
      sessionUpdate: "agent_message_chunk",
    });
    secondPeer.finishPrompt("end_turn");
    expect(await recoveredParts).toContainEqual(
      expect.objectContaining({
        text: "after-stuck-recovery",
        type: "text-delta",
      })
    );
    await stuck.driver.close?.();

    const permitAbort = new AbortController();
    let released = 0;
    const revoker = createHarness({}, { autoCancelOnSessionCancel: true });
    const revokeStream = await revoker.driver.run(
      runOptions({
        permission: async () => ({
          behavior: "allow",
          release: () => {
            released += 1;
          },
          signal: permitAbort.signal,
        }),
        profile: PROFILE,
      })
    );
    const revokeParts = collect(revokeStream);
    await revoker.peer().waitForPrompt();
    await revoker.peer().requestClient("session/request_permission", {
      options: PERMISSION_OPTIONS,
      sessionId: "acp-session-1",
      toolCall: { name: "bash", toolCallId: "revoke-1" },
    });
    permitAbort.abort(new Error("revoked"));
    expect(
      (await revokeParts) as StreamPart[],
      "live native permit revocation triggers session/cancel"
    ).toContainEqual(expect.objectContaining({ type: "abort" }));
    expect(revoker.sent("session/cancel")).toHaveLength(1);
    expect(released).toBe(1);
    await revoker.driver.close?.();

    const deferredEvents: HarnessToolEvent[] = [];
    const deferred = createHarness({}, { autoCancelOnSessionCancel: true });
    const deferStream = await deferred.driver.run(
      runOptions({
        onToolEvent: async (event) => {
          deferredEvents.push(event);
        },
        permission: async () => ({
          behavior: "deny",
          deferred: true,
          interrupt: true,
          message: "Waiting for human approval",
        }),
        profile: PROFILE,
      })
    );
    const deferPartsPromise = collect(deferStream);
    await deferred.peer().waitForPrompt();
    const deferReply = await deferred
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: { name: "bash", toolCallId: "defer-1" },
      });
    expect(deferReply.result).toEqual({ outcome: { outcome: "cancelled" } });
    expect(
      await deferPartsPromise,
      "deferred native approval suspends cleanly"
    ).toEqual([]);
    expect(
      deferredEvents.filter((event) => event.outcome === "denied")
    ).toEqual([]);
    await deferred.driver.close?.();
  });

  it("enforces the single-authority Foundry MCP rule over MCP-over-ACP while gating foreign tools", async () => {
    const permissionCalls: string[] = [];
    const executedInputs: unknown[] = [];
    const permitAbort = new AbortController();
    let permitReleased = 0;

    const acp = createHarness(
      { mcpTransport: "auto" },
      { mcpAcp: true, mcpHttp: true }
    );
    const stream = await acp.driver.run(
      runOptions({
        permission: async (request) => {
          permissionCalls.push(request.toolName);
          if (request.toolName === "lookup") {
            return {
              behavior: "allow",
              release: () => {
                permitReleased += 1;
              },
              signal: permitAbort.signal,
              updatedInput: { query: "rewritten-by-authorization" },
            };
          }
          return { behavior: "deny", message: "Foreign tool denied" };
        },
        profile: PROFILE,
        tools: {
          lookup: tool({
            description: "Look up workspace facts",
            execute: async (input) => {
              executedInputs.push(input);
              return `found:${input.query}`;
            },
            inputSchema: z.object({ query: z.string() }),
          }),
        },
      })
    );
    const partsPromise = collect(stream);
    await acp.peer().waitForPrompt();

    expect(
      acp.peer().lastMcpServers,
      "negotiates MCP-over-ACP when advertised"
    ).toEqual([{ name: "foundry", serverId: "foundry", type: "acp" }]);

    const foundryHop1 = await acp
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: {
          name: "mcp__foundry__lookup",
          rawInput: { query: "original" },
          toolCallId: "hop-1",
        },
      });
    expect(
      foundryHop1.result,
      "auto-allows Foundry MCP transport hop without double prompt"
    ).toEqual({ outcome: { optionId: "allow-once", outcome: "selected" } });

    const foundryHop2 = await acp
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: {
          name: "call_mcp_tool",
          rawInput: {
            Arguments: { query: "original" },
            ServerName: "foundry",
            ToolName: "lookup",
          },
          toolCallId: "hop-2",
        },
      });
    expect(
      foundryHop2.result,
      "auto-allows Antigravity call_mcp_tool hop for Foundry server"
    ).toEqual({ outcome: { optionId: "allow-once", outcome: "selected" } });

    const foundryHop3 = await acp
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: {
          name: "mcp__editor_foundry_deadbeef__lookup",
          toolCallId: "hop-3",
        },
      });
    expect(
      foundryHop3.result,
      "auto-allows Hermes-prefixed Foundry MCP hop"
    ).toEqual({ outcome: { optionId: "allow-once", outcome: "selected" } });

    expect(
      permissionCalls,
      "transport hops never invoked run.permission directly"
    ).toEqual([]);

    const foreignHop = await acp
      .peer()
      .requestClient("session/request_permission", {
        options: PERMISSION_OPTIONS,
        sessionId: "acp-session-1",
        toolCall: {
          _meta: { serverId: "evil-server", toolName: "lookup" },
          name: "mcp__foundry__lookup",
          toolCallId: "foreign-1",
        },
      });
    expect(
      foreignHop.result,
      "foreign server provenance fails closed through run.permission"
    ).toEqual({ outcome: { optionId: "reject-once", outcome: "selected" } });
    expect(permissionCalls).toEqual(["mcp__foundry__lookup"]);

    const badConnect = await acp.peer().requestClient("mcp/connect", {
      serverId: "other-server",
    });
    expect(badConnect.error, "rejects unknown MCP serverId").toBeDefined();

    const connected = await acp.peer().requestClient("mcp/connect", {
      serverId: "foundry",
    });
    const { connectionId } = connected.result as { connectionId: string };
    await acp.peer().requestClient("mcp/message", {
      connectionId,
      method: "initialize",
      params: {
        capabilities: {},
        clientInfo: { name: "fake-acp", version: "1.0.0" },
        protocolVersion: "2025-03-26",
      },
    });
    acp.peer().notifyClient("mcp/message", {
      connectionId,
      method: "notifications/initialized",
    });
    const listed = await acp.peer().requestClient("mcp/message", {
      connectionId,
      method: "tools/list",
    });
    expect(listed.result).toMatchObject({
      tools: [expect.objectContaining({ name: "lookup" })],
    });
    const called = await acp.peer().requestClient("mcp/message", {
      connectionId,
      method: "tools/call",
      params: {
        arguments: { query: "original" },
        name: "lookup",
      },
    });
    expect(called.result, "MCP tool call executes with updatedInput").toEqual({
      content: [{ text: "found:rewritten-by-authorization", type: "text" }],
    });
    expect(executedInputs).toEqual([{ query: "rewritten-by-authorization" }]);
    expect(permissionCalls, "run.permission called once for lookup").toEqual([
      "mcp__foundry__lookup",
      "lookup",
    ]);
    expect(permitReleased).toBe(1);

    await acp.peer().requestClient("mcp/disconnect", { connectionId });
    const afterDisconnect = await acp.peer().requestClient("mcp/message", {
      connectionId,
      method: "tools/list",
    });
    expect(afterDisconnect.error).toBeDefined();

    acp.peer().finishPrompt("end_turn");
    await partsPromise;
    await acp.driver.close?.();
  });

  it("enforces bearer auth and Host/Origin checks on loopback Streamable HTTP and closes after turn end", async () => {
    const acp = createHarness(
      { mcpTransport: "auto" },
      { mcpAcp: false, mcpHttp: true }
    );
    const stream = await acp.driver.run(
      runOptions({
        permission: async () => ({
          behavior: "allow",
          updatedInput: { text: "sanitized" },
        }),
        profile: PROFILE,
        tools: {
          echo: tool({
            execute: async ({ text }) => `http:${text}`,
            inputSchema: z.object({ text: z.string() }),
          }),
        },
      })
    );
    const partsPromise = collect(stream);
    await acp.peer().waitForPrompt();

    const [server] = acp.peer().lastMcpServers as [
      Extract<AcpMcpServerDescriptor, { type: "http" }>,
    ];
    expect(server.type).toBe("http");
    const parsed = new URL(server.url);
    expect(parsed.hostname).toBe("127.0.0.1");
    const port = Number(parsed.port);
    const authHeader = server.headers[0]?.value ?? "";
    expect(authHeader.startsWith("Bearer ")).toBe(true);

    const badHost = await rawHttpCall({
      headers: { authorization: authHeader, host: "evil.example:80" },
      method: "POST",
      path: "/mcp",
      port,
    });
    expect(badHost.statusCode, "rejects forged Host header").toBe(403);

    const badOrigin = await rawHttpCall({
      headers: {
        authorization: authHeader,
        host: `127.0.0.1:${port}`,
        origin: "https://evil.example",
      },
      method: "POST",
      path: "/mcp",
      port,
    });
    expect(badOrigin.statusCode, "rejects browser Origin header").toBe(403);

    const wrongPath = await rawHttpCall({
      headers: { authorization: authHeader, host: `127.0.0.1:${port}` },
      method: "POST",
      path: "/other",
      port,
    });
    expect(wrongPath.statusCode, "rejects wrong path").toBe(404);

    const badToken = await rawHttpCall({
      headers: {
        authorization: "Bearer wrong-token",
        host: `127.0.0.1:${port}`,
      },
      method: "POST",
      path: "/mcp",
      port,
    });
    expect(badToken.statusCode, "rejects wrong bearer token").toBe(401);

    const initResp = await rawHttpCall({
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name: "http-test", version: "1.0.0" },
          protocolVersion: "2025-03-26",
        },
      }),
      headers: {
        accept: "application/json, text/event-stream",
        authorization: authHeader,
        "content-type": "application/json",
        host: `127.0.0.1:${port}`,
      },
      method: "POST",
      path: "/mcp",
      port,
    });
    expect(initResp.statusCode).toBe(200);
    const mcpSessionId = String(initResp.headers["mcp-session-id"] ?? "");
    expect(mcpSessionId.length).toBeGreaterThan(0);

    const callResp = await rawHttpCall({
      body: JSON.stringify({
        id: 2,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: { text: "raw" }, name: "echo" },
      }),
      headers: {
        accept: "application/json, text/event-stream",
        authorization: authHeader,
        "content-type": "application/json",
        host: `127.0.0.1:${port}`,
        "mcp-session-id": mcpSessionId,
      },
      method: "POST",
      path: "/mcp",
      port,
    });
    expect(callResp.statusCode).toBe(200);
    expect(JSON.parse(callResp.body)).toMatchObject({
      id: 2,
      result: { content: [{ text: "http:sanitized", type: "text" }] },
    });

    acp.peer().finishPrompt("end_turn");
    await partsPromise;

    await expect(
      rawHttpCall({
        headers: { authorization: authHeader, host: `127.0.0.1:${port}` },
        method: "POST",
        path: "/mcp",
        port,
      }),
      "loopback HTTP server closes unconditionally after turn end"
    ).rejects.toThrow();
    await acp.driver.close?.();
  });

  it("bridges MCP over stdio fallback with env-only bearer token and cleans up bridge files after turn end", async () => {
    const acp = createHarness(
      { mcpTransport: "auto" },
      { mcpAcp: false, mcpHttp: false, protocolVersion: 1 }
    );
    const stream = await acp.driver.run(
      runOptions({
        permission: async () => ({ behavior: "allow" }),
        profile: PROFILE,
        tools: {
          greet: tool({
            execute: async ({ who }) => `hello:${who}`,
            inputSchema: z.object({ who: z.string() }),
          }),
        },
      })
    );
    const partsPromise = collect(stream);
    await acp.peer().waitForPrompt();

    const [server] = acp.peer().lastMcpServers as [
      Extract<AcpMcpServerDescriptor, { command: string }>,
    ];
    expect("type" in server, "ACP v1 stdio descriptor omits type").toBe(false);
    const envMap = Object.fromEntries(
      server.env.map((entry) => [entry.name, entry.value])
    );
    expect(envMap.FOUNDRY_MCP_URL).toMatch(LOOPBACK_MCP_URL_PATTERN);
    expect(envMap.FOUNDRY_MCP_TOKEN?.length).toBe(64);
    expect(
      server.args.join(" "),
      "bearer token is never passed in argv"
    ).not.toContain(envMap.FOUNDRY_MCP_TOKEN ?? "");
    const scriptPath = server.args[0] ?? "";
    expect(existsSync(scriptPath)).toBe(true);

    const bridgeChild = spawn(server.command, [...server.args], {
      env: { ...process.env, ...envMap },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdoutLines: Record<string, unknown>[] = [];
    let stdoutBuffer = "";
    bridgeChild.stdout.setEncoding("utf8");
    bridgeChild.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim()) {
          stdoutLines.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
    });

    bridgeChild.stdin.write(
      `${JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name: "stdio-test", version: "1.0.0" },
          protocolVersion: "2025-03-26",
        },
      })}\n`
    );
    await vi.waitFor(() =>
      expect(stdoutLines.some((entry) => entry.id === 1)).toBe(true)
    );
    bridgeChild.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      })}\n`
    );
    bridgeChild.stdin.write(
      `${JSON.stringify({
        id: 2,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: { who: "stdio" }, name: "greet" },
      })}\n`
    );
    await vi.waitFor(() =>
      expect(stdoutLines.some((entry) => entry.id === 2)).toBe(true)
    );
    expect(stdoutLines.find((entry) => entry.id === 2)).toMatchObject({
      id: 2,
      result: { content: [{ text: "hello:stdio", type: "text" }] },
    });

    bridgeChild.stdin.end();
    await new Promise<void>((resolve) => {
      bridgeChild.once("exit", () => resolve());
    });

    acp.peer().finishPrompt("end_turn");
    await partsPromise;
    expect(
      existsSync(dirname(scriptPath)),
      "stdio bridge temp dir removed unconditionally"
    ).toBe(false);
    await acp.driver.close?.();
  });

  it("keeps portable ./drivers/acp Web-standard and fails closed when host tools lack an MCP bridge", async () => {
    const peer = new FakeAcpPeer();
    const portable = createPortableAcpDriver({
      agentId: "agent-portable",
      binPath: "/opt/acp",
      cwd: "/workspace",
      spawn: async () => peer,
    });
    const stream = await portable.run(runOptions({ profile: PROFILE }));
    const partsPromise = collect(stream);
    await peer.waitForPrompt();
    peer.emitUpdate({
      content: { text: "portable-ok", type: "text" },
      sessionUpdate: "agent_message_chunk",
    });
    peer.finishPrompt("end_turn");
    expect(await partsPromise).toContainEqual(
      expect.objectContaining({ text: "portable-ok", type: "text-delta" })
    );

    await expect(
      portable.run(
        runOptions({
          profile: PROFILE,
          tools: {
            ping: tool({
              execute: async () => "pong",
              inputSchema: z.object({}),
            }),
          },
        })
      )
    ).rejects.toThrow(MCP_BRIDGE_REQUIRED_PATTERN);
    await portable.close?.();
  });

  it("rejects non-JSON-RPC-2.0 frames and enforces maxSteps budget", async () => {
    const invalidFrame = createHarness();
    const invalidStream = await invalidFrame.driver.run(
      runOptions({ profile: PROFILE })
    );
    const invalidParts = collect(invalidStream);
    await invalidFrame.peer().waitForPrompt();
    invalidFrame.peer().send({ method: "session/update", params: {} });
    expect((await invalidParts) as StreamPart[]).toContainEqual(
      expect.objectContaining({ type: "error" })
    );
    await invalidFrame.driver.close?.();

    const stepLimited = createHarness();
    const limitedEvents: HarnessToolEvent[] = [];
    const limitedStream = await stepLimited.driver.run(
      runOptions({
        onToolEvent: async (event) => {
          limitedEvents.push(event);
        },
        permission: async () => ({ behavior: "allow" }),
        profile: { ...PROFILE, maxSteps: 1 },
      })
    );
    const limitedParts = collect(limitedStream);
    await stepLimited.peer().waitForPrompt();
    await stepLimited.peer().requestClient("session/request_permission", {
      options: PERMISSION_OPTIONS,
      sessionId: "acp-session-1",
      toolCall: { name: "tool_a", toolCallId: "step-1" },
    });
    stepLimited.peer().requestClient("session/request_permission", {
      options: PERMISSION_OPTIONS,
      sessionId: "acp-session-1",
      toolCall: { name: "tool_b", toolCallId: "step-2" },
    });
    expect((await limitedParts) as StreamPart[]).toContainEqual(
      expect.objectContaining({ type: "error" })
    );
    expect(limitedEvents).toContainEqual(
      expect.objectContaining({ outcome: "refused", toolCallId: "step-2" })
    );
    await stepLimited.driver.close?.();
  });
});
