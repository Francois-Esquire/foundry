import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeMessageMetadata, Sessions } from "@foundry/agents/session";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { expect, it } from "vitest";
import { assertGuestSessionState } from "~/lib/sandbox/session-state";
import { durableSessions } from "../helpers/durable-sessions";

it("adopts a fresh session and preserves same-instance native resume", async () => {
  const store = new MemorySessionStore();
  const sessions = new Sessions({ store });
  await assertGuestSessionState(store, "conversation", "codex", "guest-1");
  await sessions.appendMessage({
    parts: [
      {
        harness: "codex",
        nativeSessionId: "native-thread",
        type: "harness_session",
      },
    ],
    role: "system",
    sessionId: "conversation",
  });
  await assertGuestSessionState(store, "conversation", "codex", "guest-1");
  const messages = await store.listMessages("conversation");
  expect(messages).toHaveLength(2);
  expect(messages[0]?.metadata?.harnessEnvironment).toEqual({
    harness: "codex",
    id: "guest-1",
  });
});

it("transitions seamlessly to a replacement guest and attributes legacy unscoped native history to the previous container", async () => {
  const store = new MemorySessionStore();
  const sessions = new Sessions({ store });
  await assertGuestSessionState(
    store,
    "conversation",
    "claude-code",
    "guest-1"
  );
  await sessions.appendMessage({
    parts: [
      {
        harness: "claude-code",
        nativeSessionId: "native-thread",
        type: "harness_session",
      },
    ],
    role: "system",
    sessionId: "conversation",
  });
  await assertGuestSessionState(
    store,
    "conversation",
    "claude-code",
    "guest-2"
  );
  const messages = await store.listMessages("conversation");
  expect(messages.at(-1)?.metadata?.harnessEnvironment).toEqual({
    harness: "claude-code",
    id: "guest-2",
  });
  expect(messages.at(-1)?.parts).toEqual([
    {
      harness: "claude-code",
      nativeSessionId: "native-thread",
      providerInstanceId: "sandbox:guest-1:legacy",
      type: "harness_session",
    },
  ]);
});

it("refuses native mappings without an environment marker and rejects blank identifiers", async () => {
  const store = new MemorySessionStore();
  const sessions = new Sessions({ store });
  await sessions.createSession({ id: "conversation" });
  await sessions.appendMessage({
    parts: [
      {
        harness: "codex",
        nativeSessionId: "native-thread",
        type: "harness_session",
      },
    ],
    role: "system",
    sessionId: "conversation",
  });
  await expect(
    assertGuestSessionState(store, "conversation", "codex", "guest-1")
  ).rejects.toThrow("start a new session");
  expect(await store.listMessages("conversation")).toHaveLength(1);

  await expect(
    assertGuestSessionState(store, "conversation", "codex", "  ")
  ).rejects.toThrow("non-empty");
});

it("permits container replacement with scoped or unscoped history and keeps harness markers separate", async () => {
  const store = new MemorySessionStore();
  const sessions = new Sessions({ store });
  await assertGuestSessionState(store, "conversation", "codex", "guest-1");
  await assertGuestSessionState(store, "conversation", "codex", "guest-2");
  await sessions.appendMessage({
    parts: [
      {
        harness: "codex",
        nativeSessionId: "native-thread",
        providerInstanceId: "sandbox:guest-2:codex",
        type: "harness_session",
      },
    ],
    role: "system",
    sessionId: "conversation",
  });
  await assertGuestSessionState(
    store,
    "conversation",
    "claude-code",
    "guest-3"
  );
  await assertGuestSessionState(store, "conversation", "codex", "guest-3");
  const messages = await store.listMessages("conversation");
  expect(messages.at(-1)?.metadata?.harnessEnvironment).toEqual({
    harness: "codex",
    id: "guest-3",
  });
  expect(messages.at(-1)?.parts).toEqual([]);
  await assertGuestSessionState(store, "conversation", "codex", "guest-2");
});

it("preserves environment identity through canonical metadata normalization", () => {
  expect(
    normalizeMessageMetadata({
      harnessEnvironment: { harness: "codex", id: "guest-1" },
    })
  ).toEqual({ harnessEnvironment: { harness: "codex", id: "guest-1" } });
});

it("transitions cleanly to a replacement guest across a durable store reopen", async () => {
  const directory = await mkdtemp(join(tmpdir(), "guest-session-state-"));
  try {
    const store = durableSessions(directory);
    const sessions = new Sessions({ store });
    await assertGuestSessionState(store, "conversation", "codex", "guest-1");
    await sessions.appendMessage({
      parts: [
        {
          harness: "codex",
          nativeSessionId: "native-thread",
          providerInstanceId: "sandbox:guest-1:codex",
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "conversation",
    });
    const reopened = durableSessions(directory);
    await assertGuestSessionState(reopened, "conversation", "codex", "guest-1");
    expect(await reopened.listMessages("conversation")).toHaveLength(2);
    await assertGuestSessionState(reopened, "conversation", "codex", "guest-2");
    const messages = await reopened.listMessages("conversation");
    expect(messages).toHaveLength(3);
    expect(messages.at(-1)?.metadata?.harnessEnvironment).toEqual({
      harness: "codex",
      id: "guest-2",
    });
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});
