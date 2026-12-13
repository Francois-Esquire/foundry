import { createMemoryAuthorization } from "@foundry/agents/authorization";
import {
  createBuiltinCodingHarness,
  createDriverSession,
  createHarnessActivityRecorder,
  createHarnessQuestionTool,
  type DriverSessionSettings,
  type HarnessActivity,
  type HarnessPermissionProfile,
  type HarnessPermissionRequest,
  type HarnessQuestion,
  type HarnessQuestionCallback,
  type HarnessQuestionResult,
  type HarnessTurnDriver,
  reduceHarnessActivities,
  type StreamPart,
} from "@foundry/agents/harness";
import { Sessions } from "@foundry/agents/session";
import type { SessionStore } from "@foundry/agents/store";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { denyAction } from "./helpers/authorizer";
import {
  createScriptedMockModel,
  textStreamResult,
  toolCallStreamResult,
} from "./helpers/mock-language-model";
import { textDelta } from "./helpers/stream-parts";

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

const forever = () => new Promise<never>(() => undefined);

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
      status: "complete",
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
          status: "complete",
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
