import type { HarnessPermissionProfile } from "@foundry/core/agents";
import { createCodexDriver } from "@foundry/models/drivers/codex";
import { createPiDriver } from "@foundry/models/drivers/pi";
import { FakeAppServer } from "./helpers/fake-app-server";
import { FakePi } from "./helpers/fake-pi";
import { describeTurnDriverContract } from "./helpers/turn-driver-contract";

const ignoreClosed = (): void => undefined;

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
    emitLatePartAfterFinish: () => {
      latest().send({
        method: "item/agentMessage/delta",
        params: { delta: "late", itemId: "msg-late", threadId: "thread-1" },
      });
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
    emitLatePartAfterFinish: () => {
      try {
        latest().send({
          assistantMessageEvent: {
            contentIndex: 0,
            delta: "late",
            type: "text_delta",
          },
          type: "message_update",
        });
      } catch {
        ignoreClosed();
      }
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
      latest().send({
        assistantMessageEvent: {
          contentIndex: 0,
          delta: "trailing-after-settled",
          type: "text_delta",
        },
        type: "message_update",
      });
    },
    isChildKilled: () => children.length > 0 && latest().killed,
    profile: PROFILE,
  };
});
