import { describe, expect, it } from "vitest";
import { createMemoryAuthorization } from "../../authorization/authorization";
import { createHarnessActivityRecorder } from "../../harness/activity";
import { createDriverSession } from "../../harness/driver-session";
import {
  createHarnessPermission,
  resolveHarnessApproval,
} from "../../harness/permission";
import { compact } from "../../session/compactor";
import { Sessions } from "../../session/sessions";
import type { SessionStore } from "../../store";
import { MemorySessionStore } from "../../store/memory";
import { spyStore } from "../helpers/cloud-readiness";
import { textDelta } from "../helpers/stream-parts";

describe("Deliverable 1: Hot-path query pushdown", () => {
  it("avoids full-history listMessages on activeMessages, compact, activity, driver-session, and resolveHarnessApproval", async () => {
    const inner = new MemorySessionStore();
    const { calls, store } = spyStore(inner);
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "s1" });
    const m1 = await sessions.appendMessage({
      parts: [{ text: "one", type: "text" }],
      role: "user",
      sessionId: "s1",
    });
    const m2 = await sessions.appendMessage({
      parts: [{ text: "two", type: "text" }],
      role: "assistant",
      sessionId: "s1",
    });
    const m3 = await sessions.appendMessage({
      parts: [{ text: "three", type: "text" }],
      role: "user",
      sessionId: "s1",
    });
    expect(m1.id).toBeTruthy();
    expect(m2.id).toBeTruthy();

    await compact(store, { summarize: async () => "summary" }, "s1", m3.id);
    const active = await sessions.activeMessages("s1");
    expect(active.map((m) => m.role)).toEqual(["summary", "user"]);
    expect(calls.listMessages).toBe(0);
    expect(calls.listActiveMessages).toBeGreaterThan(0);

    const recordActivity = createHarnessActivityRecorder({
      agentId: "coder",
      harness: "native",
      sessionId: "s1",
      store,
    });
    await recordActivity({
      id: "act-1",
      kind: "task",
      lifetime: "sandbox",
      status: "running",
      title: "Build",
    });
    expect(calls.listMessages).toBe(0);
    expect(calls.listMessagesPage).toBeGreaterThan(0);

    const authorization = createMemoryAuthorization();
    const permission = createHarnessPermission({
      agentId: "coder",
      authorization,
      profile: {
        allowedTools: [],
        disallowedTools: [],
        maxSteps: 10,
        mode: "scheduled",
        unresolved: "ask",
      },
      store,
    });
    await permission({
      input: {},
      sessionId: "s1",
      signal: new AbortController().signal,
      toolCallId: "tc-1",
      toolName: "Bash",
    });
    const [grant] = await authorization.listGrants({ state: "pending" });
    if (!grant) {
      throw new Error("Expected pending grant");
    }
    await resolveHarnessApproval(
      { agentId: "coder", authorization, store },
      "s1",
      grant.id,
      { approved: true, lifetime: "session" }
    );
    expect(calls.listMessages).toBe(0);
  });

  it("falls back cleanly when a custom store omits optional query methods", async () => {
    const inner = new MemorySessionStore();
    const minimal: SessionStore = {
      commit: (write) => inner.commit(write),
      getMessage: (id) => inner.getMessage(id),
      getSession: (id) => inner.getSession(id),
      listMessages: (sessionId) => inner.listMessages(sessionId),
    };
    const sessions = new Sessions({ store: minimal });
    await sessions.createSession({ id: "min" });
    await sessions.appendMessage({
      parts: [{ text: "first", type: "text" }],
      role: "user",
      sessionId: "min",
    });
    const m2 = await sessions.appendMessage({
      parts: [{ text: "second", type: "text" }],
      role: "user",
      sessionId: "min",
    });
    await compact(minimal, { summarize: async () => "sum" }, "min", m2.id);
    const active = await sessions.activeMessages("min");
    expect(active.map((m) => m.role)).toEqual(["summary", "user"]);
  });

  it("scans zero summarized messages across 500 summarized system messages on activity, permission, and driver-session hot paths", async () => {
    const inner = new MemorySessionStore();
    const sessions = new Sessions({ store: inner });
    await sessions.createSession({ id: "s-500" });
    for (let i = 0; i < 500; i += 1) {
      await sessions.appendMessage({
        parts: [
          {
            event: {
              agentId: "coder",
              harness: "native",
              id: `old-act-${i}`,
              kind: "task",
              lifetime: "session",
              revision: 1,
              sessionId: "s-500",
              status: "complete",
              title: `Old ${i}`,
            },
            type: "harness_activity",
          },
        ],
        role: "system",
        sessionId: "s-500",
        summarized: true,
      });
    }
    await sessions.appendMessage({
      parts: [
        {
          harness: "native",
          nativeSessionId: "active-native-1",
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "s-500",
    });

    let summarizedScanned = 0;
    let fullListCalls = 0;
    const auditedStore: SessionStore = {
      commit: (write) => inner.commit(write),
      getMessage: (id) => inner.getMessage(id),
      getMessages: (ids) => inner.getMessages(ids),
      getSession: (id) => inner.getSession(id),
      listActiveMessages: async (sessionId) => {
        const rows = await inner.listActiveMessages(sessionId);
        summarizedScanned += rows.filter((m) => m.summarized === true).length;
        return rows;
      },
      listMessages: async (sessionId) => {
        fullListCalls += 1;
        const rows = await inner.listMessages(sessionId);
        summarizedScanned += rows.filter((m) => m.summarized === true).length;
        return rows;
      },
      listMessagesPage: async (sessionId, query) => {
        const page = await inner.listMessagesPage(sessionId, query);
        summarizedScanned += page.items.filter(
          (m) => m.summarized === true
        ).length;
        return page;
      },
      transaction: (work) => inner.transaction(work),
    };

    const recordActivity = createHarnessActivityRecorder({
      agentId: "coder",
      harness: "native",
      sessionId: "s-500",
      store: auditedStore,
    });
    await recordActivity({
      id: "live-act",
      kind: "task",
      lifetime: "session",
      status: "running",
      title: "Live",
    });

    const authorization = createMemoryAuthorization();
    const permission = createHarnessPermission({
      agentId: "coder",
      authorization,
      profile: {
        allowedTools: [],
        disallowedTools: [],
        maxSteps: 10,
        mode: "scheduled",
        unresolved: "ask",
      },
      store: auditedStore,
    });
    await permission({
      input: {},
      sessionId: "s-500",
      signal: new AbortController().signal,
      toolCallId: "tc-500",
      toolName: "Bash",
    });
    const [grant] = await authorization.listGrants({ state: "pending" });
    if (!grant) {
      throw new Error("Expected pending grant");
    }
    await resolveHarnessApproval(
      { agentId: "coder", authorization, store: auditedStore },
      "s-500",
      grant.id,
      { approved: true, lifetime: "session" }
    );

    const seenNativeIds: (string | undefined)[] = [];
    const driverSession = createDriverSession(
      {
        agentId: "coder",
        authorization,
        model: { harness: "native", id: "model" },
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "scheduled",
          unresolved: "deny",
        },
        sessionId: "s-500",
        store: auditedStore,
      },
      {
        capabilities: { detach: true, interruption: true, steering: false },
        id: "native",
        async run(options) {
          seenNativeIds.push(options.nativeSessionId);
          return {
            async *[Symbol.asyncIterator]() {
              yield textDelta("ok");
            },
          };
        },
      }
    );
    await driverSession.generate("ping");
    await driverSession.detach?.();

    expect(seenNativeIds).toEqual(["active-native-1"]);
    expect(fullListCalls).toBe(0);
    expect(summarizedScanned).toBe(0);
  });
});
