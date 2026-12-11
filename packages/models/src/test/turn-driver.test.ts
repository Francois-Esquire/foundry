import type {
  HarnessPermissionProfile,
  StreamPart,
} from "@foundry/core/agents";
import { createCodexDriver } from "@foundry/models/drivers/codex";
import { createPiDriver } from "@foundry/models/drivers/pi";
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
    isChildKilled: () => children.length > 0 && latest().killed,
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
