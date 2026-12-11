import { Sessions } from "@foundry/agents/session";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { describe, expect, it } from "vitest";

describe("harness_session binding contract", () => {
  it("preserves legacy harness_session parts and persists optional providerInstanceId and throughMessageId", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "s-binding" });

    const legacy = await sessions.appendMessage({
      parts: [
        {
          harness: "codex",
          nativeSessionId: "thread-legacy",
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "s-binding",
    });
    const bound = await sessions.appendMessage({
      parts: [
        {
          harness: "codex",
          nativeSessionId: "thread-bound",
          providerInstanceId: "work-codex",
          throughMessageId: legacy.id,
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "s-binding",
    });

    const stored = await sessions.listMessages("s-binding");
    expect(stored[0]?.parts, "legacy part preserved").toEqual([
      {
        harness: "codex",
        nativeSessionId: "thread-legacy",
        type: "harness_session",
      },
    ]);
    expect(stored[1]?.parts, "extended binding fields preserved").toEqual([
      {
        harness: "codex",
        nativeSessionId: "thread-bound",
        providerInstanceId: "work-codex",
        throughMessageId: legacy.id,
        type: "harness_session",
      },
    ]);
    expect(bound.id, "message persisted").toBeTruthy();

    await expect(
      sessions.appendMessage({
        parts: [
          {
            harness: "codex",
            nativeSessionId: "thread-bad",
            providerInstanceId: 123 as unknown as string,
            type: "harness_session",
          },
        ],
        role: "system",
        sessionId: "s-binding",
      }),
      "rejects non-string providerInstanceId"
    ).rejects.toThrow("parts[0].providerInstanceId");
  });
});
