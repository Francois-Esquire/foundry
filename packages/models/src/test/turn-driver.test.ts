import type {
  LanguageModelV4,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import type {
  HarnessPermissionProfile,
  StreamPart,
} from "@foundry/core/agents";
import { createCodexDriver } from "@foundry/models/drivers/codex";
import { createPiDriver } from "@foundry/models/drivers/pi";
import { createClaudeCodeDriver } from "@foundry/models/providers/claude-code";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { ClaudeCodeSettings } from "ai-sdk-provider-claude-code";
import { describe, expect, it } from "vitest";
import { collect, FakeAppServer, runOptions } from "./helpers/fake-app-server";
import { FakePi } from "./helpers/fake-pi";
import { describeTurnDriverContract } from "./helpers/turn-driver-contract";

const PROFILE: HarnessPermissionProfile = {
  allowedTools: [],
  disallowedTools: [],
  maxSteps: 10,
  mode: "scheduled",
  unresolved: "deny",
};

describeTurnDriverContract("Codex", () => {
  const children: FakeAppServer[] = [];
  const driver = createCodexDriver({
    agentId: "agent-contract",
    binPath: "/opt/codex",
    cwd: "/workspace",
    modelId: "gpt-5.5",
    spawn: async () => {
      const child = new FakeAppServer();
      children.push(child);
      return child;
    },
  });
  const latest = () => children.at(-1) as FakeAppServer;
  return {
    driver,
    emitLatePartAfterFinish: (text) => {
      latest().send({
        method: "item/agentMessage/delta",
        params: { delta: text, itemId: "msg-late", threadId: "thread-1" },
      });
    },
    emitStderr: (text) => {
      latest().emitStderr(text);
    },
    emitTextAndFinish: (text) => {
      latest().send({
        method: "item/agentMessage/delta",
        params: { delta: text, itemId: "msg-1", threadId: "thread-1" },
      });
      latest().send({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed" },
        },
      });
    },
    failProcess: () => {
      latest().emitExit(1);
      latest().closeStdout();
    },
    finishDeferredTurn: () => {
      latest().send({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "interrupted" },
        },
      });
    },
    invokeHostTool: async ({ input, toolCallId, toolName }) => {
      latest().send({
        id: toolCallId,
        method: "item/tool/call",
        params: { arguments: input, callId: toolCallId, tool: toolName },
      });
      await new Promise<void>((resolve) => {
        const poll = () => {
          if (
            latest().messages.some(
              (entry) => entry.id === toolCallId && !("method" in entry)
            )
          ) {
            resolve();
            return;
          }
          setTimeout(poll, 2);
        };
        poll();
      });
    },
    isChildKilled: () => children.length > 0 && latest().killed,
    profile: PROFILE,
  };
});

describeTurnDriverContract("Pi", () => {
  const children: FakePi[] = [];
  const driver = createPiDriver({
    agentId: "agent-contract",
    binPath: "/opt/pi",
    cwd: "/workspace",
    modelId: "anthropic/test",
    spawn: async () => {
      const child = new FakePi();
      children.push(child);
      return child;
    },
    writeExtension: async () => "/tmp/contract-ext.mjs",
  });
  const latest = () => children.at(-1) as FakePi;
  return {
    driver,
    emitLatePartAfterFinish: (text) => {
      latest().send({
        assistantMessageEvent: {
          contentIndex: 0,
          delta: text,
          type: "text_delta",
        },
        type: "message_update",
      });
    },
    emitStderr: (text) => {
      latest().emitStderr(text);
    },
    emitTextAndFinish: (text) => {
      latest().send({
        assistantMessageEvent: {
          contentIndex: 0,
          delta: text,
          type: "text_delta",
        },
        type: "message_update",
      });
      latest().send({
        message: { role: "assistant", stopReason: "stop" },
        type: "message_end",
      });
      latest().send({ type: "agent_settled" });
    },
    failProcess: () => {
      latest().emitExit(1);
      latest().closeStdout();
    },
    finishDeferredTurn: () => {
      latest().send({ aborted: true, type: "agent_settled" });
    },
    invokeHostTool: async ({ input, toolCallId, toolName }) => {
      latest().send({
        id: toolCallId,
        method: "input",
        placeholder: JSON.stringify({ input, toolCallId, toolName }),
        title: "foundry.execute",
        type: "extension_ui_request",
      });
      await new Promise<void>((resolve) => {
        const poll = () => {
          if (
            latest().messages.some(
              (entry) =>
                entry.id === toolCallId &&
                entry.type === "extension_ui_response"
            )
          ) {
            resolve();
            return;
          }
          setTimeout(poll, 2);
        };
        poll();
      });
    },
    isChildKilled: () => children.length > 0 && latest().killed,
    profile: PROFILE,
  };
});

describeTurnDriverContract("Claude Code", () => {
  let controller:
    | ReadableStreamDefaultController<LanguageModelV4StreamPart>
    | undefined;
  let currentSettings: ClaudeCodeSettings | undefined;
  let currentClient: Client | undefined;
  let killed = false;
  let streamClosed = false;

  const closeStream = () => {
    if (streamClosed || !controller) {
      return;
    }
    streamClosed = true;
    controller.close();
  };

  const driver = createClaudeCodeDriver({
    agentId: "agent-contract",
    createModel: (modelId, settings) => {
      currentSettings = settings;
      const model: LanguageModelV4 = {
        doGenerate: () => Promise.reject(new Error("unused")),
        async doStream(callOptions) {
          streamClosed = false;
          killed = false;
          await settings.onSdkMessage?.({
            session_id: "claude-native-1",
            subtype: "init",
            type: "system",
          } as never);
          const sdkServer = settings.mcpServers?.foundry as
            | { instance?: Server }
            | undefined;
          if (sdkServer?.instance) {
            const [clientTransport, serverTransport] =
              InMemoryTransport.createLinkedPair();
            await sdkServer.instance.connect(serverTransport);
            currentClient = new Client({
              name: "contract-test",
              version: "1.0.0",
            });
            await currentClient.connect(clientTransport);
          } else {
            currentClient = undefined;
          }
          const stream = new ReadableStream<LanguageModelV4StreamPart>({
            start(streamController) {
              controller = streamController;
              callOptions.abortSignal?.addEventListener(
                "abort",
                () => {
                  killed = true;
                  if (!streamClosed) {
                    streamController.enqueue({
                      error: new Error("aborted"),
                      type: "error",
                    });
                    closeStream();
                  }
                },
                { once: true }
              );
            },
          });
          return { stream };
        },
        modelId,
        provider: "claude-code",
        specificationVersion: "v4",
        supportedUrls: {},
      };
      return model;
    },
    cwd: "/workspace",
    modelId: "sonnet",
    spawnClaudeCodeProcess: () => {
      throw new Error("unused");
    },
  });

  return {
    driver,
    emitLatePartAfterFinish: (text) => {
      if (!streamClosed) {
        controller?.enqueue({ delta: text, id: "late", type: "text-delta" });
      }
    },
    emitStderr: () => undefined,
    emitTextAndFinish: (text) => {
      controller?.enqueue({ delta: text, id: "t-1", type: "text-delta" });
      closeStream();
    },
    failProcess: () => {
      controller?.enqueue({
        error: new Error("Authorization: Bearer synthetic-review-secret"),
        type: "error",
      });
      closeStream();
    },
    finishDeferredTurn: () => {
      closeStream();
    },
    invokeHostTool: async ({ input, toolCallId, toolName }) => {
      const preHook = currentSettings?.hooks?.PreToolUse?.[0]?.hooks[0] as
        | ((...args: unknown[]) => Promise<Record<string, unknown>>)
        | undefined;
      const postHook = currentSettings?.hooks?.PostToolUse?.[0]?.hooks[0] as
        | ((...args: unknown[]) => Promise<unknown>)
        | undefined;
      const failHook = currentSettings?.hooks?.PostToolUseFailure?.[0]
        ?.hooks[0] as ((...args: unknown[]) => Promise<unknown>) | undefined;
      const preResult = await preHook?.({
        mcp_server: { name: "foundry", source: "sdk" },
        tool_input: input,
        tool_name: `mcp__foundry__${toolName}`,
        tool_use_id: toolCallId,
      });
      const decision = (
        preResult?.hookSpecificOutput as
          | { permissionDecision?: string }
          | undefined
      )?.permissionDecision;
      if (decision !== "allow") {
        return;
      }
      const response = await currentClient?.callTool({
        _meta: { "claudecode/toolUseId": toolCallId },
        arguments: input as Record<string, unknown>,
        name: toolName,
      });
      if (response?.isError) {
        await failHook?.({
          mcp_server: { name: "foundry", source: "sdk" },
          tool_input: input,
          tool_name: `mcp__foundry__${toolName}`,
          tool_use_id: toolCallId,
        });
      } else {
        await postHook?.({
          mcp_server: { name: "foundry", source: "sdk" },
          tool_input: input,
          tool_name: `mcp__foundry__${toolName}`,
          tool_use_id: toolCallId,
        });
      }
    },
    isChildKilled: () => killed,
    profile: PROFILE,
  };
});

describe("Codex stale turn isolation", () => {
  it("ignores stale turn completion, tool, and text notifications before turn/start and after a new turn starts", async () => {
    const child = new FakeAppServer();
    const driver = createCodexDriver({
      agentId: "agent-stale",
      binPath: "/opt/codex",
      cwd: "/workspace",
      modelId: "gpt-5.5",
      spawn: async () => child,
    });

    const firstStream = await driver.run(runOptions({ profile: PROFILE }));
    const firstParts = collect(firstStream);
    child.send({
      method: "item/agentMessage/delta",
      params: {
        delta: "first",
        itemId: "msg-0",
        threadId: "thread-1",
        turnId: "turn-0",
      },
    });
    child.send({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-0", status: "completed" },
      },
    });
    await firstParts;

    const toolEvents: unknown[] = [];
    const secondStream = await driver.run(
      runOptions({
        onSessionId: async () => {
          child.send({
            method: "item/started",
            params: {
              item: {
                command: "echo stale",
                id: "cmd-stale",
                type: "commandExecution",
              },
              threadId: "thread-1",
              turnId: "turn-0",
            },
          });
          child.send({
            method: "turn/completed",
            params: {
              threadId: "thread-1",
              turn: { id: "turn-0", status: "completed" },
            },
          });
          await new Promise((resolve) => setTimeout(resolve, 10));
        },
        onToolEvent: async (event) => {
          toolEvents.push(event);
        },
        profile: PROFILE,
      })
    );
    const secondPartsPromise = collect(secondStream);

    child.send({
      method: "item/agentMessage/delta",
      params: {
        delta: "stale-after-start",
        itemId: "msg-stale",
        threadId: "thread-1",
        turnId: "turn-0",
      },
    });
    child.send({
      method: "item/started",
      params: {
        item: {
          command: "echo stale-2",
          id: "cmd-stale-2",
          type: "commandExecution",
        },
        threadId: "thread-1",
        turnId: "turn-0",
      },
    });
    child.send({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-0", status: "completed" },
      },
    });
    child.send({
      method: "item/agentMessage/delta",
      params: {
        delta: "second",
        itemId: "msg-1",
        threadId: "thread-1",
        turnId: "turn-1",
      },
    });
    child.send({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "completed" },
      },
    });

    const secondParts = (await secondPartsPromise) as StreamPart[];
    expect(
      secondParts
        .filter((part) => part.type === "text-delta")
        .map((part) => part.text),
      "second turn receives only its own text"
    ).toEqual(["second"]);
    expect(toolEvents, "stale tool notifications ignored").toEqual([]);
    await driver.close?.();
  });

  it("delivers output and completes when a resumed thread's active turn emits under its original ID", async () => {
    const child = new FakeAppServer();
    const driver = createCodexDriver({
      agentId: "agent-resumed-active",
      binPath: "/opt/codex",
      cwd: "/workspace",
      modelId: "gpt-5.5",
      spawn: async () => child,
    });

    // FakeAppServer returns turn.id = "turn-1" (submission ID), while the
    // resumed thread continues emitting under its already-active "turn-existing".
    const stream = await driver.run(
      runOptions({ nativeSessionId: "thread-1", profile: PROFILE })
    );
    const partsPromise = collect(stream);

    child.send({
      method: "item/agentMessage/delta",
      params: {
        delta: "joined active turn",
        itemId: "msg-existing",
        threadId: "thread-1",
        turnId: "turn-existing",
      },
    });
    child.send({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-existing", status: "completed" },
      },
    });

    const parts = (await partsPromise) as StreamPart[];
    expect(
      parts
        .filter((part) => part.type === "text-delta")
        .map((part) => part.text),
      "receives output emitted under the active turn ID"
    ).toEqual(["joined active turn"]);
    await driver.close?.();
  });
});
