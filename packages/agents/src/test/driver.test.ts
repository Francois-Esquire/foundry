import {
  agentPrincipal,
  agentPrincipalMatcher,
  capabilityToAccessRequest,
  capabilityToScope,
  createMemoryAuthorization,
} from "@foundry/agents/authorization";
import type {
  DriverSessionSettings,
  HarnessActivity,
  HarnessActivityEvent,
  HarnessAuthoritySettings,
  HarnessPermissionProfile,
  HarnessPermissionRequest,
  HarnessPermissionResult,
  HarnessQuestion,
  HarnessQuestionCallback,
  HarnessQuestionResult,
  HarnessToolEvent,
  HarnessTurnDriver,
  StreamPart,
  TurnLease,
} from "@foundry/agents/harness";
import {
  applyHarnessProfile,
  compileHarnessProfile,
  compileHarnessRule,
  createBuiltinCodingHarness,
  createDriverSession,
  createHarnessActivityRecorder,
  createHarnessPermission,
  createHarnessQuestionTool,
  redactHarnessDetail,
  redactHarnessSummary,
  reduceHarnessActivities,
  resolveHarnessApproval,
  SessionExpiredError,
  summarizeHarnessInput,
} from "@foundry/agents/harness";
import { compact, Sessions, toModelMessages } from "@foundry/agents/session";
import type { SessionStore } from "@foundry/agents/store";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { SqliteSessionStore } from "@foundry/agents/store/sqlite";
import { Output, tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createPermissiveAuthorization,
  denyAction,
  grantCapability,
} from "./helpers/authorizer";
import {
  createScriptedMockModel,
  textStreamResult,
  toolCallStreamResult,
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
    for await (const event of turn) {
      events.push(event.type);
    }
    expect((await turn.message).status, "first turn").toBe("complete");
    expect(events, "first turn events").toEqual(
      expect.arrayContaining([
        "harness-tool",
        "harness-activity",
        "tool-approval-request",
      ])
    );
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
    expect(secondDecisions, "remembered grant").toEqual([
      { behavior: "allow" },
    ]);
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
    const { driver } = nativeDriver([blocked, blocked]);
    const session = createDriverSession(config, driver);
    expect(session.activity, "idle before turn").toBe("idle");

    const interrupted = session.generate("wait");
    expect(session.activity, "running during turn").toBe("running");
    expect(() => session.stream("overlap"), "overlap").toThrow(
      "A harness session can run only one turn at a time."
    );
    await vi.waitFor(() => expect(approvals, "asked").toEqual(["Bash"]));
    await session.interrupt();
    expect(await interrupted, "interrupted turn").toMatchObject({
      parts: expect.arrayContaining([
        { message: "Harness turn interrupted.", type: "error" },
      ]),
      status: "error",
    });
    expect(session.activity, "idle after interrupt").toBe("idle");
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

describe("harness questions", () => {
  function questioning(signal?: AbortSignal): Script {
    return async (options) => {
      const result = await options.question({
        questions,
        sessionId: "untrusted",
        signal: signal ?? new AbortController().signal,
        toolCallId: "question-1",
      });
      return [
        textDelta(result.outcome === "answered" ? "continued" : "declined"),
      ];
    };
  }

  function attended(question?: HarnessQuestionCallback) {
    return settings({
      profile: profile({ mode: "attended", unresolved: "ask" }),
      question,
    });
  }

  it("continues with real answers, records only counts, and hides host failures", async () => {
    const asked: string[] = [];
    const config = attended((request) => {
      asked.push(request.sessionId);
      return Promise.resolve({
        answers: { target: ["private-answer"] },
        outcome: "answered",
      });
    });
    const answered = await createDriverSession(
      config,
      nativeDriver([questioning()]).driver
    ).generate("choose");
    expect(answered.parts, "continued").toContainEqual({
      text: "continued",
      type: "text",
    });
    expect(asked, "host session id").toEqual(["session"]);
    expect(await partsOf(config.store, "session"), "outcome").toContainEqual({
      activityId: undefined,
      answerCount: 1,
      harness: "native",
      outcome: "answered",
      questionCount: 1,
      toolCallId: "question-1",
      type: "harness_question",
    });
    const stored = JSON.stringify(await config.store.listMessages("session"));
    for (const secret of [
      "private-answer",
      "private-option",
      questions[0].question,
    ]) {
      expect(stored, `no ${secret}`).not.toContain(secret);
    }

    const failing = attended(() => {
      throw new Error("private-answer private-token");
    });
    const failed = await createDriverSession(
      failing,
      nativeDriver([questioning()]).driver
    ).generate("choose");
    expect(failed, "host failure").toMatchObject({
      parts: expect.arrayContaining([
        { message: "Host question handler failed.", type: "error" },
      ]),
      status: "error",
    });
    expect(
      JSON.stringify(await failing.store.listMessages("session")),
      "failure text not stored"
    ).not.toContain("private-");
  });

  it.each<[string, unknown]>([
    ["no answers", { answers: {}, outcome: "answered" }],
    ["empty answer", { answers: { target: [] }, outcome: "answered" }],
    ["blank answer", { answers: { target: [""] }, outcome: "answered" }],
    [
      "two answers to one choice",
      { answers: { target: ["one", "two"] }, outcome: "answered" },
    ],
    [
      "unknown question",
      { answers: { target: ["one"], unknown: ["two"] }, outcome: "answered" },
    ],
    ["answers not an object", { answers: "one", outcome: "answered" }],
    ["unknown outcome", { outcome: "maybe" }],
    ["decline without reason", { outcome: "declined", reason: "" }],
  ])("never treats %s as answered", async (_, response) => {
    const config = attended(() =>
      Promise.resolve(response as HarnessQuestionResult)
    );
    const result = await createDriverSession(
      config,
      nativeDriver([questioning()]).driver
    ).generate("choose");
    expect(result.status, "turn fails").toBe("error");
    expect(
      await partsOf(config.store, "session"),
      "no answered outcome"
    ).not.toContainEqual(
      expect.objectContaining({ outcome: "answered", type: "harness_question" })
    );
  });

  it("accepts several answers to a multi-select question", async () => {
    const result = await createDriverSession(
      attended(() =>
        Promise.resolve({
          answers: { tags: ["a", "b"] },
          outcome: "answered",
        })
      ),
      nativeDriver([
        async (options) => {
          const reply = await options.question({
            questions: [{ id: "tags", multiSelect: true, question: "Tags?" }],
            sessionId: "session",
            signal: options.signal,
            toolCallId: "multi",
          });
          return [textDelta(reply.outcome)];
        },
      ]).driver
    ).generate("choose");
    expect(result.parts, "answered").toContainEqual({
      text: "answered",
      type: "text",
    });
  });

  it("interrupts an unresponsive host, then keeps idle questions working", async () => {
    let waiting = false;
    let answer: HarnessQuestionCallback = () => {
      waiting = true;
      return forever();
    };
    const config = attended((request) => answer(request));
    let idle: HarnessQuestionCallback | undefined;
    const session = createDriverSession(
      config,
      nativeDriver([
        questioning(),
        (options) => {
          idle = options.question;
          return [textDelta("done")];
        },
      ]).driver
    );
    const pending = session.generate("choose");
    await vi.waitFor(() => expect(waiting, "host waiting").toBe(true));
    await session.interrupt();
    expect((await pending).status, "interrupted").toBe("error");
    expect(
      await partsOf(config.store, "session"),
      "interruption recorded"
    ).toContainEqual(
      expect.objectContaining({
        outcome: "interrupted",
        type: "harness_question",
      })
    );
    answer = () =>
      Promise.resolve({ outcome: "declined", reason: "No answer yet." });
    const turnSignal = new AbortController();
    expect(
      (await session.generate("retry", { signal: turnSignal.signal })).status,
      "next turn"
    ).toBe("complete");
    turnSignal.abort();
    expect(
      await idle?.({
        questions: [{ id: "q", question: "Continue?" }],
        sessionId: "session",
        signal: new AbortController().signal,
        toolCallId: "idle-question",
      }),
      "idle question after turn abort"
    ).toEqual({ outcome: "declined", reason: "No answer yet." });
    await session.close?.();
    await expect(
      idle?.({
        questions: [{ id: "q", question: "Continue?" }],
        sessionId: "session",
        signal: new AbortController().signal,
        toolCallId: "after-close",
      }) ?? Promise.resolve(),
      "question after close"
    ).rejects.toThrow("Harness session closed.");
  });

  it("serves the shared question tool inside the built-in loop", async () => {
    const authorization = createMemoryAuthorization();
    await denyAction(authorization, "tool.call");
    const builtin = (
      model: ReturnType<typeof createScriptedMockModel>,
      tools: Parameters<typeof createBuiltinCodingHarness>[0]["tools"]
    ) =>
      createBuiltinCodingHarness(
        {
          agentId: "coder",
          authorization,
          compaction: { summarizer: { summarize: async () => "summary" } },
          maxSteps: 8,
          model,
          tools,
        },
        { sessionId: "builtin" }
      );
    const ask = () => toolCallStreamResult("ask", "ask_user", { questions });

    const declined = await builtin(
      createScriptedMockModel({ stream: [ask(), textStreamResult("waiting")] }),
      { ask_user: createHarnessQuestionTool({ sessionId: "builtin" }) }
    ).generate("choose");
    expect(declined.parts, "decline without handler").toContainEqual({
      output: {
        outcome: "declined",
        reason: "No host question handler is configured.",
      },
      toolCallId: "ask",
      type: "tool_result",
    });

    const answered = await builtin(
      createScriptedMockModel({
        stream: [ask(), textStreamResult("continued")],
      }),
      {
        ask_user: createHarnessQuestionTool({
          question: () =>
            Promise.resolve({
              answers: { target: ["selected"] },
              outcome: "answered",
            }),
          sessionId: "builtin",
        }),
      }
    ).generate("choose");
    expect(answered.parts, "trusted tool answered past deny").toEqual(
      expect.arrayContaining([
        {
          output: { answers: { target: ["selected"] }, outcome: "answered" },
          toolCallId: "ask",
          type: "tool_result",
        },
        { text: "continued", type: "text" },
      ])
    );

    const executed: string[] = [];
    await builtin(
      createScriptedMockModel({
        stream: [
          toolCallStreamResult("fake", "ask_user", {}),
          textStreamResult("denied"),
        ],
      }),
      {
        ask_user: tool({
          execute: () => {
            executed.push("ran");
            return Promise.resolve("should not run");
          },
          inputSchema: z.object({}),
        }),
      }
    ).generate("choose");
    expect(executed, "ordinary tool of same name denied").toEqual([]);

    let waiting = false;
    const stuck = builtin(createScriptedMockModel({ stream: [ask()] }), {
      ask_user: createHarnessQuestionTool({
        question: () => {
          waiting = true;
          return forever();
        },
        sessionId: "builtin",
      }),
    });
    const turn = stuck.generate("choose");
    await vi.waitFor(() => expect(waiting, "host waiting").toBe(true));
    await stuck.interrupt();
    expect(await turn, "interrupted").toMatchObject({ status: "error" });
    expect((await turn).parts, "never answered").not.toContainEqual(
      expect.objectContaining({
        output: expect.objectContaining({ outcome: "answered" }),
      })
    );
  });

  it.each([
    ["native-child", "native-child"],
    [42, undefined],
    [undefined, undefined],
  ])(
    "forwards only a string activity context (%s)",
    async (given, expected) => {
      const seen: (string | undefined)[] = [];
      const shared = createHarnessQuestionTool({
        question: (request) => {
          seen.push(request.activityId);
          return Promise.resolve({ outcome: "declined", reason: "No answer" });
        },
        sessionId: "session",
      });
      await shared.execute?.(
        { questions },
        { context: { activityId: given }, messages: [], toolCallId: "ask" }
      );
      expect(seen, "activity id").toEqual([expected]);
    }
  );
});

describe("harness activity", () => {
  const task: HarnessActivity = {
    id: "task",
    kind: "task",
    lifetime: "session",
    status: "running",
    title: "Work",
  };

  async function recorderFor(store: SessionStore, sessionId = "session") {
    if (!(await store.getSession(sessionId))) {
      await new Sessions({ store }).createSession({ id: sessionId });
    }
    return createHarnessActivityRecorder({
      agentId: "coder",
      harness: "native",
      sessionId,
      store,
    });
  }

  it("serializes concurrent recorders for the same native session", async () => {
    const store = new MemorySessionStore();
    const first = await recorderFor(store);
    const second = await recorderFor(store);
    await Promise.all([first(task), second({ ...task, status: "complete" })]);
    expect(
      (await partsOf(store, "session")).filter(
        (part) => part.type === "harness_activity"
      ),
      "both recorded"
    ).toHaveLength(2);
    expect(await activitiesOf(store, "session"), "latest wins").toEqual([
      expect.objectContaining({ revision: 2, status: "complete" }),
    ]);
    expect(
      reduceHarnessActivities(
        [...(await store.listMessages("session"))].reverse()
      ),
      "order independent"
    ).toEqual([expect.objectContaining({ revision: 2 })]);
  });

  it("preserves external completion during close and refuses stale loss and stale stops", async () => {
    const store = new MemorySessionStore();
    const stops: string[] = [];
    const session = createDriverSession(
      settings({ store }),
      nativeDriver(
        [
          async (options) => {
            await options.onActivity(task);
            await options.onActivity({
              ...task,
              actions: ["stop"],
              id: "stoppable",
            });
            return [textDelta("done")];
          },
        ],
        {
          stopActivity: (id) => {
            stops.push(id);
            return Promise.resolve();
          },
        }
      ).driver
    );
    await session.generate("first");
    const record = await recorderFor(store);
    await session.stopActivity?.("stoppable");
    await record({ ...task, status: "complete" });
    await record({
      ...task,
      actions: ["stop"],
      id: "stoppable",
      status: "complete",
    });
    await expect(
      session.stopActivity?.("stoppable"),
      "canonical state checked"
    ).rejects.toThrow("Activity does not support stopping");
    await expect(
      session.stopActivity?.("missing"),
      "unknown activity"
    ).rejects.toThrow("Activity does not support stopping");
    expect(stops, "native stops").toEqual(["stoppable"]);
    await session.close?.();
    await record({ ...task, status: "unknown" });
    expect(
      (await activitiesOf(store, "session")).find(
        (event) => event.id === "task"
      ),
      "completion kept"
    ).toMatchObject({ revision: 2, status: "complete" });
  });

  it.each([undefined, "native-child"])(
    "attributes nested native work to the host activity (%s)",
    async (nativeId) => {
      const store = new MemorySessionStore();
      const requests: (string | undefined)[] = [];
      const session = createDriverSession(
        settings({
          onApprovalRequest: (request) => {
            requests.push(request.activityId);
          },
          parentActivityId: "managed-child",
          profile: profile({ unresolved: "ask" }),
          question: (request) => {
            requests.push(request.activityId);
            return Promise.resolve({ outcome: "declined", reason: "No" });
          },
          store,
        }),
        nativeDriver([
          async (options) => {
            await options.onActivity({ ...task, id: "native-task" });
            await options.onActivity({
              ...task,
              id: "own-parent",
              parentId: "native-task",
            });
            await options.permission(
              bash("ls", "tool", {
                activityId: nativeId,
                signal: options.signal,
              })
            );
            await options.question({
              activityId: nativeId,
              questions: [{ id: "q", question: "Continue?" }],
              sessionId: "session",
              signal: options.signal,
              toolCallId: "question",
            });
            return [textDelta("done")];
          },
        ]).driver
      );
      await session.generate("first");
      const expected = nativeId ?? "managed-child";
      expect(requests, "requests attributed").toEqual([expected, expected]);
      expect(
        (await activitiesOf(store, "session")).map((event) => event.parentId),
        "parents"
      ).toEqual(["managed-child", "native-task"]);
      const attributed = (await partsOf(store, "session")).filter(
        (part) =>
          part.type === "tool_approval_request" ||
          part.type === "harness_question"
      );
      expect(attributed, "parts recorded").toHaveLength(3);
      expect(
        attributed.map((part) => part.activityId),
        "parts attributed"
      ).toEqual([expected, expected, expected]);
    }
  );

  it("never makes the host delegation root its own parent when closing loaded history", async () => {
    const store = new MemorySessionStore();
    await (await recorderFor(store, "child-session"))({
      ...task,
      id: "managed-child",
      kind: "subagent",
    });
    const session = createDriverSession(
      settings({
        parentActivityId: "managed-child",
        sessionId: "child-session",
        store,
      }),
      nativeDriver().driver
    );
    await session.generate("first");
    await session.close?.();
    const [root] = await activitiesOf(store, "child-session");
    expect(root?.status, "lost").toBe("unknown");
    expect(root?.parentId, "no self parent").toBeUndefined();
  });

  it("lets schedules run again after they finish", async () => {
    const store = new MemorySessionStore();
    const record = await recorderFor(store);
    const schedule: HarnessActivity = { ...task, kind: "schedule" };
    await record(schedule);
    await record({ ...schedule, status: "failed" });
    expect(await record(schedule), "rerun recorded").toMatchObject({
      revision: 3,
      status: "running",
    });
    expect(
      await record({ ...task, id: "one-shot", status: "cancelled" }),
      "new one-shot"
    ).toMatchObject({ revision: 1 });
    expect(
      await record({ ...task, id: "one-shot", status: "waiting" }),
      "late one-shot progress"
    ).toBeUndefined();
    const orphan = createHarnessActivityRecorder({
      agentId: "coder",
      harness: "native",
      sessionId: "missing",
      store,
    });
    await expect(orphan(task), "unknown session").rejects.toThrow(
      "unknown session"
    );
    await new Sessions({ store }).createSession({ id: "missing" });
    expect(await orphan(task), "next write after failure").toMatchObject({
      revision: 1,
    });
  });
});

describe("harness permission", () => {
  async function authority(
    mode: "scheduled" | "attended" = "scheduled",
    overrides: Partial<HarnessAuthoritySettings> = {}
  ) {
    const authorization = createMemoryAuthorization();
    const store = new MemorySessionStore();
    await new Sessions({ store }).createSession({ id: "session" });
    const config: HarnessAuthoritySettings = {
      agentGeneration: 2,
      agentId: "coder",
      authorization,
      profile: profile({ mode, unresolved: "ask" }),
      store,
      ...overrides,
    };
    return { authorization, config, store };
  }

  const secret = () => bash("echo API_KEY=private-value", "call-1");

  it("awaits deferred request publication before returning the denial", async () => {
    let publish!: () => void;
    let published = false;
    const { config } = await authority("scheduled", {
      onApprovalRequest: () =>
        new Promise<void>((resolve) => {
          published = true;
          publish = resolve;
        }),
    });
    let finished = false;
    const pending = createHarnessPermission(config)(secret()).then((result) => {
      finished = true;
      return result;
    });
    await vi.waitFor(() => expect(published, "published").toBe(true));
    expect(finished, "waits for publication").toBe(false);
    publish();
    expect(await pending, "denied").toMatchObject({ behavior: "deny" });
  });

  it("asks an attended approver live, remembers its answers, and cancels abandoned asks", async () => {
    const answers: unknown[] = [];
    const published: string[] = [];
    let respond: (request: { title?: string }) => Promise<{
      approved: boolean;
      lifetime?: "session" | "persistent" | "once";
      reason?: string;
    }> = () => Promise.resolve({ approved: true, lifetime: "session" });
    const { authorization, config, store } = await authority("attended", {
      approve: (request) => {
        answers.push({
          input: request.input,
          inputSummary: request.inputSummary,
          title: request.title,
        });
        return respond(request);
      },
      onApprovalRequest: (request) => {
        published.push(JSON.stringify(request));
      },
    });
    const permission = createHarnessPermission(config);
    expect(
      await permission({ ...secret(), title: "Run token=private-title" }),
      "approved for session"
    ).toEqual({ behavior: "allow" });
    expect(answers, "exact input to approver only").toEqual([
      {
        input: { command: "echo API_KEY=private-value" },
        inputSummary: "fields: command",
        title: "Run token=[redacted]",
      },
    ]);
    expect(
      await createHarnessPermission(config)(bash("echo again", "call-2")),
      "session grant remembered"
    ).toEqual({ behavior: "allow" });
    expect(answers, "no second ask").toHaveLength(1);
    expect(
      (await authorization.listGrants({ state: "active" })).some(
        (grant) =>
          grant.sessionId === "session" &&
          grant.issuanceKey?.endsWith(":session")
      ),
      "session-scoped grant"
    ).toBe(true);

    const other = await authority("attended", {
      approve: (request) => respond(request),
    });
    respond = () => Promise.resolve({ approved: false, reason: "Not now." });
    expect(
      await createHarnessPermission(other.config)(bash("ls", "call-3")),
      "denied with reason"
    ).toEqual({ behavior: "deny", message: "Not now." });
    respond = () => Promise.resolve({ approved: false });
    expect(
      await createHarnessPermission(other.config)(bash("ls", "call-4")),
      "denied without reason"
    ).toEqual({ behavior: "deny", message: "Denied by approver." });
    respond = () => Promise.resolve({ approved: true });
    expect(
      await createHarnessPermission(other.config)(bash("ls", "call-5")),
      "approved once"
    ).toEqual({ behavior: "allow" });
    expect(
      (await partsOf(other.store, "session"))
        .filter((part) => part.type === "tool_approval_response")
        .map((part) => part.type === "tool_approval_response" && part.approved),
      "responses recorded"
    ).toEqual([false, false, true]);

    respond = () => Promise.reject(new Error("approver crashed"));
    await expect(
      createHarnessPermission(other.config)(bash("ls", "call-6")),
      "approver failure"
    ).rejects.toThrow("approver crashed");

    let asked = false;
    respond = () => {
      asked = true;
      return forever();
    };
    const controller = new AbortController();
    const abandoned = createHarnessPermission(other.config)(
      bash("ls", "call-7", { signal: controller.signal })
    );
    const rejected = expect(abandoned, "abandoned").rejects.toThrow(
      "interrupted"
    );
    await vi.waitFor(() => expect(asked, "asked").toBe(true));
    controller.abort(new Error("interrupted"));
    await rejected;
    expect(
      (await other.authorization.listGrants({ state: "revoked" })).length,
      "pending grants revoked"
    ).toBe(2);
    expect(
      await other.authorization.check(
        capabilityToAccessRequest({
          agentGeneration: 2,
          agentId: "coder",
          capability: { kind: "tool.call", source: "harness", tool: "Bash" },
          invocationId: "next",
        })
      ),
      "never granted"
    ).toMatchObject({ kind: "ask" });
    expect(published.join(), "nothing sensitive published").not.toContain(
      "private-"
    );
    expect(
      JSON.stringify(await store.listMessages("session")),
      "nothing sensitive stored"
    ).not.toContain("private-");
    const preAborted = new AbortController();
    preAborted.abort(new Error("already gone"));
    await expect(
      permission(bash("ls", "call-8", { signal: preAborted.signal })),
      "aborted before check"
    ).rejects.toThrow("already gone");
  });

  it("keeps explicit policy denials ahead of profiles and grants", async () => {
    const asked: string[] = [];
    const { authorization, config } = await authority("attended", {
      approve: (request) => {
        asked.push(request.toolName);
        return Promise.resolve({ approved: true });
      },
    });
    await grantCapability(
      authorization,
      "coder",
      { kind: "tool.call", source: "harness", tool: "Bash" },
      { agentGeneration: 2 }
    );
    config.profile = profile({
      allowedTools: ["Bash"],
      disallowedTools: ["Bash(git push*)"],
      mode: "attended",
      unresolved: "ask",
    });
    expect(
      await createHarnessPermission(config)(
        bash("git push https://example.test/repo", "push")
      ),
      "static deny over grant"
    ).toEqual({ behavior: "deny", message: "Denied by harness profile." });
    await denyAction(authorization, "tool.call", "Denied by policy.");
    expect(
      await createHarnessPermission(config)(bash("bun test", "test")),
      "policy deny over static allow"
    ).toEqual({ behavior: "deny", message: "Denied by policy." });
    expect(asked, "never asked").toEqual([]);
  });

  it("records one of two answers given at once, the first", async () => {
    const { authorization, config, store } = await authority();
    await createHarnessPermission(config)(secret());
    const part = (await partsOf(store, "session")).find(
      (value) => value.type === "tool_approval_request"
    );
    if (part?.type !== "tool_approval_request") {
      throw new Error("No approval request recorded.");
    }
    const answered = await Promise.allSettled([
      resolveHarnessApproval(config, "session", part.approvalId, {
        approved: false,
        lifetime: "persistent",
      }),
      resolveHarnessApproval(config, "session", part.approvalId, {
        approved: true,
        lifetime: "persistent",
      }),
    ]);
    expect(
      answered.map((outcome) => outcome.status),
      "first wins"
    ).toEqual(["fulfilled", "rejected"]);
    expect(
      (await partsOf(store, "session")).filter(
        (value) => value.type === "tool_approval_response"
      ),
      "one response"
    ).toMatchObject([{ approved: false, scope: "always" }]);
    expect(
      await authorization.check(
        capabilityToAccessRequest({
          agentGeneration: 2,
          agentId: "coder",
          capability: part.capability,
          invocationId: "later",
        })
      ),
      "no grant"
    ).toMatchObject({ kind: "ask" });
  });

  it("resolves approvals without their recorded request and refuses foreign ones", async () => {
    const { authorization, config } = await authority();
    await createHarnessPermission(config)(secret());
    const [pending] = await authorization.listGrants({ state: "pending" });
    if (!pending) {
      throw new Error("No pending grant.");
    }
    await new Sessions({ store: config.store }).createSession({ id: "other" });
    await resolveHarnessApproval(config, "other", pending.id, {
      approved: true,
      lifetime: "session",
    });
    expect(
      await createHarnessPermission(config)(bash("ls", "after")),
      "session grant from attributes"
    ).toEqual({ behavior: "allow" });

    await createHarnessPermission(config)({
      ...bash("ls", "mcp"),
      source: "mcp",
      toolName: "search",
    });
    const [foreign] = await authorization.listGrants({ state: "pending" });
    await expect(
      resolveHarnessApproval(config, "session", foreign?.id ?? "", {
        approved: true,
        lifetime: "persistent",
      }),
      "non-harness capability"
    ).rejects.toThrow("does not belong");
    await expect(
      resolveHarnessApproval(config, "session", "missing", {
        approved: true,
        lifetime: "persistent",
      }),
      "unknown approval"
    ).rejects.toThrow("does not belong");
    const external = await authorization.request({
      holder: agentPrincipalMatcher("coder", 2),
      invocationId: "external",
      requestedBy: agentPrincipal("coder", 2),
      scope: capabilityToScope({
        kind: "tool.call",
        source: "harness",
        tool: "Grep",
      }),
    });
    await resolveHarnessApproval(config, "other", external.id, {
      approved: true,
      lifetime: "persistent",
    });
    expect(
      await createHarnessPermission(config)({
        ...bash("ls", "grep"),
        input: { pattern: "x" },
        toolName: "grep",
      }),
      "capability from grant scope"
    ).toEqual({ behavior: "allow" });
    const shared = await createPermissiveAuthorization({
      actions: ["tool.call"],
    });
    const [anyone] = await shared.listGrants({ state: "active" });
    await expect(
      resolveHarnessApproval(
        { ...config, authorization: shared },
        "session",
        anyone?.id ?? "",
        { approved: true, lifetime: "persistent" }
      ),
      "grant held by anyone"
    ).rejects.toThrow("does not belong");
    const broken = await authority("scheduled", {
      profile: profile({ allowedTools: ["Bash(ls"], unresolved: "ask" }),
    });
    const permission = createHarnessPermission(broken.config);
    for (const attempt of ["first", "retry"]) {
      await expect(
        permission(bash("ls", attempt)),
        `invalid profile ${attempt}`
      ).rejects.toThrow("Invalid harness permission rule");
    }
    await expect(
      resolveHarnessApproval(
        { ...config, agentGeneration: undefined },
        "session",
        pending.id,
        { approved: true, lifetime: "persistent" }
      ),
      "unversioned agent"
    ).rejects.toThrow("does not belong");
    await expect(
      resolveHarnessApproval(
        { ...config, agentId: "someone" },
        "session",
        pending.id,
        { approved: true, lifetime: "persistent" }
      ),
      "other agent"
    ).rejects.toThrow("does not belong");
  });

  it("denies unresolved requests outright when the profile says deny", async () => {
    const { authorization, config } = await authority("attended", {
      approve: () => Promise.resolve({ approved: true }),
      profile: profile({ mode: "attended", unresolved: "deny" }),
    });
    expect(
      await createHarnessPermission(config)(secret()),
      "deferred instead of asked"
    ).toMatchObject({ behavior: "deny" });
    expect(
      await authorization.listGrants({ state: "pending" }),
      "recorded for a future run"
    ).toHaveLength(1);
  });

  it("compiles and reconciles profile rules", async () => {
    expect(
      [
        "Read",
        "Bash(bun test:*)",
        "Bash(git push*)",
        "Bash(git  *)",
        "Bash(ls -la)",
      ].map(compileHarnessRule),
      "rules"
    ).toEqual([
      { action: "tool.call", target: { kind: "exact", value: "read" } },
      {
        action: "tool.call",
        constraints: { command: { op: "commandPrefix", value: "bun test" } },
        target: { kind: "exact", value: "bash" },
      },
      {
        action: "tool.call",
        constraints: { command: { op: "commandPrefix", value: "git push" } },
        target: { kind: "exact", value: "bash" },
      },
      {
        action: "tool.call",
        constraints: { command: { op: "commandPrefix", value: "git" } },
        target: { kind: "exact", value: "bash" },
      },
      {
        action: "tool.call",
        constraints: { command: { op: "eq", value: "ls -la" } },
        target: { kind: "exact", value: "bash" },
      },
    ]);
    expect(() => compileHarnessRule("Bash(ls"), "unclosed").toThrow(
      "Invalid harness permission rule"
    );
    expect(() => compileHarnessRule("Bash(a*b*)"), "inner wildcard").toThrow(
      "only a trailing wildcard"
    );
    const compiled = compileHarnessProfile(
      profile({ allowedTools: ["Read"], disallowedTools: ["Write"] }),
      { agentId: "coder", sessionId: "session" }
    );
    expect(compiled.grants, "grant").toMatchObject([
      {
        issuanceKey: "harness-profile:session:coder::allow:0:Read",
        reason: 'Allowed by harness profile rule "Read".',
        sessionId: "session",
      },
    ]);
    expect(compiled.restrictions, "restriction").toMatchObject([
      { kind: "deny", reason: "Denied by harness profile." },
    ]);

    const authorization = createMemoryAuthorization();
    const options = { agentGeneration: 1, agentId: "coder", sessionId: "s" };
    const first = await applyHarnessProfile(
      authorization,
      profile({ allowedTools: ["Read", "Grep"], disallowedTools: ["Write"] }),
      options
    );
    await applyHarnessProfile(
      authorization,
      profile({ allowedTools: ["Read", "Grep"], disallowedTools: ["Write"] }),
      options
    );
    expect(
      (await authorization.listRestrictions()).map((item) => item.id),
      "restrictions applied once"
    ).toEqual(first.restrictionIds);
    expect(
      await authorization.listGrants({ sessionId: "s", state: "active" }),
      "grants applied once"
    ).toHaveLength(2);
    const second = await applyHarnessProfile(
      authorization,
      profile({ allowedTools: ["Read"], disallowedTools: ["Bash"] }),
      options
    );
    expect(
      (await authorization.listRestrictions()).map((item) => item.id),
      "old restriction lifted"
    ).toEqual(second.restrictionIds);
    expect(
      (await authorization.listGrants({ sessionId: "s", state: "active" })).map(
        (grant) => grant.issuanceKey
      ),
      "old grant revoked"
    ).toEqual(["harness-profile:s:coder:1:allow:0:Read"]);
    await applyHarnessProfile(
      authorization,
      profile({ allowedTools: ["Read"] }),
      { ...options, includeGrants: false }
    );
    expect(
      await authorization.listGrants({ sessionId: "s", state: "active" }),
      "grants withdrawn"
    ).toEqual([]);
    await denyAction(authorization, "tool.call");
    await applyHarnessProfile(
      authorization,
      profile({ allowedTools: ["Read"] }),
      options
    );
    expect(
      await authorization.listGrants({ sessionId: "s", state: "active" }),
      "grant refused under deny"
    ).toEqual([]);

    const skipped = await authority("scheduled", {
      profile: profile({ allowedTools: ["Bash"], unresolved: "ask" }),
      skipProfileGrants: true,
    });
    expect(
      await createHarnessPermission(skipped.config)(bash("ls", "skip")),
      "profile grants skipped"
    ).toMatchObject({ behavior: "deny" });
  });

  it.each<[string, unknown, string]>([
    ["string", "secret", "[string: 6 characters]"],
    ["null", null, "[null]"],
    ["number", 7, "[number]"],
    ["array", ["a", "b"], "[array: 2 items]"],
    [
      "object",
      { command: "secret", token: "secret" },
      "fields: command, token",
    ],
  ])("summarizes %s input without values", (_, input, summary) => {
    expect(summarizeHarnessInput(input), "summary").toBe(summary);
  });

  it("redacts secrets in summaries and previews", () => {
    const command = `echo ${"x".repeat(300)}; token=private-value; rm -rf /workspace`;
    expect(redactHarnessSummary(command), "default limit").toHaveLength(240);
    const preview = redactHarnessSummary(command, Number.POSITIVE_INFINITY);
    expect(preview, "Infinity keeps tail").toContain("; rm -rf /workspace");
    expect(preview, "assignment").toContain("token=[redacted]");
    expect(redactHarnessSummary("abcdef", 3), "custom limit").toBe("abc");
    for (const limit of [0, Number.NaN, 1.5]) {
      expect(() => redactHarnessSummary("value", limit), `${limit}`).toThrow(
        "positive"
      );
    }
    const json = redactHarnessSummary(
      JSON.stringify({
        authorization: "Bearer private-bearer",
        command:
          "curl -H 'Authorization: Bearer private-header' https://user:private-url@example.test",
        password: 'private-"password',
        token: "private-token",
      }),
      Number.POSITIVE_INFINITY
    );
    expect(json, "quoted key kept").toContain('token":');
    expect(json, "redacted").toContain("[redacted]");
    expect(json, "no secrets").not.toContain("private-");

    const shellSecrets = redactHarnessSummary(
      [
        "OPENAI_API_KEY=sk-proj-secret123",
        "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/secret",
        "GITHUB_TOKEN=ghp_secret456",
        "DB_PASSWORD=hunter2",
        "GOOGLE_APPLICATION_CREDENTIALS=/tmp/secret-creds.json",
        "PWD=/workspace",
        "monkey=banana",
        "deploy --token tok-space-secret --password 'pass space secret'",
        '-H "Authorization: Bearer bearer-header-secret"',
        "-H 'Authorization: Basic basic-header-secret'",
      ].join(" "),
      Number.POSITIVE_INFINITY
    );
    for (const leaked of [
      "sk-proj-secret123",
      "wJalrXUtnFEMI/secret",
      "ghp_secret456",
      "hunter2",
      "/tmp/secret-creds.json",
      "tok-space-secret",
      "pass space secret",
      "bearer-header-secret",
      "basic-header-secret",
    ]) {
      expect(shellSecrets, `redacts ${leaked}`).not.toContain(leaked);
    }
    expect(shellSecrets, "keeps PWD").toContain("PWD=/workspace");
    expect(shellSecrets, "keeps unrelated monkey assignment").toContain(
      "monkey=banana"
    );
  });

  it.each<readonly [string, string, string]>([
    [
      "quoted authorization header",
      '-H "Authorization: Bearer bearer-header-secret"',
      '-H "Authorization: [redacted]"',
    ],
    [
      "quoted proxy authorization header",
      "-H 'Proxy-Authorization: Basic cHJveHk6c2VjcmV0'",
      "-H 'Proxy-Authorization: [redacted]'",
    ],
    [
      "unquoted authorization header",
      "Authorization: Bearer tok-unquoted-123",
      "Authorization: [redacted]",
    ],
    [
      "standalone bearer scheme",
      "use Bearer standalone-bearer-token for api",
      "use Bearer [redacted] for api",
    ],
    [
      "quoted cookie header",
      "-H 'Cookie: a=1; b=2'",
      "-H 'Cookie: [redacted]'",
    ],
    [
      "quoted set-cookie header",
      '-H "Set-Cookie: sid=secret-val; Path=/; HttpOnly"',
      '-H "Set-Cookie: [redacted]"',
    ],
    ["unquoted cookie header", "Cookie: sid=abc", "Cookie: [redacted]"],
    [
      "unquoted multi-pair cookie header",
      "Cookie: a=1; b=secret-2\nHost: example.com",
      "Cookie: [redacted]\nHost: example.com",
    ],
    [
      "unquoted set-cookie header with attributes",
      "Set-Cookie: sid=abc; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/; HttpOnly; Secure",
      "Set-Cookie: [redacted]",
    ],
    [
      "curl --cookie quoted string",
      'curl --cookie "sid=abc" https://example.com',
      "curl --cookie [redacted] https://example.com",
    ],
    [
      "curl --cookie equals string",
      "curl --cookie='a=1; b=2' https://example.com",
      "curl --cookie=[redacted] https://example.com",
    ],
    [
      "curl -b unquoted string",
      "curl -b sid=abc https://example.com",
      "curl -b [redacted] https://example.com",
    ],
    [
      "curl -b quoted multi-cookie string",
      'curl -b "a=1; b=2" https://example.com',
      "curl -b [redacted] https://example.com",
    ],
    [
      "curl -b cookie file path preserved",
      "curl -b /tmp/cookies.txt https://example.com",
      "curl -b /tmp/cookies.txt https://example.com",
    ],
    [
      "curl --cookie file path preserved",
      "curl --cookie ./cookies.jar https://example.com",
      "curl --cookie ./cookies.jar https://example.com",
    ],
    [
      "git checkout -b branch preserved",
      "git checkout -b feat/new-branch",
      "git checkout -b feat/new-branch",
    ],
    [
      "postgres URL user and password",
      "psql postgres://app:secret@db/prod",
      "psql postgres://[redacted]@db/prod",
    ],
    [
      "mysql URL user and password",
      "mysql://root:s3cr3t@127.0.0.1:3306/app",
      "mysql://[redacted]@127.0.0.1:3306/app",
    ],
    [
      "redis URL password-only empty user",
      "redis://:pw@host:6379/0",
      "redis://[redacted]@host:6379/0",
    ],
    [
      "amqp URL credentials",
      "amqp://guest:rabbitpw@broker.internal/vhost",
      "amqp://[redacted]@broker.internal/vhost",
    ],
    [
      "https URL token-only userinfo",
      "git clone https://ghp_xxx@github.com/org/repo",
      "git clone https://[redacted]@github.com/org/repo",
    ],
    [
      "URL password containing @",
      "https://user:pa@ss@example.com/api",
      "https://[redacted]@example.com/api",
    ],
    [
      "URL password containing multiple @ before query",
      "https://user:p@a@s@example.com?owner=dev@example.com",
      "https://[redacted]@example.com?owner=dev@example.com",
    ],
    [
      "plain URL with @ in path preserved",
      "https://example.com/@scope/pkg",
      "https://example.com/@scope/pkg",
    ],
    [
      "plain URL with @ in query preserved",
      "https://example.com/users?email=ops@example.com",
      "https://example.com/users?email=ops@example.com",
    ],
    [
      "scp-style git URL without scheme preserved",
      "git clone git@github.com:org/repo.git",
      "git clone git@github.com:org/repo.git",
    ],
    [
      "user password flag",
      "curl -u admin:supersecret https://example.com",
      "curl -u [redacted] https://example.com",
    ],
    [
      "secret flag",
      "deploy --token tok-flag-secret --password 'pass space secret'",
      "deploy --token [redacted] --password [redacted]",
    ],
    [
      "secret environment assignment",
      "OPENAI_API_KEY=sk-proj-secret123 GITHUB_TOKEN=ghp_secret456",
      "OPENAI_API_KEY=[redacted] GITHUB_TOKEN=[redacted]",
    ],
    [
      "secret flag value after an empty quoted fragment",
      'deploy --password ""TOPSECRET --region us-east-1',
      "deploy --password [redacted] --region us-east-1",
    ],
    [
      "secret flag value built from adjacent quoted fragments",
      "deploy --token 'tok'\"en\"tail next",
      "deploy --token [redacted] next",
    ],
    [
      "secret assignment value after an empty quoted fragment",
      "API_TOKEN=''abc123 run; echo done",
      "API_TOKEN=[redacted] run; echo done",
    ],
    [
      "unterminated double-quoted secret assignment",
      'export API_KEY="sk-live-123',
      "export API_KEY=[redacted]",
    ],
    [
      "unterminated double-quoted secret with spaces",
      'export API_KEY="sk-live with spaces',
      "export API_KEY=[redacted]",
    ],
    [
      "unterminated single-quoted secret assignment",
      "api_key='sk-unterminated",
      "api_key=[redacted]",
    ],
    [
      "backtick secret assignment with trailing fragment",
      "token=`cat f`x next",
      "token=[redacted] next",
    ],
    [
      "mid-word unterminated quote in secret assignment",
      'TOKEN=abc"def',
      "TOKEN=[redacted]",
    ],
    [
      "curl -u with adjacent quoted and unquoted fragments",
      'curl -u "admin:"password123 https://example.com',
      "curl -u [redacted] https://example.com",
    ],
    [
      "curl -u with colon outside quotes",
      'curl -u "admin":password123 https://example.com',
      "curl -u [redacted] https://example.com",
    ],
    [
      "curl --cookie with adjacent quoted and unquoted fragments",
      'curl --cookie "sid="sessionToken123 https://example.com',
      "curl --cookie [redacted] https://example.com",
    ],
    [
      "curl --cookie with equals outside quotes",
      'curl --cookie "sid"=sessionToken123 https://example.com',
      "curl --cookie [redacted] https://example.com",
    ],
    [
      "cli password flag with backslash-escaped space",
      "tool --password first\\ second next",
      "tool --password [redacted] next",
    ],
    [
      "secret assignment with backslash-escaped space",
      "API_KEY=first\\ second next",
      "API_KEY=[redacted] next",
    ],
    [
      "secret assignment containing unspaced comma",
      "API_KEY=abc,def next",
      "API_KEY=[redacted] next",
    ],
    [
      "prose key-value secret stops at comma-space delimiter",
      "api_key: abc, other: 1",
      "api_key: [redacted], other: 1",
    ],
    [
      "curl -u with backslash-escaped space",
      "curl -u admin:first\\ second https://example.com",
      "curl -u [redacted] https://example.com",
    ],
    [
      "curl -b with backslash-escaped space",
      "curl -b sid=first\\ second https://example.com",
      "curl -b [redacted] https://example.com",
    ],
    [
      "multiline secret assignment with backslash-newline continuation",
      "API_KEY=prefix\\\nremainingPart next",
      "API_KEY=[redacted] next",
    ],
    [
      "multiline secret assignment with CRLF continuation",
      "API_KEY=prefix\\\r\nremainingPart next",
      "API_KEY=[redacted] next",
    ],
    [
      "multiline cli password flag with backslash-newline continuation",
      "tool --password first\\\nsecond next",
      "tool --password [redacted] next",
    ],
    [
      "multiline curl -u with backslash-newline continuation",
      "curl -u admin:first\\\nsecond https://example.com",
      "curl -u [redacted] https://example.com",
    ],
    [
      "multiline double-quoted secret with line continuation",
      'API_KEY="first\\\nsecond" next',
      "API_KEY=[redacted] next",
    ],
    [
      "plain newline still terminates secret assignment",
      "API_KEY=secret\nNEXT=plain",
      "API_KEY=[redacted]\nNEXT=plain",
    ],
    [
      "git push -u upstream preserved",
      "git push -u origin main",
      "git push -u origin main",
    ],
    [
      "non-secret PWD and monkey assignments preserved",
      "PWD=/workspace monkey=banana https://example.com/plain",
      "PWD=/workspace monkey=banana https://example.com/plain",
    ],
  ])("redacts %s", (_label, input, expected) => {
    expect(redactHarnessDetail(input, Number.POSITIVE_INFINITY)).toBe(expected);
  });

  it("persists redacted command and prompt through the activity recorder without leaking secrets", async () => {
    const store = new MemorySessionStore();
    await new Sessions({ store }).createSession({ id: "sess-redact-act" });
    const record = createHarnessActivityRecorder({
      agentId: "agent-1",
      harness: "native",
      sessionId: "sess-redact-act",
      store,
    });
    const command = [
      "OPENAI_API_KEY=sk-live-secret",
      "psql postgres://app:pg-secret@db/prod",
      "redis-cli -u redis://:redis-pw@cache:6379",
      "git clone https://ghp_token_secret@github.com/org/repo",
      "curl https://user:pa@ss-secret@example.com/v1",
      "-H 'Authorization: Bearer bearer-secret'",
      "-H 'Cookie: sid=cookie-header-secret; b=pair-secret'",
      '--cookie "sid=cookie-flag-secret"',
      "-b sid=short-cookie-secret",
      "--token cli-token-secret",
    ].join(" && ");
    const prompt = [
      "Cookie: sid=prompt-cookie-secret",
      "Set-Cookie: sid=set-cookie-secret; Path=/; HttpOnly",
      "amqp://guest:amqp-secret@mq/vhost",
    ].join("\n");

    await record({
      command,
      id: "act-redact",
      kind: "task",
      lifetime: "session",
      prompt,
      status: "running",
      title: "Secret check",
    });

    const [persisted] = await activitiesOf(store, "sess-redact-act");
    const serialized = JSON.stringify(persisted);
    for (const leaked of [
      "sk-live-secret",
      "pg-secret",
      "redis-pw",
      "ghp_token_secret",
      "pa@ss-secret",
      "bearer-secret",
      "cookie-header-secret",
      "pair-secret",
      "cookie-flag-secret",
      "short-cookie-secret",
      "cli-token-secret",
      "prompt-cookie-secret",
      "set-cookie-secret",
      "amqp-secret",
    ]) {
      expect(serialized, `persisted event redacts ${leaked}`).not.toContain(
        leaked
      );
    }
  });

  it("keeps finished tasks without prior execution order closed on late ordered frames and restores persisted order across recreated recorders", async () => {
    const db = await sqlite.open();
    const store1 = new SqliteSessionStore({ database: db, scope: "ws" });
    await new Sessions({ store: store1 }).createSession({
      id: "sess-order-restart",
    });
    let now = 1000;
    const clock = () => {
      now += 100;
      return now;
    };
    const recorder1 = createHarnessActivityRecorder({
      agentId: "agent-1",
      clock,
      harness: "native",
      sessionId: "sess-order-restart",
      store: store1,
    });

    await recorder1({
      command: "npm test",
      id: "bg-shell",
      kind: "task",
      lifetime: "session",
      status: "running",
      stop: { available: true },
      title: "Background shell",
    });
    await recorder1({
      id: "bg-shell",
      kind: "task",
      lifetime: "session",
      status: "complete",
      title: "Background shell",
    });
    const lateShell = await recorder1(
      {
        id: "bg-shell",
        kind: "task",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        summary: "Stale progress with order",
        title: "Background shell",
      },
      { executionOrder: "run-001", population: "background-tasks" }
    );
    expect(
      lateShell,
      "late ordered progress dropped on finished shell"
    ).toBeUndefined();

    await recorder1(
      {
        id: "resumable-task",
        kind: "subagent",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        title: "Resumable worker",
      },
      { executionOrder: "run-001", population: "background-tasks" }
    );
    await recorder1(
      {
        id: "resumable-task",
        kind: "subagent",
        lifetime: "session",
        status: "complete",
        title: "Resumable worker",
      },
      { executionOrder: "run-001" }
    );

    const store2 = new SqliteSessionStore({ database: db, scope: "ws" });
    const recorder2 = createHarnessActivityRecorder({
      agentId: "agent-1",
      clock,
      harness: "native",
      sessionId: "sess-order-restart",
      store: store2,
    });

    const staleSameRun = await recorder2(
      {
        id: "resumable-task",
        kind: "subagent",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        summary: "Stale run-001 after restart",
        title: "Resumable worker",
      },
      { executionOrder: "run-001" }
    );
    expect(
      staleSameRun,
      "same-run frame after restart dropped"
    ).toBeUndefined();

    const staleEarlierRun = await recorder2(
      {
        id: "resumable-task",
        kind: "subagent",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        summary: "Stale run-000 after restart",
        title: "Resumable worker",
      },
      { executionOrder: "run-000" }
    );
    expect(
      staleEarlierRun,
      "older-run frame after restart dropped"
    ).toBeUndefined();

    const reopened = await recorder2(
      {
        id: "resumable-task",
        kind: "subagent",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        summary: "Resumed run-002 after restart",
        title: "Resumable worker",
      },
      { executionOrder: "run-002", population: "background-tasks" }
    );
    expect(
      reopened,
      "strictly newer order reopens after restart"
    ).toMatchObject({
      actions: ["stop"],
      revision: 3,
      status: "running",
      stop: { available: true },
      summary: "Resumed run-002 after restart",
    });
    expect(reopened?.endedAt, "endedAt cleared on reopen").toBeUndefined();
    expect(
      reopened !== undefined && "executionOrder" in reopened,
      "HarnessActivityEvent omits executionOrder"
    ).toBe(false);

    const reduced = await activitiesOf(store2, "sess-order-restart");
    expect(
      reduced.find((item) => item.id === "bg-shell"),
      "background shell remains complete"
    ).toMatchObject({
      revision: 2,
      status: "complete",
    });
    expect(
      reduced.find((item) => item.id === "resumable-task"),
      "resumed task is active at rev 3"
    ).toMatchObject({
      revision: 3,
      status: "running",
    });
  });

  it("persists order advances on identical fields, reconciles unknown activities, protects promoted sandbox activities, survives write failures, refreshes terminal endedAt, and validates message shapes", async () => {
    const db = await sqlite.open();
    const store1 = new SqliteSessionStore({ database: db, scope: "ws" });
    await new Sessions({ store: store1 }).createSession({
      id: "sess-recorder-hardening",
    });
    let now = 1000;
    const clock = () => {
      now += 100;
      return now;
    };
    const recorder1 = createHarnessActivityRecorder({
      agentId: "agent-1",
      clock,
      harness: "native",
      sessionId: "sess-recorder-hardening",
      store: store1,
    });

    await recorder1(
      {
        id: "same-fields",
        kind: "subagent",
        lifetime: "session",
        startedAt: 1000,
        status: "running",
        stop: { available: true },
        title: "Worker",
      },
      { executionOrder: "01" }
    );
    await recorder1(
      {
        id: "same-fields",
        kind: "subagent",
        lifetime: "session",
        startedAt: 1000,
        status: "running",
        stop: { available: true },
        title: "Worker",
      },
      { executionOrder: "03" }
    );

    await recorder1(
      {
        id: "restart-bg",
        kind: "task",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        title: "Background across restart",
      },
      { population: "background-tasks" }
    );
    await recorder1({
      id: "unordered-reopen",
      kind: "subagent",
      lifetime: "session",
      status: "complete",
      title: "Unordered finished task",
    });

    const store2 = new SqliteSessionStore({ database: db, scope: "ws" });
    const recorder2 = createHarnessActivityRecorder({
      agentId: "agent-1",
      clock,
      harness: "native",
      sessionId: "sess-recorder-hardening",
      store: store2,
    });
    expect(
      await recorder2(
        {
          id: "same-fields",
          kind: "subagent",
          lifetime: "session",
          status: "failed",
          title: "Worker",
        },
        { executionOrder: "02" }
      ),
      "stale order 02 rejected after order 03 persisted with identical visible fields"
    ).toBeUndefined();

    const reconciledRestart = await recorder2.reconcileSnapshot({
      liveIds: [],
      population: "background-tasks",
    });
    expect(
      reconciledRestart.find((item) => item.id === "restart-bg"),
      "empty snapshot after restart reconciles persisted population member"
    ).toMatchObject({
      actions: [],
      endedAt: expect.any(Number),
      status: "complete",
      stop: { available: false, reason: "Activity has already ended." },
    });

    const reopenedWithoutPriorOrder = await recorder2(
      {
        id: "unordered-reopen",
        kind: "subagent",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        title: "Unordered finished task",
      },
      { executionOrder: "run-002", reopen: true }
    );
    expect(
      reopenedWithoutPriorOrder,
      "explicit reopen with executionOrder reopens finished task without prior order"
    ).toMatchObject({
      actions: ["stop"],
      status: "running",
      stop: { available: true },
    });

    await recorder2(
      {
        id: "bg-to-fg",
        kind: "subagent",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        title: "Mode switch worker",
      },
      { executionOrder: "r1", population: "background-tasks" }
    );
    await recorder2(
      {
        id: "bg-to-fg",
        kind: "subagent",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        title: "Mode switch worker",
      },
      { executionOrder: "r2" }
    );
    expect(
      await recorder2.reconcileSnapshot({
        liveIds: [],
        population: "background-tasks",
      }),
      "newer execution without population clears previous population membership"
    ).toEqual([]);
    expect(
      (await activitiesOf(store2, "sess-recorder-hardening")).find(
        (item) => item.id === "bg-to-fg"
      ),
      "reopened foreground execution remains running after empty background snapshot"
    ).toMatchObject({ status: "running" });

    await recorder2(
      {
        id: "bg-unknown",
        kind: "task",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        title: "Background build",
      },
      { population: "background-tasks" }
    );
    await recorder2({
      id: "bg-unknown",
      kind: "task",
      lifetime: "session",
      status: "unknown",
      title: "Background build",
    });
    const reconciledUnknown = await recorder2.reconcileSnapshot({
      liveIds: [],
      population: "background-tasks",
    });
    expect(
      reconciledUnknown.find((item) => item.id === "bg-unknown"),
      "authoritative empty snapshot completes unknown population member"
    ).toMatchObject({
      actions: [],
      endedAt: expect.any(Number),
      status: "complete",
      stop: { available: false, reason: "Activity has already ended." },
    });

    await recorder2(
      {
        id: "promoted-cron",
        kind: "schedule",
        lifetime: "session",
        status: "waiting",
        title: "Cron job",
      },
      { population: "session-crons" }
    );
    await recorder2({
      id: "promoted-cron",
      kind: "schedule",
      lifetime: "sandbox",
      status: "waiting",
      title: "Cron job",
    });
    expect(
      await recorder2.reconcileSnapshot({
        liveIds: [],
        population: "session-crons",
      }),
      "promoted sandbox activity is excluded from session population snapshot"
    ).toEqual([]);
    expect(
      (await activitiesOf(store2, "sess-recorder-hardening")).find(
        (item) => item.id === "promoted-cron"
      ),
      "promoted sandbox activity remains waiting"
    ).toMatchObject({ lifetime: "sandbox", status: "waiting" });

    await recorder2(
      {
        endedAt: 1500,
        id: "direct-terminal",
        kind: "task",
        lifetime: "session",
        status: "complete",
        title: "One-shot",
      },
      { executionOrder: "r1" }
    );
    const secondRunFailed = await recorder2(
      {
        id: "direct-terminal",
        kind: "task",
        lifetime: "session",
        status: "failed",
        title: "One-shot",
      },
      { executionOrder: "r2" }
    );
    expect(
      secondRunFailed?.endedAt,
      "newer terminal run does not reuse previous run endedAt"
    ).toBeGreaterThan(1500);

    const inner = new MemorySessionStore();
    await new Sessions({ store: inner }).createSession({ id: "sess-retry" });
    const commitFailures: Error[] = [];
    const flakyStore: SessionStore = {
      commit: async (write) => {
        const failure = commitFailures.shift();
        if (failure !== undefined) {
          throw failure;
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
    const retryRecorder = createHarnessActivityRecorder({
      agentId: "agent-1",
      clock,
      harness: "native",
      sessionId: "sess-retry",
      store: flakyStore,
    });
    await retryRecorder(
      {
        id: "retry-bg",
        kind: "task",
        lifetime: "session",
        status: "running",
        stop: { available: true },
        title: "Retryable task",
      },
      { population: "background-tasks" }
    );
    commitFailures.push(new Error("transient write failure"));
    await expect(
      retryRecorder.reconcileSnapshot({
        liveIds: [],
        population: "background-tasks",
      }),
      "transient write failure surfaces"
    ).rejects.toThrow("transient write failure");
    const retried = await retryRecorder.reconcileSnapshot({
      liveIds: [],
      population: "background-tasks",
    });
    expect(
      retried.find((item) => item.id === "retry-bg"),
      "retrying snapshot after write failure still reconciles the activity"
    ).toMatchObject({ status: "complete" });

    await expect(
      new Sessions({ store: inner }).appendMessage({
        parts: [
          {
            event: {
              agentId: "agent-1",
              harness: "native",
              id: "bad-stop",
              kind: "task",
              lifetime: "session",
              revision: 1,
              sessionId: "sess-retry",
              status: "running",
              stop: { available: "yes" as never },
              title: "Malformed stop",
            },
            type: "harness_activity",
          },
        ],
        role: "system",
        sessionId: "sess-retry",
      }),
      "store rejects malformed stop control"
    ).rejects.toThrow();
    await expect(
      new Sessions({ store: inner }).appendMessage({
        parts: [
          {
            event: {
              agentId: "agent-1",
              harness: "native",
              id: "bad-time",
              kind: "task",
              lifetime: "session",
              revision: 1,
              sessionId: "sess-retry",
              startedAt: -5,
              status: "running",
              title: "Malformed timestamp",
            },
            type: "harness_activity",
          },
        ],
        role: "system",
        sessionId: "sess-retry",
      }),
      "store rejects negative startedAt"
    ).rejects.toThrow();
  });

  it("caps activity command and prompt with a visible truncation marker, reopens newer executions, and reconciles scoped snapshots", async () => {
    const store = new MemorySessionStore();
    const longCommand = `echo ${"a".repeat(1955)} OPENAI_API_KEY=sk-boundary-secret-value ${"z".repeat(400)}`;
    const mediumPrompt = `Inspect ${"b".repeat(400)} --token prompt-secret`;
    const longSummary = `summary ${"c".repeat(300)}`;
    const events: HarnessActivityEvent[] = [];

    const { driver } = nativeDriver([
      async (options) => {
        await options.onActivity(
          {
            command: longCommand,
            id: "act-detail",
            kind: "task",
            lifetime: "session",
            prompt: mediumPrompt,
            status: "running",
            stop: { available: true },
            summary: longSummary,
            title: "Long command",
          },
          { executionOrder: "run-001", population: "background-tasks" }
        );
        await options.onActivity(
          {
            id: "act-detail",
            kind: "task",
            lifetime: "session",
            status: "complete",
            title: "Long command",
          },
          { executionOrder: "run-001" }
        );
        await options.onActivity(
          {
            id: "act-detail",
            kind: "task",
            lifetime: "session",
            status: "running",
            stop: { available: true },
            summary: "Late same-run frame",
            title: "Long command",
          },
          { executionOrder: "run-001" }
        );
        await options.onActivity(
          {
            id: "act-detail",
            kind: "task",
            lifetime: "session",
            status: "running",
            stop: { available: true },
            summary: "Resumed run 2",
            title: "Long command",
          },
          { executionOrder: "run-002", population: "background-tasks" }
        );
        await options.onActivity(
          {
            id: "act-detail",
            kind: "task",
            lifetime: "session",
            status: "failed",
            summary: "Stale run 1 failure",
            title: "Long command",
          },
          { executionOrder: "run-001" }
        );
        await options.onActivity({
          id: "fg-unknown-pop",
          kind: "subagent",
          lifetime: "session",
          status: "running",
          stop: { available: true },
          title: "Foreground subagent",
        });
        await options.onActivity(
          {
            id: "bg-ephemeral",
            kind: "task",
            lifetime: "session",
            status: "running",
            stop: { available: true },
            title: "Background ephemeral",
          },
          { population: "background-tasks" }
        );
        await options.onActivity({
          id: "durable-cron",
          kind: "schedule",
          lifetime: "sandbox",
          status: "waiting",
          stop: { available: false, reason: "Schedules cannot stop." },
          title: "Durable cron",
        });
        await options.onActivitySnapshot?.({
          liveIds: ["act-detail"],
          population: "background-tasks",
        });
        return [textDelta("done")];
      },
    ]);

    const session = createDriverSession(
      settings({
        onActivity: (event) => {
          events.push(event);
        },
        sessionId: "sess-lifecycle",
        store,
      }),
      driver
    );
    await session.generate("go");

    const firstDetail = events.find(
      (event) => event.id === "act-detail" && event.revision === 1
    );
    expect(firstDetail?.command?.endsWith("… [truncated]"), "marker").toBe(
      true
    );
    expect(firstDetail?.command?.length, "detail cap").toBe(2000);
    expect(
      firstDetail?.command,
      "secret straddling truncation boundary is redacted before slicing"
    ).toContain("OPENAI_API_KEY=[redacted]");
    expect(
      firstDetail?.command,
      "straddling secret prefix does not leak"
    ).not.toContain("sk-boundary");
    expect(
      firstDetail?.prompt?.length,
      "400-char prompt not cut to 240"
    ).toBeGreaterThan(350);
    expect(firstDetail?.prompt, "prompt secret redacted").not.toContain(
      "prompt-secret"
    );
    expect(firstDetail?.summary?.length, "summary keeps 240 cap").toBe(240);
    expect(firstDetail?.actions, "actions derived from stop").toEqual(["stop"]);

    const reduced = await activitiesOf(store, "sess-lifecycle");
    const byId = (id: string) => reduced.find((event) => event.id === id);
    expect(
      byId("act-detail"),
      "run 2 reopened and stale run 1 rejected"
    ).toMatchObject({
      actions: ["stop"],
      revision: 3,
      status: "running",
      stop: { available: true },
      summary: "Resumed run 2",
    });
    expect(
      byId("act-detail")?.endedAt,
      "endedAt cleared on reopen"
    ).toBeUndefined();
    expect(
      byId("fg-unknown-pop"),
      "unknown population left untouched by background snapshot"
    ).toMatchObject({
      status: "running",
    });
    expect(
      byId("bg-ephemeral"),
      "absent background task reconciled to complete by recorder"
    ).toMatchObject({
      actions: [],
      endedAt: expect.any(Number),
      revision: 2,
      status: "complete",
      stop: { available: false, reason: "Activity has already ended." },
    });
    expect(
      byId("durable-cron"),
      "durable schedule untouched by background snapshot"
    ).toMatchObject({
      actions: [],
      lifetime: "sandbox",
      status: "waiting",
    });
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
      "fresh native id recorded"
    ).toEqual({
      harness: "remote",
      nativeSessionId: "fresh-native-2",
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
});
