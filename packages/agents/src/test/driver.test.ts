import { createMemoryAuthorization } from "@foundry/agents/authorization";
import {
  assertDriverEnforceable,
  createBuiltinCodingHarness,
  createDriverSession,
  type HarnessActivity,
  type HarnessActivityEvent,
  type HarnessPermissionProfile,
  type HarnessPermissionResult,
  type HarnessQuestion,
  type HarnessQuestionResult,
  type HarnessToolEvent,
  type HarnessTurnDriver,
  resolveHarnessApproval,
  SessionExpiredError,
  type TurnLease,
} from "@foundry/agents/harness";
import {
  compact,
  NativeSessionBindings,
  type SessionMessage,
  Sessions,
  toModelMessages,
} from "@foundry/agents/session";
import type { SessionStore } from "@foundry/agents/store";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { SqliteSessionStore } from "@foundry/agents/store/sqlite";
import { Output } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  activitiesOf,
  bash,
  driverSettings,
  forever,
  nativeDriver,
  partsOf,
  profile,
  type RunOptions,
  releasePermit,
  type Script,
  withStoreFaults,
} from "./fixtures/harness";
import {
  createScriptedMockModel,
  textStreamResult,
} from "./helpers/mock-language-model";
import { recordingStore } from "./helpers/recording-store";
import { libsqlDatabases } from "./helpers/sqlite";
import { textDelta } from "./helpers/stream-parts";

const sqlite = libsqlDatabases("memory");

const stores: readonly (readonly [string, () => Promise<SessionStore>])[] = [
  ["memory", () => Promise.resolve(new MemorySessionStore())],
  [
    "sqlite",
    async () =>
      new SqliteSessionStore({ database: await sqlite.open(), scope: "s" }),
  ],
];

const RESUME_CAPS = {
  detach: true,
  interruption: true,
  resume: true,
  steering: false,
} as const;

const questions: [HarnessQuestion] = [
  {
    id: "target",
    options: [{ label: "private-option" }],
    question: "Which token should I use?",
  },
];

const person = Output.object({
  schema: z.object({ age: z.number(), name: z.string() }),
});

async function seedSession(
  store: SessionStore,
  sessionId: string,
  entries: readonly {
    readonly parts: SessionMessage["parts"];
    readonly role: SessionMessage["role"];
  }[]
) {
  const sessions = new Sessions({ store });
  await sessions.createSession({ id: sessionId });
  const written: SessionMessage[] = [];
  for (const entry of entries) {
    written.push(await sessions.appendMessage({ ...entry, sessionId }));
  }
  return { sessions, written };
}

describe.each(stores)("a native driver session on the %s store", (_, open) => {
  it("records, reopens, answers, stops, and closes native work", async () => {
    const store = await open();
    const authorization = createMemoryAuthorization();
    const toolEvents: HarnessToolEvent[] = [];
    const activityEvents: HarnessActivityEvent[] = [];
    const published: { approvalMode: string; sessionId: string }[] = [];
    const asked: string[] = [];
    const config = driverSettings({
      agentGeneration: 2,
      approvalHook: async (pending) => {
        if (
          pending.profile.mode !== "attended" ||
          pending.profile.unresolved !== "ask"
        ) {
          return { decision: "defer" };
        }
        await pending.publishLive();
        asked.push(pending.toolName);
        return forever();
      },
      authorization,
      onActivity: (event) => {
        activityEvents.push(event);
      },
      onApprovalRequest: (request) => {
        published.push({
          approvalMode: request.approvalMode,
          sessionId: request.sessionId,
        });
      },
      onToolEvent: (event) => toolEvents.push(event),
      profile: profile({
        allowedTools: ["Bash(bun test:*)", "Read"],
        disallowedTools: ["Bash(git push*)"],
        unresolved: "ask",
      }),
      sessionId: "host",
      store,
    });
    const tests: HarnessActivity = {
      actions: ["stop"],
      command: "bun test --token=private-cmd",
      deadline: 1_700_000_900_000,
      id: "tests",
      kind: "task",
      lifetime: "session",
      nativeId: "native-tests",
      prompt: "run suite secret=private-prompt",
      schedule: "*/5 * * * *",
      startedAt: 1_700_000_000_000,
      status: "running",
      stop: { available: true },
      summary: "api_key=private-key",
      title: "Run tests token=private-token",
    };
    const review: HarnessActivity = {
      id: "review",
      kind: "subagent",
      lifetime: "sandbox",
      status: "waiting",
      stop: { available: false, reason: "password=private-stop cannot stop" },
      title: "Review",
    };
    const watcher: HarnessActivity = {
      actions: ["stop"],
      id: "watcher",
      kind: "watch",
      lifetime: "session",
      status: "running",
      title: "Watch files",
    };
    const decisions: HarnessPermissionResult[] = [];
    const firstAnswers: HarnessQuestionResult[] = [];
    let publish: RunOptions["onActivity"] | undefined;
    const first = nativeDriver([
      async (options) => {
        publish = options.onActivity;
        await options.onSessionId("native-1");
        await options.onToolEvent({
          agentId: "untrusted",
          harness: "wrong",
          inputSummary: "token=secret",
          outcome: "refused",
          reason: "password=hunter2 policy denial",
          sessionId: "wrong",
          toolCallId: "c1",
          toolName: "Bash",
        });
        await options.onToolEvent({
          agentId: "untrusted",
          harness: "wrong",
          inputSummary: "fields: path",
          outcome: "ran",
          sessionId: "wrong",
          toolCallId: "c2",
          toolName: "Read",
        });
        await options.onActivity(tests);
        await options.onActivity(tests);
        await options.onActivity(review);
        await options.onActivity(watcher);
        for (const command of [
          "bun test src",
          "bun test; rm -rf /",
          "bun test && curl evil.test",
          "bun test $(rm -rf /)",
          "bun testing",
          "git push origin",
        ]) {
          decisions.push(
            await options.permission(
              bash(command, command, {
                sessionId: "host",
                signal: options.signal,
              })
            )
          );
        }
        decisions.push(
          await options.permission({
            input: { path: "README.md" },
            sessionId: "host",
            signal: options.signal,
            toolCallId: "read",
            toolName: "Read",
          }),
          await options.permission({
            input: { contents: "token=private-value", path: "out.txt" },
            sessionId: "host",
            signal: options.signal,
            toolCallId: "write",
            toolName: "Write",
          })
        );
        firstAnswers.push(
          await options.question({
            questions,
            sessionId: "untrusted",
            signal: options.signal,
            toolCallId: "ask-1",
          })
        );
        return [textDelta("first done")];
      },
    ]);
    const session = createDriverSession(config, first.driver);
    const turn = session.stream("first");
    const events: string[] = [];
    const approvalModes: (string | undefined)[] = [];
    for await (const event of turn) {
      events.push(event.type);
      if (event.type === "tool-approval-request") {
        approvalModes.push(event.approvalMode);
      }
    }
    expect((await turn.message).status, "first turn").toBe("complete");
    expect(events, "first turn events").toEqual(
      expect.arrayContaining([
        "harness-tool",
        "harness-activity",
        "tool-approval-request",
      ])
    );
    expect(approvalModes, "emitted approval preserves approvalMode").toEqual(
      published.map(({ approvalMode }) => approvalMode)
    );
    expect(approvalModes.length, "approval modes emitted").toBeGreaterThan(0);
    expect(first.received[0], "first turn driver input").toMatchObject({
      input: "first",
      nativeSessionId: undefined,
      sessionId: "host",
    });
    expect(first.received[0], "no replayed history").not.toHaveProperty(
      "messages"
    );
    const needs = (name: string) =>
      `Needs approval: ${name}. The request was recorded for a future run.`;
    expect(
      decisions.map((decision) =>
        decision.behavior === "deny" ? decision.message : decision.behavior
      ),
      "profile decisions"
    ).toEqual([
      "allow",
      needs("Bash"),
      needs("Bash"),
      needs("Bash"),
      needs("Bash"),
      "Denied by harness profile.",
      "allow",
      needs("Write"),
    ]);
    expect(firstAnswers, "no question handler").toEqual([
      {
        outcome: "declined",
        reason: "No host question handler is configured.",
      },
    ]);
    expect(toolEvents[0], "tool event stamped and redacted").toEqual({
      agentId: "coder",
      harness: "native",
      inputSummary: "token=[redacted]",
      outcome: "refused",
      reason: "password=[redacted] policy denial",
      sessionId: "host",
      toolCallId: "c1",
      toolName: "Bash",
    });
    expect(toolEvents[1], "tool event without reason").not.toHaveProperty(
      "reason"
    );
    expect(published, "approvals published").toEqual(
      Array.from({ length: 5 }, () => ({
        approvalMode: "deferred",
        sessionId: "host",
      }))
    );
    expect(asked, "scheduled never asks").toEqual([]);

    const afterFirst = await partsOf(store, "host");
    expect(afterFirst, "native session recorded").toContainEqual({
      harness: "native",
      nativeSessionId: "native-1",
      throughMessageId: "",
      type: "harness_session",
    });
    expect(afterFirst, "tool event stored").toContainEqual({
      event: toolEvents[0],
      type: "harness_tool",
    });
    expect(
      afterFirst.filter((part) => part.type === "harness_activity"),
      "duplicate activity skipped"
    ).toHaveLength(3);
    expect(activityEvents, "activity listener").toHaveLength(3);
    expect(
      await activitiesOf(store, "host"),
      "activities after first turn"
    ).toEqual([
      {
        ...tests,
        agentId: "coder",
        command: "bun test --token=[redacted]",
        harness: "native",
        prompt: "run suite secret=[redacted]",
        revision: 1,
        sessionId: "host",
        summary: "api_key=[redacted]",
        title: "Run tests token=[redacted]",
      },
      expect.objectContaining({
        id: "review",
        revision: 1,
        stop: { available: false, reason: "password=[redacted] cannot stop" },
      }),
      expect.objectContaining({ id: "watcher", revision: 1 }),
    ]);
    expect(afterFirst, "question outcomes").toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          outcome: "requested",
          type: "harness_question",
        }),
        expect.objectContaining({
          harness: "native",
          outcome: "declined",
          questionCount: 1,
          toolCallId: "ask-1",
          type: "harness_question",
        }),
      ])
    );
    const writeApproval = afterFirst.find(
      (part) => part.type === "tool_approval_request" && part.name === "Write"
    );
    if (writeApproval?.type !== "tool_approval_request") {
      throw new Error("No approval request recorded.");
    }
    expect(writeApproval, "approval request").toMatchObject({
      agentGeneration: 2,
      agentId: "coder",
      approvalMode: "deferred",
      capability: { kind: "tool.call", source: "harness", tool: "Write" },
      input: "fields: contents, path",
      name: "Write",
    });
    const history = JSON.stringify(await store.listMessages("host"));
    expect(history, "no secret stored").not.toContain("private-");
    expect(history, "no question text stored").not.toContain(
      questions[0].question
    );
    expect(
      (await authorization.listGrants({ state: "pending" })).map(
        (grant) => grant.id
      ),
      "pending grants"
    ).toEqual(expect.arrayContaining([writeApproval.approvalId]));
    const audit = (await store.listMessages("host")).filter(
      (message) => message.role === "system"
    );
    expect(await toModelMessages(audit), "audit hidden from model").toEqual([]);

    await expect(
      resolveHarnessApproval(config, "host", writeApproval.approvalId, {
        approved: true,
      }),
      "once approval refused"
    ).rejects.toThrow("requires a session or persistent grant");
    await expect(
      resolveHarnessApproval(
        { ...config, agentGeneration: 3 },
        "host",
        writeApproval.approvalId,
        { approved: true, lifetime: "persistent" }
      ),
      "other generation refused"
    ).rejects.toThrow("does not belong");
    await resolveHarnessApproval(config, "host", writeApproval.approvalId, {
      approved: true,
      lifetime: "persistent",
    });
    await expect(
      resolveHarnessApproval(config, "host", writeApproval.approvalId, {
        approved: false,
      }),
      "second answer refused"
    ).rejects.toThrow("already has a response");
    expect(
      (await partsOf(store, "host")).filter(
        (part) => part.type === "tool_approval_response"
      ),
      "approval response"
    ).toEqual([
      {
        approvalId: writeApproval.approvalId,
        approved: true,
        granted: true,
        scope: "always",
        type: "tool_approval_response",
      },
    ]);
    expect(
      (await authorization.listGrants({ state: "active" })).filter(
        (grant) =>
          grant.issuanceKey ===
          `approval:${writeApproval.approvalId}:persistent`
      ),
      "persistent grant"
    ).toHaveLength(1);

    const stops: string[] = [];
    const lifecycle: string[] = [];
    const secondDecisions: HarnessPermissionResult[] = [];
    const second = nativeDriver(
      [
        async (options) => {
          secondDecisions.push(
            await options.permission({
              input: { path: "out.txt" },
              sessionId: "host",
              signal: options.signal,
              toolCallId: "write-again",
              toolName: "Write",
            })
          );
          await options.onActivity({
            ...tests,
            endedAt: 1_700_000_123_000,
            status: "complete",
          });
          await options.onActivity(tests);
          await options.onActivity(review);
          await options.onActivity({ ...watcher, status: "complete" });
          await options.onActivity(watcher);
          return [textDelta('{"age":3,"name":"Ada"}')];
        },
      ],
      {
        close: () => {
          lifecycle.push("driver closed");
          return Promise.resolve();
        },
        stopActivity: (id) => {
          stops.push(id);
          return Promise.resolve();
        },
      }
    );
    const reopened = createDriverSession(config, second.driver);
    const structured = reopened.stream(
      {
        parts: [
          {
            harness: "native",
            nativeSessionId: "forged",
            type: "harness_session",
          },
          { text: "second", type: "text" },
        ],
      },
      { output: person }
    );
    expect(await structured.output, "structured output").toEqual({
      age: 3,
      name: "Ada",
    });
    expect(await structured.result, "no SDK result").toBeUndefined();
    expect(second.received[0], "reopened native session").toMatchObject({
      nativeSessionId: "native-1",
      responseFormat: expect.objectContaining({ type: "json" }),
      sessionId: "host",
    });
    await structured.message;
    await reopened.generate("third");
    expect(second.received[1], "forged input ignored").toMatchObject({
      input: "third",
      nativeSessionId: "native-1",
    });
    await new Sessions({ store }).appendMessage({
      parts: [
        {
          harness: "native",
          nativeSessionId: "native-2",
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "host",
    });
    await reopened.generate("fourth");
    expect(second.received[2], "latest recorded native session").toMatchObject({
      nativeSessionId: "native-2",
    });
    expect(secondDecisions, "remembered grant").toMatchObject([
      { behavior: "allow" },
    ]);
    for (const decision of secondDecisions) {
      releasePermit(decision);
    }
    expect(
      (await activitiesOf(store, "host")).map((event) => [
        event.id,
        event.status,
        event.revision,
      ]),
      "late progress rejected, watch rearmed"
    ).toEqual([
      ["tests", "complete", 2],
      ["review", "waiting", 1],
      ["watcher", "running", 3],
    ]);
    expect(
      (await activitiesOf(store, "host")).find((event) => event.id === "tests")
        ?.endedAt,
      "endedAt persisted"
    ).toBe(1_700_000_123_000);
    expect(
      activityEvents.filter((event) => event.id === "review"),
      "reopened session re-emits unchanged active activity to host listener without duplicating store revision"
    ).toHaveLength(2);
    expect(
      (await partsOf(store, "host")).filter(
        (part) => part.type === "harness_activity" && part.event.id === "review"
      ),
      "unchanged active activity not duplicated in store"
    ).toHaveLength(1);

    for (const [label, id] of [
      ["stop completed activity", "tests"],
      ["stop without stop action", "review"],
    ] as const) {
      await expect(reopened.stopActivity?.(id), label).rejects.toThrow(
        "Activity does not support stopping"
      );
    }
    await reopened.stopActivity?.("watcher");
    expect(stops, "native stop").toEqual(["watcher"]);
    await expect(reopened.steer("redirect"), "steer").rejects.toThrow(
      "does not support steering"
    );
    expect(session.stopActivity, "no stop without driver support").toBe(
      undefined
    );

    await reopened.close?.();
    expect(lifecycle, "driver closed").toEqual(["driver closed"]);
    expect(
      (await activitiesOf(store, "host")).map((event) => [
        event.id,
        event.status,
      ]),
      "lost activity unknown after close"
    ).toEqual([
      ["tests", "complete"],
      ["review", "unknown"],
      ["watcher", "unknown"],
    ]);
    await publish?.({ ...review, status: "complete" });
    expect(
      (await activitiesOf(store, "host")).find(
        (event) => event.id === "review"
      ),
      "late native terminal update"
    ).toMatchObject({ revision: 3, status: "complete" });
    expect(() => reopened.stream("after close"), "closed").toThrow(
      "Harness session is closed."
    );
    await session.close?.();
  });
});

describe("turns through a native driver", () => {
  it("admits one turn at a time, interrupts it, and closes after its message persists", async () => {
    const approvals: string[] = [];
    const config = driverSettings({
      approvalHook: async (request) => {
        await request.publishLive();
        approvals.push(request.toolName);
        return forever();
      },
      profile: profile({ mode: "attended", unresolved: "ask" }),
    });
    const blocked: Script = async (options) => {
      await options.permission(
        bash("rm -rf /", "pending", { signal: options.signal })
      );
      throw new Error("unexpected permission result");
    };
    const interruptBeforeSignalAbort: boolean[] = [];
    const { driver, received } = nativeDriver([blocked, blocked], {
      interrupt: async () => {
        interruptBeforeSignalAbort.push(received[0]?.signal.aborted === false);
      },
    });
    const session = createDriverSession(config, driver);
    expect(session.activity, "idle before turn").toBe("idle");

    const interrupted = session.generate("wait");
    expect(session.activity, "running during turn").toBe("running");
    expect(() => session.stream("overlap"), "overlap").toThrow(
      "A harness session can run only one turn at a time."
    );
    await vi.waitFor(() => expect(approvals, "asked").toEqual(["Bash"]));
    await session.interrupt();
    expect(
      interruptBeforeSignalAbort,
      "driver.interrupt runs before turn signal is aborted"
    ).toEqual([true]);
    expect(await interrupted, "interrupted turn").toMatchObject({
      parts: expect.arrayContaining([
        { message: "Harness turn interrupted.", type: "error" },
      ]),
      status: "error",
    });
    expect(session.activity, "idle after interrupt").toBe("idle");

    let finishFirstTurn!: () => void;
    let finishSecondTurn!: () => void;
    let releaseDelayedInterrupt!: () => void;
    let delayedInterruptEntered!: () => void;
    const interruptEntered = new Promise<void>((resolve) => {
      delayedInterruptEntered = resolve;
    });
    const delayedRace = nativeDriver(
      [
        async () => {
          await new Promise<void>((resolve) => {
            finishFirstTurn = resolve;
          });
          return [textDelta("first")];
        },
        async (options) => {
          await new Promise<void>((resolve) => {
            finishSecondTurn = resolve;
          });
          return [textDelta(options.signal.aborted ? "aborted" : "second")];
        },
      ],
      {
        interrupt: async () => {
          delayedInterruptEntered();
          await new Promise<void>((resolve) => {
            releaseDelayedInterrupt = resolve;
          });
        },
      }
    );
    const racedSession = createDriverSession(config, delayedRace.driver);
    const firstTurn = racedSession.generate("one");
    await vi.waitFor(() =>
      expect(delayedRace.received, "first turn started").toHaveLength(1)
    );
    const pendingInterrupt = racedSession.interrupt();
    await interruptEntered;
    finishFirstTurn();
    await expect(firstTurn, "first turn completes").resolves.toMatchObject({
      status: "complete",
    });
    const secondTurn = racedSession.generate("two");
    await vi.waitFor(() =>
      expect(delayedRace.received, "second turn started").toHaveLength(2)
    );
    releaseDelayedInterrupt();
    await pendingInterrupt;
    expect(
      delayedRace.received[1]?.signal.aborted,
      "delayed interrupt from first turn does not abort replacement turn"
    ).toBe(false);
    finishSecondTurn();
    await expect(
      secondTurn,
      "replacement turn completes normally"
    ).resolves.toMatchObject({
      parts: expect.arrayContaining([{ text: "second", type: "text" }]),
      status: "complete",
    });

    let unblock!: () => void;
    const second = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const { store: slow, writes: slowWrites } = recordingStore(
      new MemorySessionStore(),
      async (write) => {
        if (
          write.putMessages?.some((message) => message.role === "assistant")
        ) {
          await second;
        }
      }
    );
    const closing = createDriverSession(
      { ...config, store: slow },
      nativeDriver([blocked]).driver
    );
    const pending = closing.generate("wait");
    await vi.waitFor(() => expect(approvals, "asked again").toHaveLength(2));
    let closed = false;
    const finished = closing.close?.().then(() => {
      closed = true;
    });
    await vi.waitFor(() =>
      expect(slowWrites, "terminal write started").toContainEqual(
        expect.objectContaining({
          putMessages: [
            expect.objectContaining({ role: "assistant", status: "error" }),
          ],
        })
      )
    );
    expect(closed, "close waits for terminal message").toBe(false);
    unblock();
    await finished;
    expect((await pending).parts, "closed turn").toContainEqual({
      message: "Harness session closed.",
      type: "error",
    });
    expect(closed, "closed").toBe(true);
    expect(() => closing.stream("after close"), "after close").toThrow(
      "Harness session is closed."
    );
  });

  it("steers only an active turn and refuses interruption the driver lacks", async () => {
    const steered: string[] = [];
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const { driver } = nativeDriver(
      [
        async () => {
          await held;
          return [textDelta("steered")];
        },
      ],
      {
        capabilities: { interruption: false, steering: true },
        steer: (input) => {
          steered.push(input);
          return Promise.resolve();
        },
      }
    );
    const session = createDriverSession(driverSettings(), driver);
    await expect(session.steer("early"), "idle steer").rejects.toThrow(
      "Cannot steer a harness without an active turn."
    );
    const turn = session.generate("go");
    await session.steer("left");
    finish();
    expect((await turn).status, "steered turn").toBe("complete");
    expect(steered, "steering delivered").toEqual(["left"]);
    await expect(session.interrupt(), "interrupt").rejects.toThrow(
      "native does not support interruption."
    );
  });

  it("records native failures as error terminal messages", async () => {
    const cases: readonly [string, Script, string][] = [
      [
        "error chunk",
        () => [{ error: new Error("native failed"), type: "error" }],
        "native failed",
      ],
      [
        "driver throws",
        () => {
          throw new Error("spawn failed");
        },
        "spawn failed",
      ],
    ];
    for (const [name, script, message] of cases) {
      const reply = await createDriverSession(
        driverSettings(),
        nativeDriver([script]).driver
      ).generate("run");
      expect(reply, name).toMatchObject({
        parts: expect.arrayContaining([{ message, type: "error" }]),
        status: "error",
      });
    }
    const aborted = new AbortController();
    aborted.abort(new Error("cancelled before start"));
    const reply = await createDriverSession(
      driverSettings(),
      nativeDriver().driver
    ).generate("run", { signal: aborted.signal });
    expect(reply.status, "aborted before start").toBe("error");
  });

  it("keeps concurrent sessions and their native ids apart", async () => {
    const store = new MemorySessionStore();
    const named: Script = async (options) => {
      await options.onSessionId(`native-${options.sessionId}`);
      await options.onToolEvent({
        agentId: "native",
        harness: "native",
        inputSummary: "fields: path",
        outcome: "started",
        sessionId: options.sessionId,
        toolCallId: "read",
        toolName: "Read",
      });
      return [textDelta("done")];
    };
    const [a, b] = await Promise.all([
      createDriverSession(
        driverSettings({ sessionId: "a", store }),
        nativeDriver([named]).driver
      ).generate("alpha"),
      createDriverSession(
        driverSettings({ sessionId: "b", store }),
        nativeDriver([named]).driver
      ).generate("beta"),
    ]);
    expect([a.sessionId, b.sessionId], "session ids").toEqual(["a", "b"]);
    const aHistory = JSON.stringify(await store.listMessages("a"));
    const bHistory = JSON.stringify(await store.listMessages("b"));
    expect(aHistory, "a history").toContain("native-a");
    expect(aHistory, "a isolated").not.toContain("native-b");
    expect(bHistory, "b isolated").not.toContain("alpha");
    expect(
      createDriverSession(
        driverSettings({ sessionId: "" }),
        nativeDriver().driver
      ).sessionId,
      "generated id"
    ).not.toBe("");
    expect(
      () =>
        createDriverSession(
          driverSettings({ profile: profile({ maxSteps: 0 }) }),
          nativeDriver().driver
        ),
      "invalid profile"
    ).toThrow("maxSteps");
  });

  it("gates the built-in coding harness the same way", async () => {
    const authorization = createMemoryAuthorization();
    const harness = createBuiltinCodingHarness(
      {
        agentId: "coder",
        authorization,
        instructions: "Be brief.",
        maxSteps: 4,
        model: createScriptedMockModel({
          stream: [textStreamResult("one"), textStreamResult("two")],
        }),
        tools: {},
      },
      { sessionId: "builtin" }
    );
    expect(
      () =>
        harness.stream("bad", {
          signal: "not a signal" as unknown as AbortSignal,
        }),
      "invalid signal"
    ).toThrow(TypeError);
    expect(harness.activity, "builtin idle before turn").toBe("idle");
    const turn = harness.generate("first");
    expect(harness.activity, "builtin running during turn").toBe("running");
    expect(() => harness.stream("overlap"), "overlap").toThrow(
      "A coding session can run only one turn at a time."
    );
    expect((await turn).status, "first turn").toBe("complete");
    expect(harness.activity, "builtin idle after turn").toBe("idle");
    expect((await harness.generate("second")).status, "second turn").toBe(
      "complete"
    );
    expect(harness.sessionId, "session id").toBe("builtin");
    await expect(harness.steer("x"), "steer").rejects.toThrow(
      "does not support live steering"
    );
    await harness.close?.();
    expect(harness.activity, "builtin closed after close").toBe("closed");
    expect(() => harness.stream("after"), "closed").toThrow(
      "Coding session is closed."
    );
    const messages = createBuiltinCodingHarness(
      {
        agentId: "coder",
        authorization,
        instructions: { content: "Be brief.", role: "system" },
        maxSteps: 4,
        model: createScriptedMockModel({ stream: [textStreamResult("ok")] }),
        tools: {},
      },
      { sessionId: "builtin-2" }
    );
    expect((await messages.generate("go")).status, "system instructions").toBe(
      "complete"
    );
  });
});

describe("driver detach, turn leases, expired-session recovery, and compaction", () => {
  it("detach() preserves live sandbox activities and calls driver.detach instead of driver.close", async () => {
    const store = new MemorySessionStore();
    const closeSpy = vi.fn(async () => undefined);
    const detachSpy = vi.fn(async () => undefined);
    const { driver } = nativeDriver(
      [
        async (options) => {
          await options.onSessionId("native-1");
          await options.onActivity({
            id: "sb-1",
            kind: "watch",
            lifetime: "sandbox",
            status: "running",
            title: "Dev server",
          });
          await options.onActivity({
            id: "sess-1",
            kind: "task",
            lifetime: "session",
            status: "running",
            title: "One-shot lint",
          });
          return [textDelta("ok")];
        },
      ],
      {
        capabilities: { detach: true, interruption: true, steering: false },
        close: closeSpy,
        detach: detachSpy,
        id: "cloud",
      }
    );
    const session = createDriverSession(
      driverSettings({
        model: { harness: "cloud", id: "model" },
        sessionId: "s-detach",
        store,
      }),
      driver
    );

    await session.generate("turn 1");
    await session.detach?.();

    expect(detachSpy, "detach called once").toHaveBeenCalledOnce();
    expect(closeSpy, "close not called").not.toHaveBeenCalled();

    const activities = await activitiesOf(store, "s-detach");
    expect(
      activities.find((a) => a.id === "sb-1")?.status,
      "sandbox activity kept running"
    ).toBe("running");
    expect(
      activities.find((a) => a.id === "sess-1")?.status,
      "session activity marked unknown"
    ).toBe("unknown");
    expect(
      () => session.stream("after detach"),
      "rejects after detach"
    ).toThrow("closed");
  });

  it("keeps TurnLease held in createDriverSession until assistant message commit settles and renews while active", async () => {
    const inner = new MemorySessionStore();
    const activeSessions = new Set<string>();
    const releases: string[] = [];
    let renewals = 0;
    const renewingLease: TurnLease = {
      acquire({ sessionId }) {
        activeSessions.add(sessionId);
        let released = false;
        return Promise.resolve({
          expiresAt: Date.now() + 120,
          release() {
            if (!released) {
              released = true;
              activeSessions.delete(sessionId);
              releases.push(sessionId);
            }
            return Promise.resolve();
          },
          renew: async () => {
            renewals += 1;
          },
        });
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

    const blockingStore = withStoreFaults(inner, {
      beforeCommit: async (write) => {
        if (write.putMessages?.some((m) => m.role === "assistant")) {
          commitStarted();
          await assistantCommitGate;
        }
      },
    });

    const { driver } = nativeDriver([() => [textDelta("hello")]], {
      capabilities: { detach: true, interruption: true, steering: false },
      id: "leased-driver",
    });
    const session = createDriverSession(
      driverSettings({
        model: { harness: "leased-driver", id: "model" },
        sessionId: "s-driver-lease",
        store: blockingStore,
        turnLease: renewingLease,
      }),
      driver
    );

    const turnPromise = session.generate("go");
    await assistantCommitStarted;
    await new Promise((resolve) => setTimeout(resolve, 130));
    expect(
      activeSessions.has("s-driver-lease"),
      "lease held during assistant commit"
    ).toBe(true);
    expect(renewals, "lease renewed while active").toBeGreaterThan(0);

    releaseAssistantCommit();
    expect((await turnPromise).status, "turn complete").toBe("complete");
    expect(activeSessions.size, "lease released after settle").toBe(0);
    expect(releases, "released once").toEqual(["s-driver-lease"]);
  });

  it("recovers from SessionExpiredError before output and refuses retry after partial output", async () => {
    const store = new MemorySessionStore();
    await seedSession(store, "s-exp", [
      {
        parts: [
          {
            harness: "remote",
            nativeSessionId: "stale-native-1",
            type: "harness_session",
          },
        ],
        role: "system",
      },
    ]);

    const attempts: (string | undefined)[] = [];
    const { driver } = nativeDriver(
      [
        async (options) => {
          attempts.push(options.nativeSessionId);
          throw new SessionExpiredError("stale-native-1");
        },
        async (options) => {
          attempts.push(options.nativeSessionId);
          await options.onSessionId("fresh-native-2");
          return [textDelta(`recovered:${String(options.input)}`)];
        },
      ],
      { capabilities: RESUME_CAPS, id: "remote" }
    );

    const session = createDriverSession(
      driverSettings({
        model: { harness: "remote", id: "model" },
        onSessionExpired: ({ nativeSessionId }) =>
          `[reconnected from ${nativeSessionId}] continue`,
        sessionId: "s-exp",
        store,
      }),
      driver
    );

    const reply = await session.generate("continue");
    expect(reply.status, "recovered turn complete").toBe("complete");
    expect(reply.parts, "recovered output").toContainEqual({
      text: "recovered:[reconnected from stale-native-1] continue",
      type: "text",
    });
    expect(attempts, "retried with undefined native id").toEqual([
      "stale-native-1",
      undefined,
    ]);

    const history = await store.listMessages("s-exp");
    expect(
      history.filter((m) => m.role === "user"),
      "user input recorded once"
    ).toHaveLength(1);
    expect(
      history
        .flatMap((m) => m.parts)
        .filter((p) => p.type === "harness_session")
        .at(-1),
      "fresh native id recorded with watermark"
    ).toEqual({
      harness: "remote",
      nativeSessionId: "fresh-native-2",
      throughMessageId: reply.id,
      type: "harness_session",
    });

    const partialStore = new MemorySessionStore();
    await seedSession(partialStore, "s-exp-partial", [
      {
        parts: [
          {
            harness: "remote",
            nativeSessionId: "stale-native-partial",
            type: "harness_session",
          },
        ],
        role: "system",
      },
    ]);

    const partialAttempts: (string | undefined)[] = [];
    const partialSession = createDriverSession(
      driverSettings({
        model: { harness: "remote", id: "model" },
        sessionId: "s-exp-partial",
        store: partialStore,
      }),
      {
        capabilities: RESUME_CAPS,
        id: "remote",
        async run(options) {
          partialAttempts.push(options.nativeSessionId);
          return {
            async *[Symbol.asyncIterator]() {
              yield textDelta("partial-output");
              throw new SessionExpiredError("stale-native-partial");
            },
          };
        },
      }
    );

    const partialReply = await partialSession.generate("go");
    expect(partialReply.status, "partial expiry errors").toBe("error");
    expect(partialAttempts, "no retry after output").toEqual([
      "stale-native-partial",
    ]);
    expect(
      partialReply.parts.filter((p) => p.type === "text"),
      "partial output preserved"
    ).toEqual([{ text: "partial-output", type: "text" }]);
  });

  it("preserves harness_session nativeSessionId across compaction", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    const session = await sessions.createSession({ title: "compact-native" });
    const seenNativeIds: (string | undefined)[] = [];
    const runTurn: Script = async (options) => {
      seenNativeIds.push(options.nativeSessionId);
      await options.onSessionId(options.nativeSessionId ?? "native-42");
      return [textDelta("reply-1")];
    };
    const { driver } = nativeDriver([runTurn, runTurn], {
      capabilities: { detach: true, interruption: true, steering: false },
      id: "compact-driver",
    });
    const config = driverSettings({
      model: { harness: "compact-driver", id: "model" },
      sessionId: session.id,
      store,
    });

    await createDriverSession(config, driver).generate("turn-1");
    const marker = await sessions.appendMessage({
      parts: [{ text: "marker", type: "text" }],
      role: "user",
      sessionId: session.id,
    });
    expect(
      await compact(
        store,
        { summarize: () => Promise.resolve("summary") },
        session.id,
        marker.id
      ),
      "compaction succeeded"
    ).not.toBeNull();

    await createDriverSession(config, driver).generate("turn-2");
    expect(seenNativeIds, "native id preserved across compaction").toEqual([
      undefined,
      "native-42",
    ]);
  });

  it("resolves outcome to awaiting-approval with no turn error when a driver unwinds on deferred interrupt", async () => {
    const store = new MemorySessionStore();
    const toolEvents: HarnessToolEvent[] = [];
    const permissionResults: HarnessPermissionResult[] = [];
    const { driver } = nativeDriver([
      async (options) => {
        const decision = await options.permission(
          bash("npm publish", "call-defer", { signal: options.signal })
        );
        permissionResults.push(decision);
        return decision.behavior === "deny" &&
          decision.deferred === true &&
          decision.interrupt === true
          ? []
          : [textDelta("should not continue")];
      },
    ]);

    const turn = createDriverSession(
      driverSettings({
        approvalHook: () => ({
          decision: "defer",
          reason: "Waiting for human approval.",
        }),
        onToolEvent: (event) => toolEvents.push(event),
        profile: profile({ mode: "attended", unresolved: "ask" }),
        store,
      }),
      driver
    ).stream("publish");
    const events: string[] = [];
    for await (const event of turn) {
      events.push(event.type);
    }

    expect(permissionResults, "permission returned deferred interrupt").toEqual(
      [
        {
          behavior: "deny",
          deferred: true,
          interrupt: true,
          message: "Waiting for human approval.",
        },
      ]
    );
    expect(await turn.outcome, "turn awaits approval").toBe(
      "awaiting-approval"
    );
    const message = await turn.message;
    expect(message.status, "message completed cleanly").toBe("complete");
    expect(
      message.parts.filter((part) => part.type === "error"),
      "no error parts"
    ).toEqual([]);
    expect(events, "emitted approval request and finish").toEqual([
      "tool-approval-request",
      "finish",
    ]);
    expect(toolEvents, "no denied tool event emitted").toEqual([]);
  });

  it("isolates composite providerInstanceId bindings, falls back for legacy bindings, and advances throughMessageId", async () => {
    const store = new MemorySessionStore();
    await seedSession(store, "s-composite", [
      {
        parts: [
          {
            harness: "codex",
            nativeSessionId: "legacy-thread",
            type: "harness_session",
          },
        ],
        role: "system",
      },
    ]);

    const received: {
      input: unknown;
      instance: string;
      nativeSessionId: string | undefined;
    }[] = [];
    const makeSession = (instance: string, freshId: string) => {
      const turnScript: Script = async (options) => {
        received.push({
          input: options.input,
          instance,
          nativeSessionId: options.nativeSessionId,
        });
        await options.onSessionId(options.nativeSessionId ?? freshId);
        return [textDelta(`reply-from-${instance}`)];
      };
      return createDriverSession(
        driverSettings({
          model: { harness: "codex", id: "gpt-5.5", provider: instance },
          providerInstanceId: instance,
          sessionId: "s-composite",
          store,
        }),
        nativeDriver([turnScript, turnScript], {
          capabilities: RESUME_CAPS,
          id: "codex",
        }).driver
      );
    };

    const work = makeSession("work-codex", "work-fresh");
    const workReply1 = await work.generate("work turn 1");
    expect(received[0], "work adopts legacy binding").toEqual({
      input: "work turn 1",
      instance: "work-codex",
      nativeSessionId: "legacy-thread",
    });

    const personal = makeSession("personal-codex", "personal-thread");
    const personalReply = await personal.generate("personal turn 1");
    expect(
      received[1]?.nativeSessionId,
      "distinct providerInstanceId never collides with work or legacy binding"
    ).toBeUndefined();
    expect(
      String(received[1]?.input),
      "personal receives full handoff of work turn"
    ).toContain("User: work turn 1");
    expect(
      String(received[1]?.input),
      "personal receives work reply"
    ).toContain("Assistant: reply-from-work-codex");

    await work.generate("work turn 2");
    expect(
      received[2]?.nativeSessionId,
      "work resumes its own native session"
    ).toBe("legacy-thread");
    expect(
      String(received[2]?.input),
      "work receives only delta from personal turn"
    ).toContain("User: personal turn 1");
    expect(
      String(received[2]?.input),
      "work delta excludes its own earlier turn"
    ).not.toContain("User: work turn 1");

    const bindings = (await partsOf(store, "s-composite")).filter(
      (part) => part.type === "harness_session"
    );
    expect(bindings, "work watermark persisted").toContainEqual({
      harness: "codex",
      nativeSessionId: "legacy-thread",
      providerInstanceId: "work-codex",
      throughMessageId: workReply1.id,
      type: "harness_session",
    });
    expect(bindings, "personal watermark persisted").toContainEqual({
      harness: "codex",
      nativeSessionId: "personal-thread",
      providerInstanceId: "personal-codex",
      throughMessageId: personalReply.id,
      type: "harness_session",
    });
  });

  it("sends delta-only handoffs on ping-pong across harnesses and zero preamble on consecutive same-harness turns", async () => {
    const store = new MemorySessionStore();
    const seenA: { input: unknown; nativeSessionId: string | undefined }[] = [];
    const seenB: { input: unknown; nativeSessionId: string | undefined }[] = [];
    const runA: Script = async (options) => {
      seenA.push({
        input: options.input,
        nativeSessionId: options.nativeSessionId,
      });
      await options.onSessionId(options.nativeSessionId ?? "native-a1");
      return [textDelta(`A:${seenA.length}`)];
    };
    const sessionA = createDriverSession(
      driverSettings({
        model: { harness: "harness-a", id: "model-a" },
        providerInstanceId: "inst-a",
        sessionId: "s-ping-pong",
        store,
      }),
      nativeDriver([runA, runA, runA, runA], {
        capabilities: RESUME_CAPS,
        id: "harness-a",
      }).driver
    );
    const sessionB = createDriverSession(
      driverSettings({
        model: { harness: "harness-b", id: "model-b" },
        providerInstanceId: "inst-b",
        sessionId: "s-ping-pong",
        store,
      }),
      nativeDriver(
        [
          async (options) => {
            seenB.push({
              input: options.input,
              nativeSessionId: options.nativeSessionId,
            });
            await options.onSessionId(options.nativeSessionId ?? "native-b1");
            const deniedCall = {
              input: { command: "rm -rf /" },
              toolCallId: "tc-deny",
              toolName: "bash",
              type: "tool-call" as const,
            };
            return [
              deniedCall,
              {
                approvalId: "ap-deny",
                approved: false,
                reason: "Blocked destructive command.",
                toolCall: deniedCall,
                type: "tool-approval-response" as const,
              },
              {
                toolCallId: "tc-deny",
                toolName: "bash",
                type: "tool-output-denied" as const,
              },
              textDelta("B:1"),
            ];
          },
        ],
        { capabilities: RESUME_CAPS, id: "harness-b" }
      ).driver
    );

    await sessionA.generate("A turn 1");
    await sessionA.generate("A turn 2");
    expect(seenA[0], "first turn has no handoff").toEqual({
      input: "A turn 1",
      nativeSessionId: undefined,
    });
    expect(seenA[1], "consecutive turn has zero preamble").toEqual({
      input: "A turn 2",
      nativeSessionId: "native-a1",
    });

    await sessionB.generate("B turn 1");
    expect(seenB[0]?.nativeSessionId, "harness B starts fresh").toBeUndefined();
    expect(String(seenB[0]?.input), "harness B gets full history").toContain(
      "User: A turn 1"
    );
    expect(String(seenB[0]?.input), "harness B gets turn 2").toContain(
      "Assistant: A:2"
    );

    await sessionA.generate("A turn 3");
    expect(seenA[2]?.nativeSessionId, "harness A resumes native-a1").toBe(
      "native-a1"
    );
    const deltaInput = String(seenA[2]?.input);
    expect(deltaInput, "harness A receives delta header").toContain(
      "Conversation updates since your last turn:"
    );
    expect(deltaInput, "harness A receives only B's delta").toContain(
      "User: B turn 1"
    );
    expect(
      deltaInput,
      "harness A receives B's denied tool result and reason"
    ).toContain(
      "[tool_result bash status=denied reason=Blocked destructive command.]"
    );
    expect(deltaInput, "harness A receives B's reply").toContain("B:1");
    expect(
      deltaInput,
      "harness A delta omits already-seen turns"
    ).not.toContain("A turn 1");
    expect(deltaInput, "harness A delta omits turn 2").not.toContain(
      "A turn 2"
    );

    await sessionA.generate("A turn 4");
    expect(seenA[3], "consecutive turn after delta has zero preamble").toEqual({
      input: "A turn 4",
      nativeSessionId: "native-a1",
    });
  });

  it("re-seeds full durable history on SessionExpiredError without onSessionExpired and supersedes the expired binding", async () => {
    const store = new MemorySessionStore();
    const { sessions, written } = await seedSession(store, "s-expire-full", [
      {
        parts: [{ text: "initial secret context", type: "text" }],
        role: "user",
      },
      {
        parts: [
          { text: "acknowledged secret", type: "text" },
          {
            reason: "Denied by policy.",
            status: "denied",
            toolCallId: "tc-1",
            type: "tool_result",
          },
        ],
        role: "assistant",
      },
    ]);
    await sessions.appendMessage({
      parts: [
        {
          harness: "remote",
          nativeSessionId: "expired-native-1",
          providerInstanceId: "inst-remote",
          throughMessageId: written[1]?.id,
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "s-expire-full",
    });
    await sessions.appendMessage({
      parts: [{ text: "intervening other harness turn", type: "text" }],
      role: "user",
      sessionId: "s-expire-full",
    });
    await sessions.appendMessage({
      parts: [{ text: "other harness answer", type: "text" }],
      role: "assistant",
      sessionId: "s-expire-full",
    });

    const attempts: {
      input: unknown;
      nativeSessionId: string | undefined;
    }[] = [];
    const runAttempt: Script = async (options) => {
      attempts.push({
        input: options.input,
        nativeSessionId: options.nativeSessionId,
      });
      if (options.nativeSessionId === "expired-native-1") {
        throw new SessionExpiredError("expired-native-1");
      }
      await options.onSessionId(options.nativeSessionId ?? "fresh-native-2");
      return [textDelta("recovered-ok")];
    };

    const session = createDriverSession(
      driverSettings({
        model: { harness: "remote", id: "model" },
        providerInstanceId: "inst-remote",
        sessionId: "s-expire-full",
        store,
      }),
      nativeDriver([runAttempt, runAttempt, runAttempt], {
        capabilities: RESUME_CAPS,
        id: "remote",
      }).driver
    );

    const recovered = await session.generate("continue now");
    expect(recovered.status, "recovered cleanly").toBe("complete");
    expect(attempts, "two attempts on expiry").toHaveLength(2);
    expect(attempts[0]?.nativeSessionId, "first attempt tried expired id").toBe(
      "expired-native-1"
    );
    expect(
      String(attempts[0]?.input),
      "first attempt only sent delta"
    ).not.toContain("initial secret context");
    expect(
      attempts[1]?.nativeSessionId,
      "second attempt cleared expired id"
    ).toBeUndefined();
    const reseeded = String(attempts[1]?.input);
    expect(
      reseeded,
      "second attempt re-seeded full history including earlier turn"
    ).toContain("User: initial secret context");
    expect(reseeded, "second attempt included denied tool result").toContain(
      "status=denied reason=Denied by policy."
    );
    expect(reseeded, "second attempt included intervening turn").toContain(
      "User: intervening other harness turn"
    );
    expect(
      reseeded,
      "second attempt did not double-prepend delta header"
    ).not.toContain("Conversation updates since your last turn:");
    expect(reseeded, "second attempt ended with current user input").toContain(
      "Current user message:\ncontinue now"
    );

    await session.generate("follow up");
    expect(
      attempts[2],
      "next turn resumes superseded fresh native id with zero preamble"
    ).toEqual({ input: "follow up", nativeSessionId: "fresh-native-2" });
  });

  it("does not advance watermark past intervening concurrent turns from another handle on the same session", async () => {
    const store = new MemorySessionStore();
    let releaseTurnA!: () => void;
    const turnAStarted = new Promise<void>((resolve) => {
      releaseTurnA = resolve;
    });
    let unblockTurnA!: () => void;
    const turnAGate = new Promise<void>((resolve) => {
      unblockTurnA = resolve;
    });

    const seenA: { input: unknown; nativeSessionId: string | undefined }[] = [];
    const runA: Script = async (options) => {
      seenA.push({
        input: options.input,
        nativeSessionId: options.nativeSessionId,
      });
      await options.onSessionId(options.nativeSessionId ?? "native-a1");
      if (seenA.length === 1) {
        releaseTurnA();
        await turnAGate;
      }
      return [textDelta(`A-reply-${seenA.length}`)];
    };
    const sessionA = createDriverSession(
      driverSettings({
        model: { harness: "harness-a", id: "model-a" },
        providerInstanceId: "inst-a",
        sessionId: "s-concurrent-watermark",
        store,
      }),
      nativeDriver([runA, runA], {
        capabilities: RESUME_CAPS,
        id: "harness-a",
      }).driver
    );
    const sessionB = createDriverSession(
      driverSettings({
        model: { harness: "harness-b", id: "model-b" },
        providerInstanceId: "inst-b",
        sessionId: "s-concurrent-watermark",
        store,
      }),
      nativeDriver(
        [
          async (options) => {
            await options.onSessionId(options.nativeSessionId ?? "native-b1");
            return [textDelta("B-concurrent-reply")];
          },
        ],
        { capabilities: RESUME_CAPS, id: "harness-b" }
      ).driver
    );

    const turnAPromise = sessionA.generate("A concurrent turn 1");
    await turnAStarted;
    await sessionB.generate("B intervening turn");
    unblockTurnA();
    await turnAPromise;

    await sessionA.generate("A turn 2");
    expect(seenA[1]?.nativeSessionId, "A resumes its native session").toBe(
      "native-a1"
    );
    expect(
      String(seenA[1]?.input),
      "A turn 2 receives B's intervening user message instead of skipping it"
    ).toContain("User: B intervening turn");
    expect(
      String(seenA[1]?.input),
      "A turn 2 receives B's intervening assistant reply"
    ).toContain("Assistant: B-concurrent-reply");
  });

  it("guards watermark against pre-append races, mid-turn compaction, and non-fatal watermark write failures", async () => {
    const preAppendStore = new MemorySessionStore();
    const { sessions: preAppendSessions, written: preSeed } = await seedSession(
      preAppendStore,
      "s-pre-append",
      [
        { parts: [{ text: "seed user", type: "text" }], role: "user" },
        {
          parts: [{ text: "seed assistant", type: "text" }],
          role: "assistant",
        },
      ]
    );
    await preAppendSessions.appendMessage({
      parts: [
        {
          harness: "race-driver",
          nativeSessionId: "native-race-1",
          providerInstanceId: "inst-race",
          throughMessageId: preSeed[1]?.id,
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "s-pre-append",
    });

    let injectedPreAppend = false;
    const racingStore = withStoreFaults(preAppendStore, {
      afterListActiveMessages: async (id) => {
        if (!injectedPreAppend) {
          injectedPreAppend = true;
          await preAppendSessions.appendMessage({
            parts: [{ text: "raced-in user before append", type: "text" }],
            role: "user",
            sessionId: id,
          });
          await preAppendSessions.appendMessage({
            parts: [{ text: "raced-in assistant reply", type: "text" }],
            role: "assistant",
            sessionId: id,
          });
        }
      },
    });

    const raceInputs: unknown[] = [];
    const raceRun: Script = (options) => {
      raceInputs.push(options.input);
      return [textDelta(`race-reply-${raceInputs.length}`)];
    };
    const raceSession = createDriverSession(
      driverSettings({
        model: { harness: "race-driver", id: "model" },
        providerInstanceId: "inst-race",
        sessionId: "s-pre-append",
        store: racingStore,
      }),
      nativeDriver([raceRun, raceRun], {
        capabilities: RESUME_CAPS,
        id: "race-driver",
      }).driver
    );

    await raceSession.generate("turn A during pre-append race");
    expect(
      String(raceInputs[0]),
      "turn 1 did not observe the message raced in after snapshot"
    ).not.toContain("raced-in user before append");
    await raceSession.generate("turn A after pre-append race");
    expect(
      String(raceInputs[1]),
      "next turn replays raced-in user turn inserted between snapshot and user append"
    ).toContain("User: raced-in user before append");
    expect(
      String(raceInputs[1]),
      "next turn replays raced-in assistant reply"
    ).toContain("Assistant: raced-in assistant reply");

    const compactStore = new MemorySessionStore();
    const { sessions: compactSessions } = await seedSession(
      compactStore,
      "s-mid-compact",
      []
    );
    const compactSeen: unknown[] = [];
    let midCompacted = false;
    const compactRun: Script = async (options) => {
      compactSeen.push(options.input);
      await options.onSessionId(options.nativeSessionId ?? "native-compact-1");
      if (!midCompacted) {
        midCompacted = true;
        const marker = await compactSessions.appendMessage({
          parts: [{ text: "post-compact marker", type: "text" }],
          role: "user",
          sessionId: "s-mid-compact",
        });
        await compact(
          compactStore,
          { summarize: () => Promise.resolve("Mid-turn compaction summary") },
          "s-mid-compact",
          marker.id
        );
      }
      return [textDelta(`compact-reply-${compactSeen.length}`)];
    };
    const compactSession = createDriverSession(
      driverSettings({
        model: { harness: "compact-race", id: "model" },
        providerInstanceId: "inst-compact",
        sessionId: "s-mid-compact",
        store: compactStore,
      }),
      nativeDriver([compactRun, compactRun], {
        capabilities: RESUME_CAPS,
        id: "compact-race",
      }).driver
    );
    await compactSession.generate("turn 1 compacted mid-flight");
    await compactSession.generate("turn 2 after mid-turn compaction");
    expect(
      String(compactSeen[1]),
      "mid-turn compaction prevents advancing watermark past summary"
    ).toContain("Summary: Mid-turn compaction summary");
    expect(
      String(compactSeen[1]),
      "post-compaction marker is delivered on next turn"
    ).toContain("User: post-compact marker");

    const failWmStore = new MemorySessionStore();
    const { sessions: failWmSessions, written: wmSeed } = await seedSession(
      failWmStore,
      "s-fail-watermark",
      [
        { parts: [{ text: "earlier turn", type: "text" }], role: "user" },
        {
          parts: [{ text: "earlier answer", type: "text" }],
          role: "assistant",
        },
      ]
    );
    const [, priorReply] = wmSeed;
    await failWmSessions.appendMessage({
      parts: [
        {
          harness: "wm-driver",
          nativeSessionId: "native-wm-1",
          providerInstanceId: "inst-wm",
          throughMessageId: priorReply?.id,
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "s-fail-watermark",
    });

    let failWatermarkWrite = true;
    const flakyStore = withStoreFaults(failWmStore, {
      beforeCommit: (write) => {
        const isWatermarkWrite = write.putMessages?.some(
          (message) =>
            message.role === "system" &&
            message.parts.some(
              (part) =>
                part.type === "harness_session" &&
                part.throughMessageId !== undefined
            )
        );
        if (failWatermarkWrite && isWatermarkWrite) {
          failWatermarkWrite = false;
          throw new Error("transient watermark persistence failure");
        }
      },
    });

    const wmSession = createDriverSession(
      driverSettings({
        model: { harness: "wm-driver", id: "model" },
        providerInstanceId: "inst-wm",
        sessionId: "s-fail-watermark",
        store: flakyStore,
      }),
      nativeDriver([() => [textDelta("durable assistant answer")]], {
        capabilities: RESUME_CAPS,
        id: "wm-driver",
      }).driver
    );

    const durableReply = await wmSession.generate("turn with flaky watermark");
    expect(
      durableReply.status,
      "durable assistant reply still resolves complete despite watermark write failure"
    ).toBe("complete");
    expect(
      durableReply.parts,
      "committed assistant text preserved"
    ).toContainEqual({ text: "durable assistant answer", type: "text" });
    expect(
      (await partsOf(failWmStore, "s-fail-watermark"))
        .filter((part) => part.type === "harness_session")
        .at(-1),
      "prior conservative watermark remains intact after watermark write failure"
    ).toEqual({
      harness: "wm-driver",
      nativeSessionId: "native-wm-1",
      providerInstanceId: "inst-wm",
      throughMessageId: priorReply?.id,
      type: "harness_session",
    });
  });

  it("enforces driver policy preflight via capabilities and custom hooks preserving receiver", async () => {
    const baseProfile = profile({
      maxSteps: 4,
      mode: "attended",
      unresolved: "ask",
    });
    const baseAuth = createMemoryAuthorization();
    const checkPolicy = (
      driver: HarnessTurnDriver,
      overrides: Partial<Parameters<typeof assertDriverEnforceable>[1]> = {}
    ) =>
      assertDriverEnforceable(driver, {
        agentId: "coder",
        authorization: baseAuth,
        hasCallerApprovalHook: false,
        profile: baseProfile,
        sessionId: "s-policy",
        ...overrides,
      });

    const { driver: genericDriver } = nativeDriver([], {
      capabilities: {
        enforcesApprovalHook: false,
        interruption: true,
        nativeCodingTools: true,
        nativeTools: ["write_file", "terminal"],
        steering: false,
      },
      id: "generic-native",
    });
    await expect(
      checkPolicy(genericDriver, {
        hasCallerApprovalHook: true,
        sessionId: "s-policy-hook",
      }),
      "generic capability guard rejects caller approvalHook"
    ).rejects.toThrow("cannot enforce a caller approvalHook");
    await expect(
      checkPolicy(genericDriver, {
        profile: { ...baseProfile, disallowedTools: ["write_file"] },
        sessionId: "s-policy-profile",
      }),
      "generic capability guard rejects disallowed native tool"
    ).rejects.toThrow("cannot enforce Authorization deny");

    const nativeAuth = createMemoryAuthorization();
    await nativeAuth.restrict({
      kind: "deny",
      reason: "Block native write_file",
      scope: {
        action: "tool.call",
        target: { kind: "exact", value: "write_file" },
      },
    });
    await expect(
      checkPolicy(genericDriver, {
        authorization: nativeAuth,
        sessionId: "s-policy-native",
      }),
      "generic capability guard rejects Authorization deny on native tool"
    ).rejects.toThrow("cannot enforce Authorization deny");

    const mcpOnlyAuth = createMemoryAuthorization();
    await mcpOnlyAuth.restrict({
      kind: "deny",
      reason: "Block MCP lookup",
      scope: {
        action: "tool.call",
        constraints: { source: { op: "eq", value: "mcp" } },
        target: { kind: "exact", value: "lookup" },
      },
    });
    await expect(
      checkPolicy(genericDriver, {
        authorization: mcpOnlyAuth,
        sessionId: "s-policy-mcp",
      }),
      "generic capability guard allows MCP-only restrictions"
    ).resolves.toBeUndefined();

    class PrivateReceiverDriver implements HarnessTurnDriver {
      readonly #blockedMode = "full-access";
      readonly capabilities = { interruption: true, steering: false };
      readonly id = "class-driver";
      assertPolicyEnforceable(context: {
        readonly profile: HarnessPermissionProfile;
      }) {
        if (context.profile.runtimeMode === this.#blockedMode) {
          throw new Error("class receiver policy rejected");
        }
      }
      async run() {
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta("ok");
          },
        };
      }
    }
    const classDriver = new PrivateReceiverDriver();
    await expect(
      checkPolicy(classDriver, {
        profile: { ...baseProfile, runtimeMode: "full-access" },
        sessionId: "s-policy-class",
      }),
      "preserves driver receiver when calling assertPolicyEnforceable"
    ).rejects.toThrow("class receiver policy rejected");
    await expect(
      checkPolicy(classDriver, { sessionId: "s-policy-class-ok" }),
      "allows class driver when custom policy passes"
    ).resolves.toBeUndefined();

    const { driver: unlistedDriver } = nativeDriver([], {
      capabilities: {
        enforcesApprovalHook: false,
        interruption: true,
        nativeCodingTools: true,
        steering: false,
      },
      id: "unlisted-native",
    });
    await expect(
      checkPolicy(unlistedDriver, {
        authorization: nativeAuth,
        sessionId: "s-policy-unlisted",
      }),
      "omitted nativeTools fails closed against harness tool restrictions"
    ).rejects.toThrow("cannot enforce Authorization deny");

    const bindingStore = new MemorySessionStore();
    const { sessions: bindingSessions } = await seedSession(
      bindingStore,
      "s-quarantine",
      [
        {
          parts: [
            NativeSessionBindings.buildPart({
              harness: "codex",
              nativeSessionId: "legacy-1",
            }),
          ],
          role: "system",
        },
      ]
    );
    expect(
      await NativeSessionBindings.quarantineUnscoped(bindingStore, {
        harness: "codex",
        reasonId: "handoff-1",
        sessionId: "s-quarantine",
      })
    ).toBe(true);
    expect(
      await NativeSessionBindings.latest(bindingStore, {
        harness: "codex",
        sessionId: "s-quarantine",
      }),
      "quarantined unscoped binding is retired for unscoped lookup too"
    ).toBeUndefined();
    await bindingSessions.appendMessage({
      parts: [
        NativeSessionBindings.buildPart({
          harness: "codex",
          nativeSessionId: "fresh-unscoped",
        }),
      ],
      role: "system",
      sessionId: "s-quarantine",
    });
    expect(
      await NativeSessionBindings.latest(bindingStore, {
        harness: "codex",
        sessionId: "s-quarantine",
      }),
      "fresh unscoped binding written after quarantine is still adopted"
    ).toEqual({ nativeSessionId: "fresh-unscoped" });
    expect(
      await NativeSessionBindings.quarantineUnscoped(bindingStore, {
        harness: "codex",
        reasonId: "handoff-2",
        sessionId: "s-quarantine",
      }),
      "replacement unscoped binding written after earlier tombstone can still be retired"
    ).toBe(true);
    expect(
      await NativeSessionBindings.latest(bindingStore, {
        harness: "codex",
        sessionId: "s-quarantine",
      })
    ).toBeUndefined();

    const { driver: omittedCapDriver } = nativeDriver([], {
      capabilities: { interruption: true, steering: false },
      id: "omitted-cap-driver",
    });
    await expect(
      checkPolicy(omittedCapDriver, {
        hasCallerApprovalHook: true,
        sessionId: "s-policy-omitted",
      }),
      "omitted enforcesApprovalHook fails closed for caller approvalHook"
    ).rejects.toThrow("cannot enforce a caller approvalHook");

    for (const action of ["*", "fs.read", "web.fetch", "mcp.tool"]) {
      const restrictedAuth = createMemoryAuthorization();
      await restrictedAuth.restrict({
        kind: "deny",
        reason: `Block ${action}`,
        scope: { action, target: { kind: "any" } },
      });
      await expect(
        checkPolicy(genericDriver, {
          authorization: restrictedAuth,
          sessionId: `s-policy-${action}`,
        }),
        `generic guard rejects ${action} restriction`
      ).rejects.toThrow(`Block ${action}`);
    }

    const domainCmdAuth = createMemoryAuthorization();
    await domainCmdAuth.restrict({
      kind: "deny",
      reason: "Block domain command",
      scope: { action: "domain.command", target: { kind: "any" } },
    });
    await expect(
      checkPolicy(genericDriver, {
        authorization: domainCmdAuth,
        sessionId: "s-policy-domain-cmd",
      }),
      "unrelated domain.command restriction does not block generic native CLI preflight"
    ).resolves.toBeUndefined();

    const seenMcpRestrictions: {
      action: string;
      target: unknown;
      tool?: string;
    }[] = [];
    const { driver: inspectingDriver } = nativeDriver([], {
      assertPolicyEnforceable: async (ctx) => {
        const affecting = await ctx.restrictionsAffecting([
          { action: "mcp.tool", target: { kind: "any" } },
        ]);
        for (const r of affecting) {
          seenMcpRestrictions.push(r.scope);
        }
      },
      id: "inspecting-driver",
    });
    await checkPolicy(inspectingDriver, {
      attachedHostTools: ["gh__search"],
      profile: {
        allowedTools: [],
        disallowedTools: ["gh__search"],
        maxSteps: 4,
        mode: "attended",
        unresolved: "ask",
      },
      sessionId: "s-policy-mcp-tool",
    });
    expect(
      seenMcpRestrictions,
      "assertDriverEnforceable forwards mcp.tool constraint tool name to driver preflight"
    ).toEqual([
      {
        action: "mcp.tool",
        target: { kind: "exact", value: "gh" },
        tool: "search",
      },
    ]);

    const failedFirstStore = new MemorySessionStore();
    const { driver: failFirstDriver, received: failFirstReceived } =
      nativeDriver(
        [
          async (opts) => {
            await opts.onSessionId?.("native-fail-1");
            throw new Error("first turn exploded");
          },
          () => [textDelta("recovered")],
        ],
        { id: "fail-first-driver" }
      );
    const failFirstSession = createDriverSession(
      driverSettings({
        model: { harness: "fail-first-driver", id: "model" },
        sessionId: "s-fail-first",
        store: failedFirstStore,
      }),
      failFirstDriver
    );
    expect(
      (await failFirstSession.generate("first prompt")).status,
      "first turn errored"
    ).toBe("error");
    await failFirstSession.generate("second prompt");
    expect(
      String(failFirstReceived[1]?.input),
      "second turn receives handoff of failed first turn"
    ).toContain("first prompt");

    const { driver: hangingStartDriver } = nativeDriver([], {
      id: "hang-start",
      run: () => forever(),
    });
    const hangSession = createDriverSession(
      driverSettings({
        model: { harness: "hang-start", id: "model" },
        sessionId: "s-hang-start",
      }),
      hangingStartDriver
    );
    const startAbort = new AbortController();
    const hangStream = hangSession.stream("hi", { signal: startAbort.signal });
    setTimeout(() => startAbort.abort(new Error("cancelled startup")), 15);
    await Array.fromAsync(hangStream);
    expect(
      (await hangStream.message).status,
      "hanging driver.run() startup settles on abort"
    ).toBe("error");
  });
});
