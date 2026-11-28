import type { HarnessTurnDriver } from "@foundry/core/agents";
import { tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createMemoryAuthorization } from "../../authorization/authorization";
import { createDriverSession } from "../../harness/driver-session";
import { SessionHarness } from "../../harness/session-harness";
import type { TurnLease } from "../../harness/turn-gate";
import { compact } from "../../session/compactor";
import { Sessions } from "../../session/sessions";
import type { SessionStore } from "../../store";
import { validateExpectedRevision } from "../../store/expected-revision";
import { MemorySessionStore } from "../../store/memory";
import { createPermissiveAuthorization } from "../helpers/authorizer";
import {
  createScriptedMockModel,
  textStreamResult,
  toolCallStreamResult,
} from "../helpers/mock-language-model";
import { textDelta } from "../helpers/stream-parts";

describe("C5 adversarial regression guards", () => {
  it("holds TurnLease until blocked startup user-message persistence finishes on cancel", async () => {
    const inner = new MemorySessionStore();
    const sessions = new Sessions({ store: inner });
    const session = await sessions.createSession({ title: "cancel-startup" });

    const commitEntered = Promise.withResolvers<void>();
    const releaseCommit = Promise.withResolvers<void>();
    let userCommitFinished = false;
    let leaseHeld = false;
    let leaseReleasedBeforeUserCommit = false;

    const gatedStore: SessionStore = {
      commit: async (write) => {
        const isUserAppend = write.putMessages?.some(
          (message) => message.role === "user"
        );
        if (isUserAppend) {
          commitEntered.resolve();
          await releaseCommit.promise;
          await inner.commit(write);
          userCommitFinished = true;
          return;
        }
        await inner.commit(write);
      },
      getMessage: (id) => inner.getMessage(id),
      getMessages: (ids) => inner.getMessages(ids),
      getSession: (id) => inner.getSession(id),
      listActiveMessages: (id) => inner.listActiveMessages(id),
      listMessages: (id) => inner.listMessages(id),
      listMessagesPage: (id, query) => inner.listMessagesPage(id, query),
    };

    const turnLease: TurnLease = {
      acquire() {
        leaseHeld = true;
        return Promise.resolve({
          release() {
            if (!userCommitFinished) {
              leaseReleasedBeforeUserCommit = true;
            }
            leaseHeld = false;
            return Promise.resolve();
          },
        });
      },
    };

    const model = createScriptedMockModel({
      stream: [textStreamResult("should-not-run")],
    });
    const doStreamSpy = vi.spyOn(model, "doStream");

    const harness = new SessionHarness({
      model,
      sessionId: session.id,
      store: gatedStore,
      turnLease,
    });

    const stream = harness.stream("hello");
    await commitEntered.promise;
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.return?.();

    const settledMessage = stream.message;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(leaseHeld).toBe(true);
    expect(leaseReleasedBeforeUserCommit).toBe(false);

    releaseCommit.resolve();
    await settledMessage;
    expect(leaseHeld).toBe(false);
    expect(leaseReleasedBeforeUserCommit).toBe(false);
    expect(doStreamSpy).not.toHaveBeenCalled();
  });

  it("emits null without leaking raw output when redactToolPart replaces tool_result output with null", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    const session = await sessions.createSession({ title: "null-redact" });
    const model = createScriptedMockModel({
      stream: [
        toolCallStreamResult("tc-null", "secretTool", {}),
        textStreamResult("done"),
      ],
    });

    const harness = new SessionHarness({
      authorization: await createPermissiveAuthorization(),
      model,
      redactToolPart: (part) =>
        part.type === "tool_result" ? { ...part, output: null } : part,
      sessionId: session.id,
      store,
      tools: {
        secretTool: tool({
          execute: () => Promise.resolve("TOP_SECRET_VALUE"),
          inputSchema: z.object({}),
        }),
      },
    });

    const stream = harness.stream("run");
    const toolResults: unknown[] = [];
    for await (const event of stream) {
      if (event.type === "tool-result") {
        toolResults.push(event.output);
      }
    }
    const message = await stream.message;
    expect(toolResults).toEqual([null]);
    expect(JSON.stringify(message.parts)).not.toContain("TOP_SECRET_VALUE");
  });

  it("preserves harness_session nativeSessionId across compaction", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    const session = await sessions.createSession({ title: "compact-native" });
    const seenNativeIds: (string | undefined)[] = [];

    const driver: HarnessTurnDriver = {
      capabilities: {
        detach: true,
        interruption: true,
        steering: false,
      },
      id: "compact-driver",
      async run(options) {
        seenNativeIds.push(options.nativeSessionId);
        await options.onSessionId(options.nativeSessionId ?? "native-42");
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta("reply-1");
          },
        };
      },
    };

    const driverSettings = {
      agentId: "coder",
      authorization: createMemoryAuthorization(),
      model: { harness: "compact-driver", id: "model" },
      profile: {
        allowedTools: [],
        disallowedTools: [],
        maxSteps: 10,
        mode: "scheduled" as const,
        unresolved: "deny" as const,
      },
      sessionId: session.id,
      store,
    };

    const driverSession = createDriverSession(driverSettings, driver);
    await driverSession.generate("turn-1");

    const marker = await sessions.appendMessage({
      parts: [{ text: "marker", type: "text" }],
      role: "user",
      sessionId: session.id,
    });
    const compacted = await compact(
      store,
      { summarize: () => Promise.resolve("summary") },
      session.id,
      marker.id
    );
    expect(compacted).not.toBeNull();

    const resumed = createDriverSession(driverSettings, driver);
    await resumed.generate("turn-2");
    expect(seenNativeIds).toEqual([undefined, "native-42"]);
  });

  it("preserves __proto__ keys in validateExpectedRevision and rejects stale writes", async () => {
    const validated = validateExpectedRevision({ ["__proto__"]: 0 });
    expect(Object.entries(validated)).toEqual([["__proto__", 0]]);

    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "__proto__", title: "v0" });
    await sessions.updateSession("__proto__", { title: "v1" });

    await expect(
      store.commit({
        expectedRevision: { ["__proto__"]: 0 },
        putSessions: [
          {
            createdAt: 0,
            id: "__proto__",
            parentMessageId: null,
            parentSessionId: null,
            revision: 1,
            status: "active",
            title: "stale-overwrite",
            updatedAt: 1,
          },
        ],
      })
    ).rejects.toThrow();
  });

  it("does not persist rejected oversized raw text when externalizePart fails validation", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    const session = await sessions.createSession({ title: "oversize-reject" });
    const huge = "x".repeat(1000);
    const model = createScriptedMockModel({
      stream: [textStreamResult(huge)],
    });

    const harness = new SessionHarness({
      externalizePart: ({ part }) => Promise.resolve(part),
      maxPartBytes: 64,
      model,
      sessionId: session.id,
      store,
    });

    const reply = await harness.generate("produce huge");
    expect(reply.status).toBe("error");
    expect(
      reply.parts.some(
        (part) => part.type === "error" && part.message.includes("maxPartBytes")
      )
    ).toBe(true);
    const messages = await store.listMessages(session.id);
    expect(JSON.stringify(messages)).not.toContain(huge);
  });
});
