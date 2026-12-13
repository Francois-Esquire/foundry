import type { Options } from "@anthropic-ai/claude-agent-sdk";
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
import { describe, expect, it } from "vitest";
import { collect, FakeAppServer, runOptions } from "./helpers/fake-app-server";
import {
  createFakeClaudeQuery,
  type FakeClaudeQuery,
} from "./helpers/fake-claude-query";
import { FakePi } from "./helpers/fake-pi";
import { describeTurnDriverContract } from "./helpers/turn-driver-contract";

const PROFILE: HarnessPermissionProfile = {
  allowedTools: [],
  disallowedTools: [],
  maxSteps: 10,
  mode: "scheduled",
  unresolved: "deny",
};

const ENCODER = new TextEncoder();

function sendSplitUtf8Frame(
  sendBytes: (bytes: Uint8Array) => void,
  payload: unknown
): void {
  const frame = ENCODER.encode(`${JSON.stringify(payload)}\n`);
  const splitAt = frame.indexOf(0xf0) + 2;
  sendBytes(frame.slice(0, splitAt));
  sendBytes(frame.slice(splitAt));
}

function waitUntil(predicate: () => boolean): Promise<void> {
  return new Promise<void>((resolve) => {
    const poll = () => {
      if (predicate()) {
        resolve();
        return;
      }
      setTimeout(poll, 2);
    };
    poll();
  });
}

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
  const finishTurn = (status = "completed") =>
    latest().send({
      method: "turn/completed",
      params: { threadId: "thread-1", turn: { id: "turn-1", status } },
    });
  const emitTextAndFinish = (text: string) => {
    latest().send({
      method: "item/agentMessage/delta",
      params: { delta: text, itemId: "msg-1", threadId: "thread-1" },
    });
    finishTurn();
  };
  return {
    driver,
    emitLatePartAfterFinish: (text) => {
      latest().send({
        method: "item/agentMessage/delta",
        params: { delta: text, itemId: "msg-late", threadId: "thread-1" },
      });
    },
    emitSplitUtf8AndFinish: (text) => {
      sendSplitUtf8Frame((bytes) => latest().sendBytes(bytes), {
        method: "item/agentMessage/delta",
        params: { delta: text, itemId: "msg-1", threadId: "thread-1" },
      });
      finishTurn();
    },
    emitStderr: (text) => {
      latest().emitStderr(text);
    },
    emitTextAndFinish,
    emitTextFinishAndExit: (text) => {
      emitTextAndFinish(text);
      latest().emitExit(0, null);
      latest().closeStdout();
    },
    failProcess: () => {
      latest().emitExit(1);
      latest().closeStdout();
    },
    finishDeferredTurn: () => finishTurn("interrupted"),
    invokeHostTool: async ({ input, toolCallId, toolName }) => {
      latest().send({
        id: toolCallId,
        method: "item/tool/call",
        params: { arguments: input, callId: toolCallId, tool: toolName },
      });
      await waitUntil(() =>
        latest().messages.some(
          (entry) => entry.id === toolCallId && !("method" in entry)
        )
      );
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
  const finishTurn = () => {
    latest().send({
      message: { role: "assistant", stopReason: "stop" },
      type: "message_end",
    });
    latest().send({ type: "agent_settled" });
  };
  const emitTextAndFinish = (text: string) => {
    latest().send({
      assistantMessageEvent: {
        contentIndex: 0,
        delta: text,
        type: "text_delta",
      },
      type: "message_update",
    });
    finishTurn();
  };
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
    emitSplitUtf8AndFinish: (text) => {
      sendSplitUtf8Frame((bytes) => latest().sendBytes(bytes), {
        assistantMessageEvent: {
          contentIndex: 0,
          delta: text,
          type: "text_delta",
        },
        type: "message_update",
      });
      finishTurn();
    },
    emitStderr: (text) => {
      latest().emitStderr(text);
    },
    emitTextAndFinish,
    emitTextFinishAndExit: (text) => {
      emitTextAndFinish(text);
      latest().emitExit(0, null);
      latest().closeStdout();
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
      await waitUntil(() =>
        latest().messages.some(
          (entry) =>
            entry.id === toolCallId && entry.type === "extension_ui_response"
        )
      );
    },
    isChildKilled: () => children.length > 0 && latest().killed,
    profile: PROFILE,
  };
});

describeTurnDriverContract("Claude Code", () => {
  let fakeQuery: FakeClaudeQuery | undefined;
  let currentSettings: Options | undefined;
  let currentClient: Client | undefined;
  let clientReady: Promise<void> = Promise.resolve();
  let killed = false;

  const driver = createClaudeCodeDriver({
    agentId: "agent-contract",
    createQuery: ({ options }) => {
      currentSettings = options;
      killed = false;
      const fake = createFakeClaudeQuery({
        onClose: () => {
          killed = true;
        },
      });
      fakeQuery = fake;
      fake.push({
        session_id: "claude-native-1",
        subtype: "init",
        type: "system",
      } as never);
      const sdkServer = options?.mcpServers?.foundry as
        | { instance?: Server }
        | undefined;
      if (sdkServer?.instance) {
        const [clientTransport, serverTransport] =
          InMemoryTransport.createLinkedPair();
        const server = sdkServer.instance;
        clientReady = (async () => {
          await server.connect(serverTransport);
          currentClient = new Client({
            name: "contract-test",
            version: "1.0.0",
          });
          await currentClient.connect(clientTransport);
        })();
      } else {
        currentClient = undefined;
        clientReady = Promise.resolve();
      }
      options?.abortController?.signal.addEventListener(
        "abort",
        () => {
          killed = true;
          fake.close();
        },
        { once: true }
      );
      return fake.query;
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
      fakeQuery?.push({
        event: {
          delta: { text, type: "text_delta" },
          index: 0,
          type: "content_block_delta",
        },
        parent_tool_use_id: null,
        type: "stream_event",
      } as never);
    },
    emitStderr: () => undefined,
    emitTextAndFinish: (text) => {
      fakeQuery?.push({
        event: {
          delta: { text, type: "text_delta" },
          index: 0,
          type: "content_block_delta",
        },
        parent_tool_use_id: null,
        type: "stream_event",
      } as never);
      fakeQuery?.close();
    },
    failProcess: () => {
      fakeQuery?.fail(
        new Error("Authorization: Bearer synthetic-review-secret")
      );
    },
    finishDeferredTurn: () => {
      fakeQuery?.close();
    },
    invokeHostTool: async ({ input, toolCallId, toolName }) => {
      await clientReady;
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
