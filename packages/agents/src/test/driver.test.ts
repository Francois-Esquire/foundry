import { createMemoryAuthorization } from "@foundry/agents/authorization";
import {
  assertDriverEnforceable,
  createBuiltinCodingHarness,
  createDriverSession,
  type DriverSessionSettings,
  type HarnessActivity,
  type HarnessActivityEvent,
  type HarnessPermissionProfile,
  type HarnessPermissionRequest,
  type HarnessPermissionResult,
  type HarnessQuestion,
  type HarnessQuestionResult,
  type HarnessToolEvent,
  type HarnessTurnDriver,
  reduceHarnessActivities,
  resolveHarnessApproval,
  SessionExpiredError,
  type StreamPart,
  type TurnLease,
} from "@foundry/agents/harness";
import {
  compact,
  NativeSessionBindings,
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

type RunOptions = Parameters<HarnessTurnDriver["run"]>[0];

type Script = (
  options: RunOptions
) => Promise<readonly StreamPart[]> | readonly StreamPart[];

const done: Script = () => [textDelta("done")];

function nativeDriver(
  scripts: Script[] = [],
  extra: Partial<HarnessTurnDriver> = {}
) {
  const received: RunOptions[] = [];
  const driver: HarnessTurnDriver = {
    capabilities: { interruption: true, steering: false },
    id: "native",
    async run(options) {
      received.push(options);
      const scripted = (scripts.shift() ?? done)(options);
      const parts = Array.isArray(scripted) ? scripted : await scripted;
      return {
        async *[Symbol.asyncIterator]() {
          for (const part of parts) {
            yield part;
          }
        },
      };
    },
    ...extra,
  };
  return { driver, received };
}

function profile(
  overrides: Partial<HarnessPermissionProfile> = {}
): HarnessPermissionProfile {
  return {
    allowedTools: [],
    disallowedTools: [],
    maxSteps: 10,
    mode: "scheduled",
    unresolved: "deny",
    ...overrides,
  };
}

function settings(
  overrides: Partial<DriverSessionSettings> = {}
): DriverSessionSettings {
  return {
    agentId: "coder",
    authorization: createMemoryAuthorization(),
    model: { harness: "native", id: "model" },
    profile: profile(),
    sessionId: "session",
    store: new MemorySessionStore(),
    ...overrides,
  };
}

async function partsOf(store: SessionStore, sessionId: string) {
  return (await store.listMessages(sessionId)).flatMap(
    (message) => message.parts
  );
}

async function activitiesOf(store: SessionStore, sessionId: string) {
  return reduceHarnessActivities(await store.listMessages(sessionId));
}

function bash(
  command: string,
  toolCallId: string,
  overrides: Partial<HarnessPermissionRequest> = {}
): HarnessPermissionRequest {
  return {
    input: { command },
    sessionId: "session",
    signal: new AbortController().signal,
    toolCallId,
    toolName: "Bash",
    ...overrides,
  };
}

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

const forever = () => new Promise<never>(() => undefined);

describe.each(stores)("a native driver session on the %s store", (_, open) => {
  it("records, reopens, answers, stops, and closes native work", async () => {
    const store = await open();
    const authorization = createMemoryAuthorization();
    const toolEvents: HarnessToolEvent[] = [];
    const activityEvents: HarnessActivityEvent[] = [];
    const published: { approvalMode: string; sessionId: string }[] = [];
    const asked: string[] = [];
    const config = settings({
      agentGeneration: 2,
      approve: (pending) => {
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
          })
        );
        decisions.push(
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
    const profileDeny = "Denied by harness profile.";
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
      profileDeny,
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
      if (decision.behavior === "allow") {
        decision.release?.();
      }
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

    await expect(
      reopened.stopActivity?.("tests"),
      "stop completed activity"
    ).rejects.toThrow("Activity does not support stopping");
    await expect(
      reopened.stopActivity?.("review"),
      "stop without stop action"
    ).rejects.toThrow("Activity does not support stopping");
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
    const config = settings({
      approve: (request) => {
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
          return [{ id: "t1", text: "first", type: "text-delta" }];
        },
        async (options) => {
          await new Promise<void>((resolve) => {
            finishSecondTurn = resolve;
          });
          return [
            {
              id: "t2",
              text: options.signal.aborted ? "aborted" : "second",
              type: "text-delta",
            },
          ];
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
    const session = createDriverSession(settings(), driver);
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
        settings(),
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
      settings(),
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
        settings({ sessionId: "a", store }),
        nativeDriver([named]).driver
      ).generate("alpha"),
      createDriverSession(
        settings({ sessionId: "b", store }),
        nativeDriver([named]).driver
      ).generate("beta"),
    ]);
    expect([a.sessionId, b.sessionId], "session ids").toEqual(["a", "b"]);
    const aHistory = JSON.stringify(await store.listMessages("a"));
    const bHistory = JSON.stringify(await store.listMessages("b"));
    expect(aHistory, "a history").toContain("native-a");
    expect(aHistory, "a isolated").not.toContain("native-b");
    expect(bHistory, "b isolated").not.toContain("alpha");
    const generated = createDriverSession(
      settings({ sessionId: "" }),
      nativeDriver().driver
    );
    expect(generated.sessionId, "generated id").not.toBe("");
    expect(
      () =>
        createDriverSession(
          settings({ profile: profile({ maxSteps: 0 }) }),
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

    expect(detachSpy, "detach called once").toHaveBeenCalledOnce();
    expect(closeSpy, "close not called").not.toHaveBeenCalled();

    const activities = reduceHarnessActivities(
      await store.listMessages("s-detach")
    );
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
      {
        capabilities: { detach: true, interruption: true, steering: false },
        id: "leased-driver",
        async run() {
          return {
            async *[Symbol.asyncIterator]() {
              yield textDelta("hello");
            },
          };
        },
      }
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
    const reply = await turnPromise;
    expect(reply.status, "turn complete").toBe("complete");
    expect(activeSessions.size, "lease released after settle").toBe(0);
    expect(releases, "released once").toEqual(["s-driver-lease"]);
  });

  it("recovers from SessionExpiredError before output and refuses retry after partial output", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "s-exp" });
    await sessions.appendMessage({
      parts: [
        {
          harness: "remote",
          nativeSessionId: "stale-native-1",
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "s-exp",
    });

    const attempts: (string | undefined)[] = [];
    const driver: HarnessTurnDriver = {
      capabilities: {
        detach: true,
        interruption: true,
        resume: true,
        steering: false,
      },
      id: "remote",
      async run(options) {
        attempts.push(options.nativeSessionId);
        if (options.nativeSessionId === "stale-native-1") {
          throw new SessionExpiredError("stale-native-1");
        }
        await options.onSessionId("fresh-native-2");
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta(`recovered:${String(options.input)}`);
          },
        };
      },
    };

    const session = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "remote", id: "model" },
        onSessionExpired: ({ nativeSessionId }) =>
          `[reconnected from ${nativeSessionId}] continue`,
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "scheduled",
          unresolved: "deny",
        },
        sessionId: "s-exp",
        store,
      },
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
    const partialSessions = new Sessions({ store: partialStore });
    await partialSessions.createSession({ id: "s-exp-partial" });
    await partialSessions.appendMessage({
      parts: [
        {
          harness: "remote",
          nativeSessionId: "stale-native-partial",
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "s-exp-partial",
    });

    const partialAttempts: (string | undefined)[] = [];
    const partialSession = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "remote", id: "model" },
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "scheduled",
          unresolved: "deny",
        },
        sessionId: "s-exp-partial",
        store: partialStore,
      },
      {
        capabilities: {
          detach: true,
          interruption: true,
          resume: true,
          steering: false,
        },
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
    expect(compacted, "compaction succeeded").not.toBeNull();

    const resumed = createDriverSession(driverSettings, driver);
    await resumed.generate("turn-2");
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
        if (
          decision.behavior === "deny" &&
          decision.deferred === true &&
          decision.interrupt === true
        ) {
          return [];
        }
        return [textDelta("should not continue")];
      },
    ]);

    const session = createDriverSession(
      settings({
        approvalHook: () => ({
          decision: "defer",
          reason: "Waiting for human approval.",
        }),
        onToolEvent: (event) => toolEvents.push(event),
        profile: profile({ mode: "attended", unresolved: "ask" }),
        store,
      }),
      driver
    );

    const turn = session.stream("publish");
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
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "s-composite" });
    await sessions.appendMessage({
      parts: [
        {
          harness: "codex",
          nativeSessionId: "legacy-thread",
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "s-composite",
    });

    const received: {
      input: unknown;
      instance: string;
      nativeSessionId: string | undefined;
    }[] = [];
    const makeDriver = (
      instance: string,
      freshId: string
    ): HarnessTurnDriver => ({
      capabilities: {
        detach: true,
        interruption: true,
        resume: true,
        steering: false,
      },
      id: "codex",
      async run(options) {
        received.push({
          input: options.input,
          instance,
          nativeSessionId: options.nativeSessionId,
        });
        await options.onSessionId(options.nativeSessionId ?? freshId);
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta(`reply-from-${instance}`);
          },
        };
      },
    });

    const baseProfile = {
      allowedTools: [],
      disallowedTools: [],
      maxSteps: 10,
      mode: "scheduled" as const,
      unresolved: "deny" as const,
    };

    const work = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "codex", id: "gpt-5.5", provider: "work-codex" },
        profile: baseProfile,
        providerInstanceId: "work-codex",
        sessionId: "s-composite",
        store,
      },
      makeDriver("work-codex", "work-fresh")
    );
    const workReply1 = await work.generate("work turn 1");
    expect(received[0], "work adopts legacy binding").toEqual({
      input: "work turn 1",
      instance: "work-codex",
      nativeSessionId: "legacy-thread",
    });

    const personal = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "codex", id: "gpt-5.5", provider: "personal-codex" },
        profile: baseProfile,
        providerInstanceId: "personal-codex",
        sessionId: "s-composite",
        store,
      },
      makeDriver("personal-codex", "personal-thread")
    );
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

    const bindings = (await store.listMessages("s-composite"))
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "harness_session");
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

    const driverA: HarnessTurnDriver = {
      capabilities: {
        detach: true,
        interruption: true,
        resume: true,
        steering: false,
      },
      id: "harness-a",
      async run(options) {
        seenA.push({
          input: options.input,
          nativeSessionId: options.nativeSessionId,
        });
        await options.onSessionId(options.nativeSessionId ?? "native-a1");
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta(`A:${seenA.length}`);
          },
        };
      },
    };

    const driverB: HarnessTurnDriver = {
      capabilities: {
        detach: true,
        interruption: true,
        resume: true,
        steering: false,
      },
      id: "harness-b",
      async run(options) {
        seenB.push({
          input: options.input,
          nativeSessionId: options.nativeSessionId,
        });
        await options.onSessionId(options.nativeSessionId ?? "native-b1");
        return {
          async *[Symbol.asyncIterator]() {
            yield {
              input: { command: "rm -rf /" },
              toolCallId: "tc-deny",
              toolName: "bash",
              type: "tool-call" as const,
            };
            yield {
              approvalId: "ap-deny",
              approved: false,
              reason: "Blocked destructive command.",
              toolCall: {
                input: { command: "rm -rf /" },
                toolCallId: "tc-deny",
                toolName: "bash",
                type: "tool-call" as const,
              },
              type: "tool-approval-response" as const,
            };
            yield {
              toolCallId: "tc-deny",
              toolName: "bash",
              type: "tool-output-denied" as const,
            };
            yield textDelta("B:1");
          },
        };
      },
    };

    const baseProfile = {
      allowedTools: [],
      disallowedTools: [],
      maxSteps: 10,
      mode: "scheduled" as const,
      unresolved: "deny" as const,
    };

    const sessionA = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "harness-a", id: "model-a" },
        profile: baseProfile,
        providerInstanceId: "inst-a",
        sessionId: "s-ping-pong",
        store,
      },
      driverA
    );
    const sessionB = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "harness-b", id: "model-b" },
        profile: baseProfile,
        providerInstanceId: "inst-b",
        sessionId: "s-ping-pong",
        store,
      },
      driverB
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
    expect(
      String(seenA[2]?.input),
      "harness A receives delta header"
    ).toContain("Conversation updates since your last turn:");
    expect(
      String(seenA[2]?.input),
      "harness A receives only B's delta"
    ).toContain("User: B turn 1");
    expect(
      String(seenA[2]?.input),
      "harness A receives B's denied tool result and reason"
    ).toContain(
      "[tool_result bash status=denied reason=Blocked destructive command.]"
    );
    expect(String(seenA[2]?.input), "harness A receives B's reply").toContain(
      "B:1"
    );
    expect(
      String(seenA[2]?.input),
      "harness A delta omits already-seen turns"
    ).not.toContain("A turn 1");
    expect(
      String(seenA[2]?.input),
      "harness A delta omits turn 2"
    ).not.toContain("A turn 2");

    await sessionA.generate("A turn 4");
    expect(seenA[3], "consecutive turn after delta has zero preamble").toEqual({
      input: "A turn 4",
      nativeSessionId: "native-a1",
    });
  });

  it("re-seeds full durable history on SessionExpiredError without onSessionExpired and supersedes the expired binding", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "s-expire-full" });
    await sessions.appendMessage({
      parts: [{ text: "initial secret context", type: "text" }],
      role: "user",
      sessionId: "s-expire-full",
    });
    const firstReply = await sessions.appendMessage({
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
      sessionId: "s-expire-full",
    });
    await sessions.appendMessage({
      parts: [
        {
          harness: "remote",
          nativeSessionId: "expired-native-1",
          providerInstanceId: "inst-remote",
          throughMessageId: firstReply.id,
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
    const driver: HarnessTurnDriver = {
      capabilities: {
        detach: true,
        interruption: true,
        resume: true,
        steering: false,
      },
      id: "remote",
      async run(options) {
        attempts.push({
          input: options.input,
          nativeSessionId: options.nativeSessionId,
        });
        if (options.nativeSessionId === "expired-native-1") {
          throw new SessionExpiredError("expired-native-1");
        }
        await options.onSessionId(options.nativeSessionId ?? "fresh-native-2");
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta("recovered-ok");
          },
        };
      },
    };

    const session = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "remote", id: "model" },
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "scheduled",
          unresolved: "deny",
        },
        providerInstanceId: "inst-remote",
        sessionId: "s-expire-full",
        store,
      },
      driver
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
    expect(
      String(attempts[1]?.input),
      "second attempt re-seeded full history including earlier turn"
    ).toContain("User: initial secret context");
    expect(
      String(attempts[1]?.input),
      "second attempt included denied tool result"
    ).toContain("status=denied reason=Denied by policy.");
    expect(
      String(attempts[1]?.input),
      "second attempt included intervening turn"
    ).toContain("User: intervening other harness turn");
    expect(
      String(attempts[1]?.input),
      "second attempt did not double-prepend delta header"
    ).not.toContain("Conversation updates since your last turn:");
    expect(
      String(attempts[1]?.input),
      "second attempt ended with current user input"
    ).toContain("Current user message:\ncontinue now");

    await session.generate("follow up");
    expect(
      attempts[2],
      "next turn resumes superseded fresh native id with zero preamble"
    ).toEqual({
      input: "follow up",
      nativeSessionId: "fresh-native-2",
    });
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
    const driverA: HarnessTurnDriver = {
      capabilities: {
        detach: true,
        interruption: true,
        resume: true,
        steering: false,
      },
      id: "harness-a",
      async run(options) {
        seenA.push({
          input: options.input,
          nativeSessionId: options.nativeSessionId,
        });
        await options.onSessionId(options.nativeSessionId ?? "native-a1");
        if (seenA.length === 1) {
          releaseTurnA();
          await turnAGate;
        }
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta(`A-reply-${seenA.length}`);
          },
        };
      },
    };
    const driverB: HarnessTurnDriver = {
      capabilities: {
        detach: true,
        interruption: true,
        resume: true,
        steering: false,
      },
      id: "harness-b",
      async run(options) {
        await options.onSessionId(options.nativeSessionId ?? "native-b1");
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta("B-concurrent-reply");
          },
        };
      },
    };

    const baseProfile = {
      allowedTools: [],
      disallowedTools: [],
      maxSteps: 10,
      mode: "scheduled" as const,
      unresolved: "deny" as const,
    };

    const sessionA = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "harness-a", id: "model-a" },
        profile: baseProfile,
        providerInstanceId: "inst-a",
        sessionId: "s-concurrent-watermark",
        store,
      },
      driverA
    );
    const sessionB = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "harness-b", id: "model-b" },
        profile: baseProfile,
        providerInstanceId: "inst-b",
        sessionId: "s-concurrent-watermark",
        store,
      },
      driverB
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
    const baseProfile = {
      allowedTools: [],
      disallowedTools: [],
      maxSteps: 10,
      mode: "scheduled" as const,
      unresolved: "deny" as const,
    };

    const preAppendStore = new MemorySessionStore();
    const preAppendSessions = new Sessions({ store: preAppendStore });
    await preAppendSessions.createSession({ id: "s-pre-append" });
    await preAppendSessions.appendMessage({
      parts: [{ text: "seed user", type: "text" }],
      role: "user",
      sessionId: "s-pre-append",
    });
    const seedReply = await preAppendSessions.appendMessage({
      parts: [{ text: "seed assistant", type: "text" }],
      role: "assistant",
      sessionId: "s-pre-append",
    });
    await preAppendSessions.appendMessage({
      parts: [
        {
          harness: "race-driver",
          nativeSessionId: "native-race-1",
          providerInstanceId: "inst-race",
          throughMessageId: seedReply.id,
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "s-pre-append",
    });

    let injectedPreAppend = false;
    const racingStore: SessionStore = {
      commit: (write) => preAppendStore.commit(write),
      getMessage: (id) => preAppendStore.getMessage(id),
      getSession: (id) => preAppendStore.getSession(id),
      listActiveMessages: async (id) => {
        const active = await preAppendStore.listActiveMessages(id);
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
        return active;
      },
      listMessages: (id) => preAppendStore.listMessages(id),
      listMessagesPage: (id, query) =>
        preAppendStore.listMessagesPage(id, query),
    };

    const raceInputs: unknown[] = [];
    const raceDriver: HarnessTurnDriver = {
      capabilities: {
        detach: true,
        interruption: true,
        resume: true,
        steering: false,
      },
      id: "race-driver",
      async run(options) {
        raceInputs.push(options.input);
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta(`race-reply-${raceInputs.length}`);
          },
        };
      },
    };

    const raceSession = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "race-driver", id: "model" },
        profile: baseProfile,
        providerInstanceId: "inst-race",
        sessionId: "s-pre-append",
        store: racingStore,
      },
      raceDriver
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
    const compactSessions = new Sessions({ store: compactStore });
    await compactSessions.createSession({ id: "s-mid-compact" });
    const compactSeen: unknown[] = [];
    let midCompacted = false;
    const compactDriver: HarnessTurnDriver = {
      capabilities: {
        detach: true,
        interruption: true,
        resume: true,
        steering: false,
      },
      id: "compact-race",
      async run(options) {
        compactSeen.push(options.input);
        await options.onSessionId(
          options.nativeSessionId ?? "native-compact-1"
        );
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
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta(`compact-reply-${compactSeen.length}`);
          },
        };
      },
    };
    const compactSession = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "compact-race", id: "model" },
        profile: baseProfile,
        providerInstanceId: "inst-compact",
        sessionId: "s-mid-compact",
        store: compactStore,
      },
      compactDriver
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
    const failWmSessions = new Sessions({ store: failWmStore });
    await failWmSessions.createSession({ id: "s-fail-watermark" });
    await failWmSessions.appendMessage({
      parts: [{ text: "earlier turn", type: "text" }],
      role: "user",
      sessionId: "s-fail-watermark",
    });
    const priorReply = await failWmSessions.appendMessage({
      parts: [{ text: "earlier answer", type: "text" }],
      role: "assistant",
      sessionId: "s-fail-watermark",
    });
    await failWmSessions.appendMessage({
      parts: [
        {
          harness: "wm-driver",
          nativeSessionId: "native-wm-1",
          providerInstanceId: "inst-wm",
          throughMessageId: priorReply.id,
          type: "harness_session",
        },
      ],
      role: "system",
      sessionId: "s-fail-watermark",
    });

    let failWatermarkWrite = true;
    const flakyStore: SessionStore = {
      commit: async (write) => {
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
        await failWmStore.commit(write);
      },
      getMessage: (id) => failWmStore.getMessage(id),
      getSession: (id) => failWmStore.getSession(id),
      listActiveMessages: (id) => failWmStore.listActiveMessages(id),
      listMessages: (id) => failWmStore.listMessages(id),
      listMessagesPage: (id, query) => failWmStore.listMessagesPage(id, query),
    };

    const wmDriver: HarnessTurnDriver = {
      capabilities: {
        detach: true,
        interruption: true,
        resume: true,
        steering: false,
      },
      id: "wm-driver",
      async run() {
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta("durable assistant answer");
          },
        };
      },
    };

    const wmSession = createDriverSession(
      {
        agentId: "coder",
        authorization: createMemoryAuthorization(),
        model: { harness: "wm-driver", id: "model" },
        profile: baseProfile,
        providerInstanceId: "inst-wm",
        sessionId: "s-fail-watermark",
        store: flakyStore,
      },
      wmDriver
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
    const latestBinding = (await failWmStore.listMessages("s-fail-watermark"))
      .flatMap((message) => message.parts)
      .filter((part) => part.type === "harness_session")
      .at(-1);
    expect(
      latestBinding,
      "prior conservative watermark remains intact after watermark write failure"
    ).toEqual({
      harness: "wm-driver",
      nativeSessionId: "native-wm-1",
      providerInstanceId: "inst-wm",
      throughMessageId: priorReply.id,
      type: "harness_session",
    });
  });

  it("enforces driver policy preflight via capabilities and custom hooks preserving receiver", async () => {
    const baseProfile: HarnessPermissionProfile = {
      allowedTools: [],
      disallowedTools: [],
      maxSteps: 4,
      mode: "attended",
      unresolved: "ask",
    };
    const genericDriver: HarnessTurnDriver = {
      capabilities: {
        enforcesApprovalHook: false,
        interruption: true,
        nativeCodingTools: true,
        nativeTools: ["write_file", "terminal"],
        steering: false,
      },
      id: "generic-native",
      async run() {
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta("ok");
          },
        };
      },
    };
    const baseAuth = createMemoryAuthorization();
    await expect(
      assertDriverEnforceable(genericDriver, {
        agentId: "coder",
        authorization: baseAuth,
        hasCallerApprovalHook: true,
        profile: baseProfile,
        sessionId: "s-policy-hook",
      }),
      "generic capability guard rejects caller approvalHook"
    ).rejects.toThrow("cannot enforce a caller approvalHook");

    await expect(
      assertDriverEnforceable(genericDriver, {
        agentId: "coder",
        authorization: baseAuth,
        hasCallerApprovalHook: false,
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
      assertDriverEnforceable(genericDriver, {
        agentId: "coder",
        authorization: nativeAuth,
        hasCallerApprovalHook: false,
        profile: baseProfile,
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
      assertDriverEnforceable(genericDriver, {
        agentId: "coder",
        authorization: mcpOnlyAuth,
        hasCallerApprovalHook: false,
        profile: baseProfile,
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
      assertDriverEnforceable(classDriver, {
        agentId: "coder",
        authorization: baseAuth,
        hasCallerApprovalHook: false,
        profile: { ...baseProfile, runtimeMode: "full-access" },
        sessionId: "s-policy-class",
      }),
      "preserves driver receiver when calling assertPolicyEnforceable"
    ).rejects.toThrow("class receiver policy rejected");
    await expect(
      assertDriverEnforceable(classDriver, {
        agentId: "coder",
        authorization: baseAuth,
        hasCallerApprovalHook: false,
        profile: baseProfile,
        sessionId: "s-policy-class-ok",
      }),
      "allows class driver when custom policy passes"
    ).resolves.toBeUndefined();

    const unlistedDriver: HarnessTurnDriver = {
      capabilities: {
        enforcesApprovalHook: false,
        interruption: true,
        nativeCodingTools: true,
        steering: false,
      },
      id: "unlisted-native",
      async run() {
        return {
          async *[Symbol.asyncIterator]() {
            yield textDelta("ok");
          },
        };
      },
    };
    await expect(
      assertDriverEnforceable(unlistedDriver, {
        agentId: "coder",
        authorization: nativeAuth,
        hasCallerApprovalHook: false,
        profile: baseProfile,
        sessionId: "s-policy-unlisted",
      }),
      "omitted nativeTools fails closed against harness tool restrictions"
    ).rejects.toThrow("cannot enforce Authorization deny");

    const bindingStore = new MemorySessionStore();
    const bindingSessions = new Sessions({ store: bindingStore });
    await bindingSessions.createSession({ id: "s-quarantine" });
    await bindingSessions.appendMessage({
      parts: [
        NativeSessionBindings.buildPart({
          harness: "codex",
          nativeSessionId: "legacy-1",
        }),
      ],
      role: "system",
      sessionId: "s-quarantine",
    });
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
  });
});
