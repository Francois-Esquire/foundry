import {
  AgentHarness,
  type AgentModel,
  SessionHarness,
  type SessionMessage,
  type SessionPart,
  Sessions,
} from "@foundry/agents";
import {
  compact,
  createModelSummarizer,
  maybeCompact,
  renderTranscript,
  type SessionRole,
  selectMarker,
  toModelMessages,
  toolResultStatus,
} from "@foundry/agents/session";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import {
  reply,
  routed,
  type StreamResult,
  say,
  textGenerateResult,
} from "./helpers/mock-language-model";

function scriptedModel(
  streams: StreamResult[],
  generations: string[]
): MockLanguageModelV4 {
  return new MockLanguageModelV4({
    doGenerate: () => {
      const next = generations.shift();
      if (next === undefined) {
        throw new Error("no generation scripted");
      }
      return Promise.resolve(textGenerateResult(next));
    },
    doStream: () => {
      const next = streams.shift();
      if (next === undefined) {
        throw new Error("no stream scripted");
      }
      return Promise.resolve(next);
    },
  });
}

const text = (message: { parts: { type: string; text?: string }[] }) =>
  message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");

function unfinished(signal?: AbortSignal): StreamResult {
  return {
    stream: new ReadableStream({
      start: (controller) => {
        controller.enqueue({ id: "t", type: "text-start" });
        controller.enqueue({ delta: "partial\n", id: "t", type: "text-delta" });
        signal?.addEventListener("abort", () => controller.close(), {
          once: true,
        });
      },
    }),
  };
}

async function seed(
  sessions: Sessions,
  sessionId: string,
  turns: [SessionRole, string][]
) {
  await sessions.createSession({ id: sessionId });
  for (const [role, said] of turns) {
    await sessions.appendMessage({
      parts: [{ text: said, type: "text" }],
      role,
      sessionId,
    });
  }
}

function stored(
  role: SessionRole,
  parts: SessionPart[],
  id: string = role
): SessionMessage {
  return {
    createdAt: 0,
    id,
    parts,
    role,
    sessionId: "s",
    status: "complete",
    updatedAt: 0,
  };
}

describe("a session whose context fills up", () => {
  it("folds older turns before a turn, survives a failing summarizer, and never folds an open approval", async () => {
    const store = new MemorySessionStore();
    let failures = 1;
    const seen: string[][] = [];
    const summarizer = {
      summarize: (messages: SessionMessage[]) => {
        seen.push(messages.map(text));
        if (failures > 0) {
          failures -= 1;
          return Promise.reject(new Error("summarizer down"));
        }
        return Promise.resolve("RECAP");
      },
    };
    const model = scriptedModel(
      [
        reply([say("ok")], { input: 200 }),
        reply([say("still ok")], { input: 200 }),
        reply([say("folded")]),
      ],
      []
    );
    const harness = new SessionHarness({
      compaction: {
        keepTokens: 1,
        model: { contextWindow: 100, id: "small" },
        summarizer,
        window: { highWaterRatio: 1, reservedOutput: 0, safetyMarginRatio: 0 },
      },
      instructions: "x",
      model,
      sessionId: "s",
      store,
    });
    await harness.generate("first");
    const survived = await harness.generate("second");
    expect(survived.status, "turn survives a failing summarizer").toBe(
      "complete"
    );
    const folded = await harness.generate("third");
    expect(text(folded), "turn after folding").toBe("folded");
    expect(seen, "summarizer saw whole turns").toEqual([
      ["first", "ok"],
      ["first", "ok", "second", "still ok"],
    ]);
    expect(
      (model.doStreamCalls[2]?.prompt ?? []).map((m) => m.role),
      "folded prompt"
    ).toEqual(["system", "system", "user"]);

    const sessions = new Sessions({ store });
    const history = await sessions.listMessages("s");
    expect(
      await maybeCompact(store, summarizer, "s", {
        counter: { count: () => 1 },
        keepTokens: 1,
        limit: 1000,
      }),
      "under the limit"
    ).toBeNull();
    const short = new MemorySessionStore();
    await seed(new Sessions({ store: short }), "short", [
      ["user", "hi"],
      ["assistant", "hello"],
    ]);
    expect(
      await maybeCompact(short, summarizer, "short", {
        counter: { count: () => 1 },
        keepTokens: 1e9,
        limit: -1,
      }),
      "over the limit with nothing to fold"
    ).toBeNull();
    expect(
      await compact(store, summarizer, "s", history[0]?.id ?? ""),
      "nothing before the first message"
    ).toBeNull();

    const capability = {
      kind: "mcp.tool",
      serverId: "s",
      tool: "danger",
    } as const;
    const message = (
      id: string,
      role: SessionRole,
      parts: SessionPart[] = []
    ): SessionMessage => ({
      createdAt: 0,
      id,
      parts,
      role,
      sessionId: "s",
      status: "complete",
      updatedAt: 0,
    });
    const request: SessionPart = {
      approvalId: "a1",
      capability,
      input: {},
      name: "danger",
      toolCallId: "c1",
      type: "tool_approval_request",
    };
    const one = { count: () => 1 };
    const turns = [
      message("u1", "user"),
      message("a1", "assistant", [request]),
      message("u2", "user"),
      message("a2", "assistant"),
      message("u3", "user"),
      message("a3", "assistant"),
    ];
    expect(selectMarker(turns, 2, one), "open approval held back").toBe("a1");
    expect(
      selectMarker(
        [
          ...turns.slice(0, 2),
          message("t1", "tool", [
            {
              approvalId: "a1",
              approved: true,
              type: "tool_approval_response",
            },
          ]),
          ...turns.slice(2),
        ],
        2,
        one
      ),
      "answered approval folds"
    ).toBe("u3");
    expect(
      selectMarker(
        [
          ...turns.slice(0, 2),
          message("t1", "tool", [
            {
              reason: "denied",
              status: "denied",
              toolCallId: "c1",
              type: "tool_result",
            },
          ]),
          ...turns.slice(2),
        ],
        2,
        one
      ),
      "terminal denied tool_result resolves pending approval for compaction"
    ).toBe("u3");
    const straddling = [
      message("u1", "user"),
      message("a1", "assistant", [
        { input: {}, name: "danger", toolCallId: "c1", type: "tool_call" },
        request,
      ]),
      message("u2", "user"),
      message("t1", "tool", [
        {
          reason: "denied",
          status: "denied",
          toolCallId: "c1",
          type: "tool_result",
        },
      ]),
      message("a2", "assistant"),
    ];
    expect(
      selectMarker(straddling, 3, one),
      "denied tool_result after fold boundary pulls marker back to keep tool_call outside fold"
    ).toBe("a1");

    const splitApproved = [
      message("u1", "user"),
      message("a1", "assistant", [
        { input: {}, name: "danger", toolCallId: "c1", type: "tool_call" },
        request,
      ]),
      message("t1", "tool", [
        { approvalId: "a1", approved: true, type: "tool_approval_response" },
      ]),
      message("a2", "assistant", [
        {
          output: { kept: "first-result" },
          status: "complete",
          toolCallId: "c1",
          type: "tool_result",
        },
        { input: {}, name: "danger", toolCallId: "c2", type: "tool_call" },
        {
          approvalId: "a2",
          capability,
          input: {},
          name: "danger",
          toolCallId: "c2",
          type: "tool_approval_request",
        },
      ]),
      message("u2", "user"),
      message("t2", "tool", [
        { approvalId: "a2", approved: true, type: "tool_approval_response" },
      ]),
      message("a3", "assistant"),
    ];
    const splitMarker = selectMarker(splitApproved, 3, one);
    expect(
      splitMarker,
      "pulling back past a2 also keeps c1 together with its tool_result in a2"
    ).toBe("a1");
    const splitRetained = splitApproved.slice(
      splitApproved.findIndex((m) => m.id === splitMarker)
    );
    const replayedSplit = await toModelMessages(splitRetained);
    expect(
      replayedSplit.flatMap<unknown>((m) =>
        Array.isArray(m.content) ? m.content : []
      ),
      "replay of retained tail preserves first call and its tool result"
    ).toContainEqual(
      expect.objectContaining({
        output: { type: "json", value: { kept: "first-result" } },
        toolCallId: "c1",
        type: "tool-result",
      })
    );

    const chained = [
      message("u0", "user"),
      message("a-abandoned", "assistant", [
        {
          input: {},
          name: "orphan",
          toolCallId: "c-orphan",
          type: "tool_call",
        },
      ]),
      message("a0", "assistant", [
        {
          approvalId: "ap0",
          capability,
          input: {},
          name: "danger",
          toolCallId: "c0",
          type: "tool_approval_request",
        },
      ]),
      message("a1", "assistant", [
        {
          approvalId: "ap1",
          capability,
          input: {},
          name: "danger",
          toolCallId: "c1",
          type: "tool_approval_request",
        },
      ]),
      message("a2", "assistant", [
        { approvalId: "ap0", approved: true, type: "tool_approval_response" },
        {
          approvalId: "ap2",
          capability,
          input: {},
          name: "danger",
          toolCallId: "c2",
          type: "tool_approval_request",
        },
      ]),
      message("t1", "tool", [
        { approvalId: "ap1", approved: true, type: "tool_approval_response" },
      ]),
      message("u2", "user"),
      message("t2", "tool", [
        { approvalId: "ap2", approved: true, type: "tool_approval_response" },
      ]),
      message("a3", "assistant"),
    ];
    expect(
      selectMarker(chained, 3, one),
      "overlapping approval chain reduces linearly to earliest unresolved request without stopping on abandoned tool_call"
    ).toBe("a0");
    expect(
      selectMarker(turns.slice(0, 2), 99, one),
      "nothing to fold"
    ).toBeUndefined();
    expect(
      selectMarker([message("a0", "assistant")], 0, one),
      "no user turn"
    ).toBeUndefined();

    const transcript = await renderTranscript([
      message("u", "user", [{ text: "hello", type: "text" }]),
      message("a", "assistant", [
        { text: "thinking", type: "reasoning" },
        {
          input: { q: "x" },
          name: "search",
          toolCallId: "c1",
          type: "tool_call",
        },
      ]),
      message("t", "tool", [
        { output: { ok: true }, toolCallId: "c1", type: "tool_result" },
      ]),
    ]);
    expect(transcript, "rendered transcript").toBe(
      '[user]\nhello\n\n[assistant]\n(tool_call search) {"q":"x"}\n\n[tool]\n(tool_result) {"type":"json","value":{"ok":true}}'
    );
    const rich = new MemorySessionStore();
    const richSessions = new Sessions({ store: rich });
    await richSessions.createSession({ id: "rich" });
    for (const [role, parts] of [
      [
        "user",
        [
          { text: "look", type: "text" },
          { type: "image", url: "https://example.com/a.png" },
        ],
      ],
      [
        "assistant",
        [
          { name: "noop", toolCallId: "n1", type: "tool_call" },
          { toolCallId: "n1", type: "tool_result" },
          { message: "it broke", type: "error" },
          {
            approvalId: "ap",
            capability,
            input: {},
            name: "danger",
            toolCallId: "d1",
            type: "tool_approval_request",
          },
        ],
      ],
      [
        "system",
        [{ harness: "codex", nativeSessionId: "n", type: "harness_session" }],
      ],
      [
        "tool",
        [
          {
            approvalId: "ap",
            approved: false,
            reason: "not now",
            type: "tool_approval_response",
          },
          { approvalId: "zz", approved: true, type: "tool_approval_response" },
        ],
      ],
      ["user", [{ text: "and now?", type: "text" }]],
    ] as [SessionRole, SessionPart[]][]) {
      await richSessions.appendMessage({ parts, role, sessionId: "rich" });
    }
    const counted = await new SessionHarness({
      compaction: {
        keepTokens: 1,
        model: { contextWindow: 100, id: "small" },
        summarizer: { summarize: () => Promise.resolve("RICH RECAP") },
        window: { highWaterRatio: 1, reservedOutput: 0, safetyMarginRatio: 0 },
      },
      instructions: "x",
      model: scriptedModel([reply([say("compact")])], []),
      sessionId: "rich",
      store: rich,
    }).generate("continue");
    expect(text(counted), "estimated history folded").toBe("compact");
    expect(
      (await richSessions.activeMessages("rich")).map((m) => m.role),
      "rich history folded"
    ).toEqual(["summary", "system", "user", "assistant"]);
    const recapper = scriptedModel([], ["  Recap.  "]);
    expect(
      await createModelSummarizer({
        maxOutputTokens: 64,
        model: recapper,
      }).summarize(history),
      "model summarizer trims"
    ).toBe("Recap.");
    expect(recapper.doGenerateCalls[0]?.maxOutputTokens, "summary budget").toBe(
      64
    );
  });
});

describe("a turn cut short", () => {
  it("settles every turn that is aborted, abandoned, disconnected, or fails", async () => {
    const store = new MemorySessionStore();
    const aborting = new AbortController();
    const session = new SessionHarness({
      instructions: "x",
      model: new MockLanguageModelV4({
        doStream: ({ abortSignal }) => Promise.resolve(unfinished(abortSignal)),
      }),
      sessionId: "cut",
      store,
    });
    expect(session.activity, "idle before turn").toBe("idle");
    const aborted = session.stream("go", { signal: aborting.signal });
    expect(session.activity, "running during turn").toBe("running");
    for await (const event of aborted) {
      if (event.type === "text-delta") {
        aborting.abort();
      }
    }
    expect((await aborted.message).status, "aborted turn").toBe("error");
    await vi.waitFor(() =>
      expect(session.activity, "idle after aborted turn").toBe("idle")
    );
    expect(await aborted.outcome, "aborted outcome").toBe("complete");
    expect(await aborted.ending, "aborted turn ending").toMatchObject({
      calls: [],
      status: "cancelled",
    });

    const throwingStream = session.stream("again", {
      onText: () => {
        throw new Error("handler failed");
      },
    });
    const throwing = await throwingStream.message;
    expect(throwing.status, "throwing handler fails the turn").toBe("error");
    expect(throwing.parts.at(-1), "handler error kept").toEqual({
      message: "handler failed",
      type: "error",
    });
    expect(await throwingStream.ending, "throwing handler ending").toEqual({
      calls: [],
      error: expect.objectContaining({ message: "handler failed" }),
      status: "failed",
    });
    expect(
      (await store.listMessages("cut")).map((m) => [m.role, m.status]),
      "cut turns kept as errors"
    ).toEqual([
      ["user", "complete"],
      ["assistant", "error"],
      ["user", "complete"],
      ["assistant", "error"],
    ]);

    const abandoned = new SessionHarness({
      instructions: "x",
      model: scriptedModel([unfinished()], []),
      sessionId: "abandoned",
      store,
    }).stream("go");
    for await (const event of abandoned) {
      if (event.type === "text-delta") {
        break;
      }
    }
    expect(await abandoned.ending, "abandoned stream ending").toMatchObject({
      calls: [],
      status: "cancelled",
    });

    const direct = new AgentHarness({
      instructions: "x",
      model: scriptedModel([unfinished(), unfinished()], []),
    });
    const { parts } = await direct.stream({ prompt: "go" });
    for await (const part of parts) {
      if (part.type === "text-delta") {
        break;
      }
    }

    const ui = (await direct.agent.stream({ prompt: "go" }))
      .toUIMessageStream()
      .getReader();
    let chunk = await ui.read();
    while (!chunk.done && chunk.value.type !== "text-delta") {
      chunk = await ui.read();
    }
    await ui.cancel();

    const failure = new Error("model down");
    const down = new AgentHarness({
      instructions: "x",
      model: new MockLanguageModelV4({
        doGenerate: () => Promise.reject(failure),
        doStream: () => Promise.reject(failure),
      }),
    });
    await expect(
      down.generate({ prompt: "go" }),
      "failed generate"
    ).rejects.toThrow("model down");
    const failedStream = new SessionHarness({
      instructions: "x",
      model: new MockLanguageModelV4({
        doStream: () => Promise.reject(failure),
      }),
    }).stream("go");
    const failedTurn = await failedStream.message;
    expect(failedTurn.status, "failed stream status").toBe("error");
    expect(failedTurn.parts.at(-1), "failed stream kept").toEqual({
      message: "model down",
      type: "error",
    });
    const failedEnding = await failedStream.ending;
    expect(failedEnding.status, "failed stream ending status").toBe("failed");
    expect(failedEnding.error, "failed stream preserves error instance").toBe(
      failure
    );
    expect(failedEnding.calls, "failed stream has no calls").toEqual([]);
  });
});

describe("history replayed to a model", () => {
  it("projects every kind of kept part, approval state included", async () => {
    const capability = {
      kind: "mcp.tool",
      serverId: "s",
      tool: "danger",
    } as const;
    const requestFor = (
      toolCallId: string,
      approvalId: string,
      extra: object = {}
    ): SessionPart => ({
      approvalId,
      capability,
      input: { target: "prod" },
      name: "danger",
      toolCallId,
      type: "tool_approval_request",
      ...extra,
    });
    const danger = (toolCallId: string): SessionPart => ({
      input: { target: "prod" },
      name: "danger",
      toolCallId,
      type: "tool_call",
    });
    const out = await toModelMessages([
      stored("summary", [{ text: "Earlier, they met.", type: "text" }], "m0"),
      stored(
        "user",
        [
          { text: "look", type: "text" },
          {
            mediaType: "image/png",
            type: "image",
            url: "https://example.com/a.png",
          },
          { type: "image", url: "https://example.com/b" },
        ],
        "m1"
      ),
      stored(
        "assistant",
        [
          { text: "thinking", type: "reasoning" },
          {
            input: { q: "x" },
            name: "search",
            providerOptions: { google: { thoughtSignature: "sig" } },
            toolCallId: "c1",
            type: "tool_call",
          },
          { output: { hits: 2 }, toolCallId: "c1", type: "tool_result" },
          { input: {}, name: "fetch", toolCallId: "c2", type: "tool_call" },
          {
            isError: true,
            output: { reason: "404" },
            toolCallId: "c2",
            type: "tool_result",
          },
          { input: {}, name: "lost", toolCallId: "c3", type: "tool_call" },
          danger("c4"),
          requestFor("c4", "a4", { signature: "s4" }),
          danger("c5"),
          requestFor("c5", "a5"),
          danger("c6"),
          requestFor("c6", "a6"),
          danger("c7"),
          requestFor("c7", "a7"),
          requestFor("c8", "a8", { approvalMode: "deferred" }),
          { message: "kept error", type: "error" },
        ],
        "m2"
      ),
      stored(
        "tool",
        [
          { approvalId: "a5", approved: true, type: "tool_approval_response" },
          {
            approvalId: "a6",
            approved: false,
            reason: "not now",
            type: "tool_approval_response",
          },
          {
            approvalId: "a7",
            approved: true,
            reason: "fine",
            type: "tool_approval_response",
          },
          { output: "done", toolCallId: "c7", type: "tool_result" },
        ],
        "m3"
      ),
      stored("assistant", [{ message: "only an error", type: "error" }], "m4"),
    ]);
    expect(
      out.map((m) => m.role),
      "roles"
    ).toEqual(["system", "user", "assistant", "tool"]);
    expect(out[0], "summary as system").toEqual({
      content: "Earlier, they met.",
      role: "system",
    });
    expect(
      ((out[1]?.content ?? []) as { mediaType?: string; type: string }[]).map(
        (part) => [part.type, part.mediaType]
      ),
      "user images"
    ).toEqual([
      ["text", undefined],
      ["file", "image/png"],
      ["file", "image/*"],
    ]);
    const assistant = out[2]?.content as {
      type: string;
      toolCallId?: string;
      approvalId?: string;
    }[];
    expect(
      assistant.map((p) => [p.type, p.approvalId ?? p.toolCallId]),
      "assistant parts"
    ).toEqual([
      ["reasoning", undefined],
      ["tool-call", "c1"],
      ["tool-call", "c2"],
      ["tool-call", "c3"],
      ["tool-call", "c4"],
      ["tool-approval-request", "a4"],
      ["tool-call", "c5"],
      ["tool-approval-request", "a5"],
      ["tool-call", "c6"],
      ["tool-approval-request", "a6"],
      ["tool-call", "c7"],
      ["tool-approval-request", "a7"],
    ]);
    expect(assistant[1], "provider options replayed").toMatchObject({
      providerOptions: { google: { thoughtSignature: "sig" } },
    });
    const results = (out[3]?.content ?? []) as object[];
    expect(results, "tool results and approvals").toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          output: { type: "json", value: { hits: 2 } },
          toolCallId: "c1",
        }),
        expect.objectContaining({
          output: { type: "error-text", value: '{"reason":"404"}' },
          toolCallId: "c2",
        }),
        expect.objectContaining({
          approvalId: "a5",
          approved: true,
          type: "tool-approval-response",
        }),
        expect.objectContaining({
          output: { reason: "not now", type: "execution-denied" },
          toolCallId: "c6",
        }),
        expect.objectContaining({
          output: { type: "text", value: "done" },
          toolCallId: "c7",
        }),
      ])
    );

    expect(
      [
        toolResultStatus({}),
        toolResultStatus({ isError: false }),
        toolResultStatus({ isError: true }),
        toolResultStatus({ status: "complete" }),
        toolResultStatus({ status: "failed" }),
        toolResultStatus({ isError: false, status: "failed" }),
        toolResultStatus({ isError: true, status: "denied" }),
      ],
      "toolResultStatus resolves explicit status before legacy isError"
    ).toEqual([
      "complete",
      "complete",
      "failed",
      "complete",
      "failed",
      "failed",
      "denied",
    ]);

    const deniedReplay = await toModelMessages([
      stored("assistant", [
        danger("c-denied"),
        {
          reason: "blocked by policy",
          status: "denied",
          toolCallId: "c-denied",
          type: "tool_result",
        },
        danger("c-denied-with-req"),
        requestFor("c-denied-with-req", "a-denied", { signature: "s-denied" }),
        {
          reason: "denied with request",
          status: "denied",
          toolCallId: "c-denied-with-req",
          type: "tool_result",
        },
        danger("c-denied-bare"),
        {
          status: "denied",
          toolCallId: "c-denied-bare",
          type: "tool_result",
        },
        danger("c-failed-status"),
        {
          reason: "timed out",
          status: "failed",
          toolCallId: "c-failed-status",
          type: "tool_result",
        },
        danger("c-legacy-payload"),
        {
          output: { approved: false, reason: "legacy wrapper" },
          toolCallId: "c-legacy-payload",
          type: "tool_result",
        },
      ]),
    ]);
    expect(
      deniedReplay.map((m) => m.role),
      "denied replay roles"
    ).toEqual(["assistant", "tool"]);
    const deniedToolContent = (deniedReplay[1]?.content ?? []) as object[];
    expect(deniedToolContent, "denied and legacy replay parts").toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          approvalId: "c-denied",
          approved: false,
          reason: "blocked by policy",
          type: "tool-approval-response",
        }),
        expect.objectContaining({
          output: { type: "error-text", value: "blocked by policy" },
          toolCallId: "c-denied",
          type: "tool-result",
        }),
        expect.objectContaining({
          approvalId: "a-denied",
          approved: false,
          reason: "denied with request",
          type: "tool-approval-response",
        }),
        expect.objectContaining({
          output: { type: "error-text", value: "denied with request" },
          toolCallId: "c-denied-with-req",
          type: "tool-result",
        }),
        expect.objectContaining({
          output: {
            type: "error-text",
            value: "Tool call execution denied.",
          },
          toolCallId: "c-denied-bare",
          type: "tool-result",
        }),
        expect.objectContaining({
          output: { type: "error-text", value: "timed out" },
          toolCallId: "c-failed-status",
          type: "tool-result",
        }),
        expect.objectContaining({
          output: {
            type: "json",
            value: { approved: false, reason: "legacy wrapper" },
          },
          toolCallId: "c-legacy-payload",
          type: "tool-result",
        }),
      ])
    );

    const counterStore = new MemorySessionStore();
    const counterSessions = new Sessions({ store: counterStore });
    await counterSessions.createSession({ id: "count-reason" });
    await counterSessions.appendMessage({
      parts: [{ text: "run it", type: "text" }],
      role: "user",
      sessionId: "count-reason",
    });
    await counterSessions.appendMessage({
      parts: [
        danger("c-big-reason"),
        {
          reason: "restricted ".repeat(60),
          status: "denied",
          toolCallId: "c-big-reason",
          type: "tool_result",
        },
      ],
      role: "assistant",
      sessionId: "count-reason",
    });
    const compactedReason: string[] = [];
    const reasonHarness = new SessionHarness({
      compaction: {
        keepTokens: 1,
        model: { contextWindow: 80, id: "tiny" },
        summarizer: {
          summarize: async (fold) => {
            compactedReason.push(await renderTranscript(fold));
            return "folded denied reason";
          },
        },
        window: { highWaterRatio: 1, reservedOutput: 0, safetyMarginRatio: 0 },
      },
      instructions: "x",
      model: scriptedModel([reply([say("after")])], []),
      sessionId: "count-reason",
      store: counterStore,
    });
    expect(
      text(await reasonHarness.generate("next")),
      "turn after counting reason"
    ).toBe("after");
    expect(
      compactedReason[0],
      "estimatingCounter counted tool_result reason and compacted it"
    ).toContain("restricted");
  });
});

describe("prompt caching per provider", () => {
  it("marks breakpoints or keys requests for the families that cache, and leaves the rest alone", async () => {
    const cases: [string, object, unknown, unknown, object?][] = [
      [
        "anthropic",
        { id: "m", provider: "anthropic" },
        undefined,
        { anthropic: { cacheControl: { type: "ephemeral" } } },
      ],
      [
        "claude via a gateway",
        { id: "anthropic/claude-x", provider: "gateway" },
        undefined,
        { anthropic: { cacheControl: { type: "ephemeral" } } },
      ],
      [
        "openai",
        { id: "m", provider: "openai" },
        { openai: { promptCacheKey: "cache" } },
        undefined,
      ],
      [
        "openai over its own options",
        { id: "o3", provider: "azure" },
        { openai: { promptCacheKey: "cache", reasoningSummary: "auto" } },
        undefined,
        { openai: { reasoningSummary: "auto" } },
      ],
      ["google", { id: "gemini-2", provider: "vertex" }, undefined, undefined],
      [
        "unknown with options",
        { id: "m", provider: "gateway" },
        { gateway: { order: ["a"] } },
        undefined,
        { gateway: { order: ["a"] } },
      ],
      ["unknown", { id: "mystery" }, undefined, undefined],
    ];
    for (const [label, route, request, breakpoint, providerOptions] of cases) {
      const model = scriptedModel([reply([say("ok")])], []);
      await new SessionHarness({
        instructions: "x",
        model: routed(model, route as never) as AgentModel,
        sessionId: "cache",
        ...(providerOptions
          ? { providerOptions: providerOptions as never }
          : {}),
      }).generate("hi");
      const [sent] = model.doStreamCalls;
      expect(sent?.providerOptions, `${label}: request`).toEqual(request);
      expect(
        sent?.prompt.at(-1)?.providerOptions,
        `${label}: breakpoint`
      ).toEqual(breakpoint);
    }
    const turn = scriptedModel([reply([say("ok")])], []);
    await new SessionHarness({
      instructions: "x",
      model: routed(turn, { id: "m", provider: "openai" }) as AgentModel,
      providerOptions: { openai: { store: false } },
      sessionId: "cache",
    }).generate("hi", { providerOptions: { openai: { user: "u1" } }, seed: 7 });
    expect(
      turn.doStreamCalls[0]?.providerOptions,
      "turn options merge"
    ).toEqual({
      openai: { promptCacheKey: "cache", store: false, user: "u1" },
    });
    expect(turn.doStreamCalls[0]?.seed, "turn settings pass through").toBe(7);
  });
});
