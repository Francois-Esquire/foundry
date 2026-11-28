import type { HarnessActivity, HarnessTurnDriver } from "@foundry/core/agents";
import { describe, expect, it, vi } from "vitest";
import { createMemoryAuthorization } from "../../authorization/authorization";
import { SessionRevisionError } from "../../errors";
import { reduceHarnessActivities } from "../../harness/activity";
import { createDriverSession } from "../../harness/driver-session";
import { SessionHarness } from "../../harness/session-harness";
import type { TurnLease } from "../../harness/turn-gate";
import { Sessions } from "../../session/sessions";
import type { SessionStore } from "../../store";
import { MemorySessionStore } from "../../store/memory";
import {
  createMemoryTurnLease,
  nonTransactionalStore,
} from "../helpers/cloud-readiness";
import {
  createScriptedMockModel,
  textStreamResult,
} from "../helpers/mock-language-model";
import { textDelta } from "../helpers/stream-parts";

describe("Deliverable 2: Cross-isolate CAS fencing, TurnLease, and detach()", () => {
  it("prevents silent clobber across isolates without store.transaction via expectedRevision CAS", async () => {
    const inner = new MemorySessionStore();
    let releaseRead!: () => void;
    const readBarrier = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let reads = 0;
    const base = nonTransactionalStore(inner);
    const racedStore: SessionStore = {
      ...base,
      getSession: async (id) => {
        const result = await base.getSession(id);
        if (result !== null) {
          reads += 1;
          if (reads === 2) {
            releaseRead();
          }
          await readBarrier;
        }
        return result;
      },
    };
    await new Sessions({ store: base }).createSession({
      id: "s-cas",
      title: "initial",
    });

    const isolateA = new Sessions({ store: racedStore });
    const isolateB = new Sessions({ store: racedStore });
    const results = await Promise.allSettled([
      isolateA.updateSession("s-cas", { title: "from-A" }),
      isolateB.updateSession("s-cas", { status: "archived" }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(SessionRevisionError);
  });

  it("allows concurrent commutative appendMessage calls across separate Sessions instances on a transactionless store", async () => {
    const inner = new MemorySessionStore();
    let releaseRead!: () => void;
    const readBarrier = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let initialReads = 0;
    const base = nonTransactionalStore(inner);
    const racedStore: SessionStore = {
      ...base,
      getSession: async (id) => {
        const result = await base.getSession(id);
        if (result !== null && (result.revision ?? 0) === 0) {
          initialReads += 1;
          if (initialReads === 2) {
            releaseRead();
          }
          await readBarrier;
        }
        return result;
      },
    };
    await new Sessions({ store: base }).createSession({ id: "s-append-race" });

    const isolateA = new Sessions({ store: racedStore });
    const isolateB = new Sessions({ store: racedStore });
    const [msgA, msgB] = await Promise.all([
      isolateA.appendMessage({
        parts: [{ text: "from-A", type: "text" }],
        role: "user",
        sessionId: "s-append-race",
      }),
      isolateB.appendMessage({
        parts: [{ text: "from-B", type: "text" }],
        role: "user",
        sessionId: "s-append-race",
      }),
    ]);

    expect(msgA.id).toBeTruthy();
    expect(msgB.id).toBeTruthy();
    const messages = await inner.listMessages("s-append-race");
    expect(messages).toHaveLength(2);
    const session = await inner.getSession("s-append-race");
    expect(session?.revision).toBe(2);
  });

  it("enforces TurnLease across two SessionHarness isolates sharing a store", async () => {
    const store = new MemorySessionStore();
    const lease = createMemoryTurnLease();
    let finishFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const slowModel = createScriptedMockModel({
      stream: [
        {
          stream: new ReadableStream({
            async start(controller) {
              controller.enqueue({ id: "t1", type: "text-start" });
              controller.enqueue({
                delta: "working",
                id: "t1",
                type: "text-delta",
              });
              await gate;
              controller.enqueue({ id: "t1", type: "text-end" });
              controller.enqueue({
                finishReason: { raw: "stop", unified: "stop" },
                type: "finish",
                usage: {
                  inputTokens: {
                    cacheRead: undefined,
                    cacheWrite: undefined,
                    noCache: 1,
                    total: 1,
                  },
                  outputTokens: { reasoning: undefined, text: 1, total: 1 },
                },
              });
              controller.close();
            },
          }),
        },
      ],
    });
    const isolateA = new SessionHarness({
      model: slowModel,
      sessionId: "leased",
      store,
      turnLease: lease,
    });
    const isolateB = new SessionHarness({
      model: createScriptedMockModel({ stream: [textStreamResult("second")] }),
      sessionId: "leased",
      store,
      turnLease: lease,
    });

    const firstTurn = isolateA.generate("one");
    await vi.waitFor(() =>
      expect(lease.activeSessions.has("leased")).toBe(true)
    );

    const conflict = await isolateB.generate("two");
    expect(conflict.status).toBe("error");
    expect(conflict.parts).toContainEqual(
      expect.objectContaining({
        message: expect.stringContaining("Turn lease already held"),
        type: "error",
      })
    );

    finishFirst();
    const completed = await firstTurn;
    expect(completed.status).toBe("complete");
    expect(lease.activeSessions.size).toBe(0);
    expect(lease.releases).toEqual(["leased"]);

    const resumed = await isolateB.generate("two-retry");
    expect(resumed.status).toBe("complete");
    await isolateA.detach();
    await isolateB.detach();
  });

  it("detach() preserves live sandbox activities and calls driver.detach instead of driver.close", async () => {
    const store = new MemorySessionStore();
    const closeSpy = vi.fn(async () => undefined);
    const detachSpy = vi.fn(async () => undefined);
    const sandboxActivity: HarnessActivity = {
      id: "sb-1",
      kind: "watch",
      lifetime: "sandbox",
      status: "running",
      title: "Dev server",
    };
    const sessionActivity: HarnessActivity = {
      id: "sess-1",
      kind: "task",
      lifetime: "session",
      status: "running",
      title: "One-shot lint",
    };
    const driver: HarnessTurnDriver = {
      capabilities: { detach: true, interruption: true, steering: false },
      close: closeSpy,
      detach: detachSpy,
      id: "cloud",
      async run(options) {
        await options.onSessionId("native-1");
        await options.onActivity(sandboxActivity);
        await options.onActivity(sessionActivity);
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta("ok");
          },
        };
      },
    };
    const session = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "cloud", id: "model" },
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "scheduled",
          unresolved: "deny",
        },
        sessionId: "s-detach",
        store,
      },
      driver
    );

    await session.generate("turn 1");
    await session.detach?.();

    expect(detachSpy).toHaveBeenCalledOnce();
    expect(closeSpy).not.toHaveBeenCalled();

    const activities = reduceHarnessActivities(
      await store.listMessages("s-detach")
    );
    expect(activities.find((a) => a.id === "sb-1")?.status).toBe("running");
    expect(activities.find((a) => a.id === "sess-1")?.status).toBe("unknown");
    expect(() => session.stream("after detach")).toThrow("closed");
  });

  it("keeps TurnLease held in createDriverSession until assistant message commit settles and renews while active", async () => {
    const inner = new MemorySessionStore();
    const lease = createMemoryTurnLease();
    let renewals = 0;
    const renewingLease: TurnLease = {
      async acquire(options) {
        const handle = await lease.acquire(options);
        return {
          expiresAt: Date.now() + 120,
          release: () => handle.release(),
          renew: async () => {
            renewals += 1;
          },
        };
      },
    };

    let releaseAssistantCommit!: () => void;
    let commitStarted!: () => void;
    const assistantCommitGate = new Promise<void>((resolve) => {
      releaseAssistantCommit = resolve;
    });
    const assistantCommitStarted = new Promise<void>((resolve) => {
      commitStarted = resolve;
    });

    const blockingStore: SessionStore = {
      commit: async (write) => {
        const isAssistant = write.putMessages?.some(
          (m) => m.role === "assistant"
        );
        if (isAssistant) {
          commitStarted();
          await assistantCommitGate;
        }
        return inner.commit(write);
      },
      getMessage: (id) => inner.getMessage(id),
      getMessages: (ids) => inner.getMessages(ids),
      getSession: (id) => inner.getSession(id),
      listActiveMessages: (sessionId) => inner.listActiveMessages(sessionId),
      listMessages: (sessionId) => inner.listMessages(sessionId),
      listMessagesPage: (sessionId, query) =>
        inner.listMessagesPage(sessionId, query),
    };

    const driver: HarnessTurnDriver = {
      capabilities: { detach: true, interruption: true, steering: false },
      id: "leased-driver",
      async run() {
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta("hello");
          },
        };
      },
    };

    const session = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "leased-driver", id: "model" },
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "scheduled",
          unresolved: "deny",
        },
        sessionId: "s-driver-lease",
        store: blockingStore,
        turnLease: renewingLease,
      },
      driver
    );

    const turnPromise = session.generate("go");
    await assistantCommitStarted;
    await new Promise((resolve) => setTimeout(resolve, 130));
    expect(lease.activeSessions.has("s-driver-lease")).toBe(true);
    expect(renewals).toBeGreaterThan(0);

    releaseAssistantCommit();
    const reply = await turnPromise;
    expect(reply.status).toBe("complete");
    expect(lease.activeSessions.size).toBe(0);
    expect(lease.releases).toEqual(["s-driver-lease"]);
  });
});
