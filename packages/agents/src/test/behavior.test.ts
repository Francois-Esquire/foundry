import {
  AgentHarness,
  type AgentModel,
  createAgentPreset,
  type SessionEvent,
  SessionHarness,
  type SessionMessage,
  type SessionPart,
  SessionRevisionError,
  type SessionStore,
  Sessions,
  type TurnLease,
} from "@foundry/agents";
import {
  type AccessRequest,
  agentPrincipalMatcher,
  type Capability,
  capabilityToAccessRequest,
  capabilityToScope,
  createMemoryAuthorization,
  HOST_APPROVER,
} from "@foundry/agents/authorization";
import {
  createBuiltinCodingHarness,
  createHarnessQuestionTool,
  resolveHarnessQuestion,
  tagTool,
  transformStream,
} from "@foundry/agents/harness";
import { validateRemoteMcpUrl } from "@foundry/agents/mcp";
import {
  compact,
  type SessionChangeEvent,
  type SessionRole,
  type Summarizer,
} from "@foundry/agents/session";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { SqliteSessionStore } from "@foundry/agents/store/sqlite";
import { Output, tool } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createPermissiveAuthorization,
  grantCapability,
} from "./helpers/authorizer";
import {
  call,
  createScriptedMockModel,
  reply,
  type StreamResult,
  say,
  textGenerateResult,
  textStreamResult,
  toolCallStreamResult,
} from "./helpers/mock-language-model";
import { recordingStore } from "./helpers/recording-store";
import { libsqlDatabases } from "./helpers/sqlite";
import { finish, textDelta, toolCall, usage } from "./helpers/stream-parts";

const FOO_GLOBAL = /foo/g;
const FOO_IGNORING_CASE = /foo/i;

const sqlite = libsqlDatabases("memory");

const stores: readonly (readonly [string, () => Promise<SessionStore>])[] = [
  ["memory", () => Promise.resolve(new MemorySessionStore())],
  [
    "sqlite",
    async () =>
      new SqliteSessionStore({ database: await sqlite.open(), scope: "b" }),
  ],
];

const text = (t: string): SessionPart[] => [{ text: t, type: "text" }];

const labelOf = (m: SessionMessage): string =>
  m.parts[0]?.type === "text" ? m.parts[0].text : "";

function settableClock(start: number) {
  let now = start;
  return {
    clock: () => now,
    set: (at: number) => {
      now = at;
    },
  };
}

async function seed(sessions: Sessions, labels: string[], sessionId = "s") {
  if (!(await sessions.getSession(sessionId))) {
    await sessions.createSession({ id: sessionId });
  }
  const ids: string[] = [];
  for (const label of labels) {
    ids.push(
      (
        await sessions.appendMessage({
          parts: text(label),
          role: "user",
          sessionId,
        })
      ).id
    );
  }
  return ids;
}

function scripted(streams: StreamResult[], generations: string[] = []) {
  return new MockLanguageModelV4({
    doGenerate: () =>
      Promise.resolve(textGenerateResult(generations.shift() ?? "")),
    doStream: () => {
      const next = streams.shift();
      if (!next) {
        throw new Error("no stream scripted");
      }
      return Promise.resolve(next);
    },
  });
}

async function drain(stream: AsyncIterable<SessionEvent>) {
  const events: SessionEvent[] = [];
  for await (const event of stream) {
    events.push(event);
  }
  return events;
}

function row(
  id: string,
  role: SessionRole,
  parts: SessionPart[] = []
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

describe.each(stores)("Sessions on the %s store", (_, open) => {
  it("resumes, not resets, a session created again under its id", async () => {
    const sessions = new Sessions({ store: await open() });
    const first = await sessions.createSession({ id: "known", title: "Hello" });
    const kept = await sessions.appendMessage({
      parts: text("kept"),
      role: "user",
      sessionId: "known",
    });

    await expect(
      sessions.createSession({ id: "known", title: "Other" })
    ).resolves.toEqual({ ...first, revision: 1, updatedAt: kept.createdAt });
    await expect(sessions.listMessages("known")).resolves.toHaveLength(1);
  });

  it("never moves updatedAt backwards against a clock that steps back", async () => {
    const time = settableClock(10);
    const sessions = new Sessions({ clock: time.clock, store: await open() });
    await sessions.createSession({ id: "s" });
    const message = await sessions.appendMessage({
      parts: text("m1"),
      role: "user",
      sessionId: "s",
    });
    time.set(100);
    await sessions.updateSession("s", { title: "first" });
    await sessions.updateMessage(message.id, { status: "error" });
    time.set(50);
    const session = await sessions.updateSession("s", { title: "second" });
    const updated = await sessions.updateMessage(message.id, {
      status: "complete",
    });
    const late = await sessions.appendMessage({
      parts: text("late"),
      role: "user",
      sessionId: "s",
    });

    expect(session).toMatchObject({ title: "second", updatedAt: 100 });
    expect(updated).toMatchObject({ status: "complete", updatedAt: 100 });
    expect(late.createdAt).toBe(50);
    await expect(sessions.getSession("s")).resolves.toMatchObject({
      updatedAt: 100,
    });
  });

  it("stamps the session with each message it appends or folds, not with message updates", async () => {
    const time = settableClock(1000);
    const sessions = new Sessions({ clock: time.clock, store: await open() });
    await sessions.createSession({ id: "s" });
    time.set(2000);
    const [first] = await seed(sessions, ["m1"]);
    expect((await sessions.getSession("s"))?.updatedAt).toBe(2000);
    time.set(3000);
    const [second] = await seed(sessions, ["m2"]);
    time.set(4000);
    await sessions.updateMessage(first ?? "", { status: "error" });
    expect((await sessions.getSession("s"))?.updatedAt).toBe(3000);
    time.set(5000);
    await sessions.summarize({
      messageId: second ?? "",
      sessionId: "s",
      summary: { parts: text("S") },
    });
    expect((await sessions.getSession("s"))?.updatedAt).toBe(5000);
  });

  it("keeps what a caller handed over at the call, not what it changed after", async () => {
    const store = await open();
    const sessions = new Sessions({ store });
    const ids = await seed(sessions, ["m1", "m2"]);
    const input = {
      metadata: { model: { id: "before" } },
      parts: [{ text: "before", type: "text" as const }],
      role: "user" as SessionRole,
      sessionId: "s",
    };
    const appending = sessions.appendMessage(input);
    (input.parts[0] as { text: string }).text = "after";
    input.metadata.model.id = "after";
    input.role = "assistant";
    const appended = await appending;
    const update = {
      parts: [{ text: "before", type: "text" as const }],
      status: "error" as const,
    };
    const updating = sessions.updateMessage(ids[0] ?? "", update);
    (update.parts[0] as { text: string }).text = "after";
    await updating;
    const fold = {
      messageId: ids[1] ?? "",
      sessionId: "s",
      summary: { parts: [{ text: "summary before", type: "text" as const }] },
    };
    const folding = sessions.summarize(fold);
    (fold.summary.parts[0] as { text: string }).text = "summary after";
    fold.messageId = "nowhere";
    const folded = await folding;
    const rename = { title: "before" };
    const renaming = sessions.updateSession("s", rename);
    rename.title = "after";
    await renaming;

    await expect(store.getMessage(appended.id)).resolves.toMatchObject({
      metadata: { model: { id: "before" } },
      parts: text("before"),
      role: "user",
    });
    await expect(store.getMessage(ids[0] ?? "")).resolves.toMatchObject({
      parts: text("before"),
      status: "error",
    });
    expect(folded?.summary.parts).toEqual(text("summary before"));
    await expect(store.getSession("s")).resolves.toMatchObject({
      title: "before",
    });
  });

  it("keeps every message in its JSON form, on append, update and summary", async () => {
    class Point {
      readonly x = 1;
      readonly y = -0;
    }
    const handed = (): Pick<SessionMessage, "metadata" | "parts"> => ({
      metadata: {
        output: {
          at: new Date(0),
          gone: undefined,
          list: [undefined, Number.NaN, () => 1],
          map: new Map([["k", 1]]),
          point: new Point(),
          zero: -0,
        },
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      },
      parts: [
        {
          input: { link: new URL("https://example.com/a"), skip: undefined },
          name: "probe",
          providerOptions: { google: { infinite: Number.POSITIVE_INFINITY } },
          toolCallId: "c",
          type: "tool_call",
        },
        {
          isError: undefined,
          output: -0,
          toolCallId: "c",
          type: "tool_result",
        },
        { text: "kept as is: \u0000 and \uD800", type: "text" },
      ],
    });
    const kept = {
      metadata: {
        output: {
          at: "1970-01-01T00:00:00.000Z",
          list: [null, null, null],
          map: {},
          point: { x: 1, y: 0 },
          zero: 0,
        },
        usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
      },
      parts: [
        {
          input: { link: "https://example.com/a" },
          name: "probe",
          providerOptions: { google: { infinite: null } },
          toolCallId: "c",
          type: "tool_call",
        },
        { output: 0, toolCallId: "c", type: "tool_result" },
        { text: "kept as is: \u0000 and \uD800", type: "text" },
      ],
    };
    const store = await open();
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "s" });

    const appended = await sessions.appendMessage({
      ...handed(),
      role: "assistant",
      sessionId: "s",
    });
    expect(appended).toMatchObject(kept);
    await expect(store.getMessage(appended.id)).resolves.toStrictEqual(
      appended
    );
    const updated = await sessions.updateMessage(appended.id, {
      metadata: kept.metadata,
      parts: handed().parts,
    });
    expect(updated).toMatchObject(kept);
    const { output } = updated.parts[1] as { output?: number };
    expect(Object.is(output, 0)).toBe(true);
    const [marker] = await seed(sessions, ["marker"]);
    const result = await sessions.summarize({
      messageId: marker ?? "",
      sessionId: "s",
      summary: handed(),
    });
    expect(result?.summary).toMatchObject(kept);
    expect((await store.listMessages("s")).at(-1)).toStrictEqual(
      result?.summary
    );
  });

  it("names the path of a value with no JSON form, past holes and unreadable elements", async () => {
    const sessions = new Sessions({ store: await open() });
    await sessions.createSession({ id: "s" });
    const list: unknown[] = [1, 2, 3];
    Object.defineProperty(list, 1, {
      enumerable: true,
      get: () => {
        throw new Error("unreadable");
      },
    });
    const throwingToJson = {
      toJSON: () => {
        throw new Error("no json");
      },
    };
    const appendInput = (input: unknown) =>
      sessions.appendMessage({
        parts: [{ input, name: "p", toolCallId: "c", type: "tool_call" }],
        role: "user",
        sessionId: "s",
      });

    await expect(appendInput({ list })).rejects.toThrow(
      "parts[0].input.list[1] has no JSON form: unreadable"
    );
    // biome-ignore lint/suspicious/noSparseArray: the hole is the case.
    await expect(appendInput([1, , { n: 1n }])).rejects.toThrow(
      "parts[0].input[2].n has no JSON form"
    );
    await expect(appendInput({ "odd key": 1n })).rejects.toThrow(
      'parts[0].input["odd key"] has no JSON form'
    );
    await expect(appendInput(throwingToJson)).rejects.toThrow(
      "parts[0].input has no JSON form: no json"
    );
    await expect(sessions.listMessages("s")).resolves.toEqual([]);
  });

  it("patches metadata: null deletes a key, undefined keeps it, and a bad patch changes nothing", async () => {
    const sessions = new Sessions({ store: await open() });
    await sessions.createSession({ id: "s" });
    const message = await sessions.appendMessage({
      metadata: { model: { id: "gpt-5" }, output: { ok: true } },
      parts: text("hello"),
      role: "assistant",
      sessionId: "s",
    });

    await expect(
      sessions.updateMessage(message.id, { metadata: { output: Number.NaN } })
    ).rejects.toThrow(TypeError);
    await expect(
      sessions.updateMessage(message.id, { metadata: { output: undefined } })
    ).resolves.toMatchObject({
      metadata: { model: { id: "gpt-5" }, output: { ok: true } },
    });
    await expect(
      sessions.updateMessage(message.id, {
        metadata: {
          output: null,
          timing: { completedAt: 20, durationMs: 10, startedAt: 10 },
        },
      })
    ).resolves.toMatchObject({
      metadata: {
        model: { id: "gpt-5" },
        timing: { completedAt: 20, durationMs: 10, startedAt: 10 },
      },
    });
    const cleared = await sessions.updateMessage(message.id, {
      metadata: null,
    });
    expect(cleared).not.toHaveProperty("metadata");
    await expect(sessions.getMessage(message.id)).resolves.toEqual(cleared);
  });

  it("skips summarized messages and writes a summary with every flip it stands for in one commit", async () => {
    const { store, writes } = recordingStore(await open());
    const sessions = new Sessions({ store });
    const ids = await seed(sessions, ["m1", "m2", "m3", "m4"]);
    await sessions.updateMessage(ids[0] ?? "", { summarized: true });
    const seeded = writes.length;

    const result = await sessions.summarize({
      messageId: ids[2] ?? "",
      sessionId: "s",
      summary: { parts: text("S") },
    });

    expect(result?.summarizedIds).toEqual([ids[1]]);
    expect(
      writes.slice(seeded).map((w) => w.putMessages?.map((m) => m.id))
    ).toEqual([[ids[1], result?.summary.id]]);
    const again = await sessions.summarize({
      messageId: ids[3] ?? "",
      sessionId: "s",
      summary: { parts: text("S2") },
    });
    expect(again?.summarizedIds).toEqual([result?.summary.id, ids[2]]);
    expect((await sessions.activeMessages("s")).map(labelOf)).toEqual([
      "S2",
      "m4",
    ]);
  });

  it("skips a compaction whose folded messages changed while it was summarized", async () => {
    const store = await open();
    const sessions = new Sessions({ store });
    const ids = await seed(sessions, ["m1", "m2", "m3"]);
    const editing: Summarizer = {
      async summarize() {
        await sessions.updateMessage(ids[0] ?? "", { parts: text("edited") });
        return "SUMMARY";
      },
    };

    expect(await compact(store, editing, "s", ids[2] ?? "")).toBeNull();
    expect((await sessions.activeMessages("s")).map(labelOf)).toEqual([
      "edited",
      "m2",
      "m3",
    ]);
    const steady = await compact(
      store,
      { summarize: () => Promise.resolve("SUMMARY") },
      "s",
      ids[2] ?? ""
    );
    expect(steady?.summarizedIds).toEqual([ids[0], ids[1]]);
  });
});

describe("Sessions over records another writer left", () => {
  it("writes back records holding a field set to undefined without it", async () => {
    const inner = new MemorySessionStore();
    await inner.commit({
      putMessages: [
        {
          createdAt: 1,
          id: "m",
          metadata: undefined,
          parts: [],
          role: "user",
          sessionId: "s",
          status: "complete",
          summarized: undefined,
          updatedAt: 1,
        },
      ],
      putSessions: [
        {
          createdAt: 1,
          id: "s",
          parentMessageId: null,
          parentSessionId: null,
          recursionDepth: undefined,
          status: "active",
          title: null,
          updatedAt: 1,
        },
      ],
    });
    const { store, writes } = recordingStore(inner);
    const sessions = new Sessions({ store });

    await sessions.updateMessage("m", { status: "error" });
    await sessions.updateSession("s", { title: "t" });
    await sessions.appendMessage({ parts: [], role: "user", sessionId: "s" });

    const written = writes.flatMap((write) => [
      ...(write.putMessages ?? []),
      ...(write.putSessions ?? []),
    ]);
    expect(written).toHaveLength(5);
    for (const record of written) {
      expect(Object.values(record)).not.toContain(undefined);
    }
  });

  it("folds and restatuses a message it would not write now, and refuses only new parts that are no message", async () => {
    const legacy = {
      ...row("old", "user"),
      parts: [{ note: "kept", type: "legacy_note" }],
    } as unknown as SessionMessage;
    const store = new MemorySessionStore();
    await store.commit({
      putMessages: [legacy],
      putSessions: [
        {
          createdAt: 1,
          id: "s",
          parentMessageId: null,
          parentSessionId: null,
          status: "active",
          title: null,
          updatedAt: 1,
        },
      ],
    });
    const sessions = new Sessions({ store });
    const [marker] = await seed(sessions, ["now"]);

    await expect(
      sessions.updateMessage("old", { status: "error" })
    ).resolves.toMatchObject({ parts: legacy.parts, status: "error" });
    await expect(
      sessions.summarize({
        messageId: marker ?? "",
        sessionId: "s",
        summary: { parts: text("S") },
      })
    ).resolves.toMatchObject({ summarizedIds: ["old"] });
    await expect(
      sessions.updateMessage("old", {
        parts: [{ type: "legacy_note" }] as unknown as SessionPart[],
      })
    ).rejects.toThrow(
      'parts[0].type holds "legacy_note", which is no part type'
    );
  });

  it("refuses whole a write to the memory store whose events it cannot copy", async () => {
    const store = new MemorySessionStore();
    const unplain = {
      at: () => "now",
      id: "e",
      sessionId: "s",
      type: "session.created",
    } as unknown as SessionChangeEvent;

    await expect(
      store.commit({
        events: [unplain],
        putSessions: [
          {
            createdAt: 1,
            id: "s",
            parentMessageId: null,
            parentSessionId: null,
            status: "active",
            title: null,
            updatedAt: 1,
          },
        ],
      })
    ).rejects.toThrow();
    await expect(store.getSession("s")).resolves.toBeNull();
  });

  it("notices any change a caller's store reports during compaction, whatever values it holds", async () => {
    const cyclic = () => {
      const value: Record<string, unknown> = {};
      value.self = value;
      return value;
    };
    const twoCycle = () => {
      const inner: Record<string, unknown> = {};
      inner.self = inner;
      return { self: inner };
    };
    const regex = (lastIndex: number) =>
      Object.assign(new RegExp(FOO_GLOBAL), { lastIndex });
    const sparse = () => {
      const list: unknown[] = [];
      list.length = 2;
      return list;
    };
    const symbol = Symbol("k");
    const withExtra = <T extends object>(value: T) =>
      Object.assign(value, { extra: 1 });
    const pairs: [string, unknown, unknown][] = [
      ["a cycle reshaped", cyclic(), twoCycle()],
      ["a date with a new field", new Date(1000), withExtra(new Date(1000))],
      ["a date moved", new Date(1000), new Date(2000)],
      ["a regex advanced", regex(0), regex(2)],
      [
        "a regex reflagged",
        new RegExp(FOO_GLOBAL),
        new RegExp(FOO_IGNORING_CASE),
      ],
      [
        "bytes changed",
        new Uint8Array([1, 2, 3]).buffer,
        new Uint8Array([1, 2, 4]).buffer,
      ],
      ["bytes resized", new ArrayBuffer(2), new ArrayBuffer(3)],
      [
        "a view shifted",
        new Uint8Array([1, 2, 3]).subarray(1),
        new Uint8Array([9, 2, 4]).subarray(1),
      ],
      [
        "a map grown",
        new Map([["k", 1]]),
        new Map([
          ["k", 1],
          ["j", 2],
        ]),
      ],
      ["a map changed", new Map([["k", 1]]), new Map([["k", 2]])],
      ["a set changed", new Set([1, 2]), new Set([1, 3])],
      ["a set grown", new Set([1]), new Set([1, 2])],
      ["an error reworded", new Error("a"), new Error("b")],
      ["an error given a cause", new Error("a"), new Error("a", { cause: 1 })],
      [
        "an error's cause changed",
        new Error("a", { cause: 1 }),
        new Error("a", { cause: 2 }),
      ],
      ["a boxed number", new Object(1), new Object(2)],
      ["a boxed string", new Object("a"), new Object("b")],
      ["a boxed boolean", new Object(true), new Object(false)],
      ["a boxed bigint", new Object(1n), new Object(2n)],
      ["a hole filled", sparse(), [undefined, undefined]],
      ["an array lengthened", [1], [1, 2]],
      ["an array with a new field", [1], withExtra([1])],
      ["a symbol key", { [symbol]: 1 }, { [symbol]: 2 }],
      ["a key renamed", { a: 1 }, { b: 1 }],
      ["a key added", { a: 1 }, { a: 1, b: 2 }],
      ["a prototype changed", {}, Object.create(null)],
      ["a value retyped", { a: 1 }, 1],
      ["a number", Number.NaN, 0],
      ["signed zero", 0, -0],
    ];
    const steady: [string, () => unknown][] = [
      ["equal cycles", cyclic],
      ["equal dates", () => new Date(5)],
      [
        "equal maps",
        () =>
          new Map<string, unknown>([
            ["k", { v: 1 }],
            ["j", 2],
          ]),
      ],
      ["equal sets", () => new Set([{ v: 1 }, 2])],
      ["equal errors", () => new Error("a", { cause: new Error("b") })],
      ["equal views", () => new Uint16Array([1, 2])],
      ["equal bytes", () => new Uint8Array([7]).buffer],
      [
        "equal boxed values",
        () => [
          new Object(1),
          new Object("a"),
          new Object(true),
          new Object(1n),
          new Object(Symbol.for("s")),
        ],
      ],
      ["equal symbols", () => ({ [symbol]: [1] })],
      ["NaN", () => Number.NaN],
      ["a plain object", () => ({ a: [1, { b: 2 }] })],
    ];
    const run = async (before: unknown, after: () => unknown) => {
      let current = before;
      const history = (value: unknown) => [
        row("m1", "user", [
          { input: value, name: "probe", toolCallId: "c", type: "tool_call" },
        ]),
        row("m2", "user"),
      ];
      const store: SessionStore = {
        commit: () => Promise.resolve(),
        getMessage: () => Promise.resolve(null),
        getSession: () =>
          Promise.resolve({
            createdAt: 0,
            id: "s",
            parentMessageId: null,
            parentSessionId: null,
            status: "active",
            title: null,
            updatedAt: 0,
          }),
        listMessages: () => Promise.resolve(history(current)),
      };
      return await compact(
        store,
        {
          summarize: () => {
            current = after();
            return Promise.resolve("summary");
          },
        },
        "s",
        "m2"
      );
    };
    for (const [label, before, after] of pairs) {
      expect(await run(before, () => after), label).toBeNull();
    }
    for (const [label, make] of steady) {
      const outcome = await run(make(), make).catch((error: unknown) => error);
      expect(outcome, label).not.toBeNull();
    }
  });
});

describe("Sessions change events", () => {
  const recorded = () => {
    const { store, writes } = recordingStore(new MemorySessionStore());
    return { sessions: new Sessions({ store }), writes };
  };

  it("carries one event in each write that changes what a reader sees, and none otherwise", async () => {
    const { sessions, writes } = recorded();
    const session = await sessions.createSession({ id: "s", title: "kept" });
    const [first] = await seed(sessions, ["hi"]);
    const renamed = await sessions.updateSession("s", { title: "named" });
    await sessions.updateSession("s", { status: "archived" });
    const before = writes.length;
    await sessions.updateMessage(first ?? "", { status: "error" });
    await sessions.updateSession("s", { title: "named" });
    await sessions.updateSession("s", {});
    await sessions.createSession({ id: "s" });
    expect(
      writes.slice(before).map((w) => w.events),
      "no event for invisible writes"
    ).toEqual([undefined, undefined, undefined]);

    const events = writes.flatMap((w) => w.events ?? []);
    expect(events).toEqual([
      {
        at: new Date(session.createdAt).toISOString(),
        id: expect.any(String),
        sessionId: "s",
        type: "session.created",
      },
      {
        at: expect.any(String),
        id: expect.any(String),
        messageIds: [first],
        sessionId: "s",
        type: "session.messages.appended",
      },
      {
        at: new Date(renamed.updatedAt).toISOString(),
        id: expect.any(String),
        sessionId: "s",
        type: "session.updated",
      },
      expect.objectContaining({ type: "session.updated" }),
    ]);
    expect(new Set(events.map((e) => e.id)).size).toBe(events.length);

    const landed = await sessions.appendMessageIf(
      { parts: text("yes"), role: "user", sessionId: "s" },
      (history) => history.length === 1
    );
    expect(writes.at(-1)?.events).toEqual([
      expect.objectContaining({
        messageIds: [landed?.id],
        type: "session.messages.appended",
      }),
    ]);
  });

  it("keeps an event's id when the store runs the same work again", async () => {
    const inner = new MemorySessionStore();
    const seen: string[] = [];
    const reading = {
      getMessage: (id: string) => inner.getMessage(id),
      getSession: (id: string) => inner.getSession(id),
      listMessages: (sessionId: string) => inner.listMessages(sessionId),
    };
    const retrying: SessionStore = {
      ...reading,
      commit: (write) => {
        seen.push(...(write.events ?? []).map((event) => event.id));
        return inner.commit(write);
      },
      transaction: async (work) => {
        await work({
          ...reading,
          commit: (write) => {
            seen.push(...(write.events ?? []).map((event) => event.id));
            return Promise.resolve();
          },
        });
        return work(retrying);
      },
    };
    const sessions = new Sessions({ store: retrying });
    await sessions.createSession({ id: "s" });
    await seed(sessions, ["hi"]);
    await sessions.updateSession("s", { title: "t" });

    expect(seen).toHaveLength(6);
    expect(new Set(seen).size).toBe(3);
  });
});

describe("a turn's values the session keeps", () => {
  async function harnessWithTool(
    output: unknown,
    streaming = false,
    preliminary: readonly unknown[] = []
  ) {
    const authorization = createMemoryAuthorization();
    await grantCapability(authorization, "agent", {
      kind: "tool.call",
      source: "declared",
      tool: "probe",
    });
    const store = new MemorySessionStore();
    const harness = new SessionHarness({
      authorization,
      instructions: "x",
      model: scripted([
        reply([call("call-1", "probe", {})]),
        reply([say("done")]),
      ]),
      sessionId: "s",
      store,
      tools: {
        probe: tool({
          execute: streaming
            ? async function* () {
                yield* preliminary;
                yield output;
              }
            : () => output,
          inputSchema: z.object({}),
        }),
      },
    });
    return { harness, store };
  }
  const results = (messages: SessionMessage[]) =>
    messages.flatMap((m) => m.parts.filter((p) => p.type === "tool_result"));

  it("keeps only a streaming tool's final output, allowing progress with no JSON form", async () => {
    const { harness, store } = await harnessWithTool({ count: 1 }, true, [
      { count: 1n },
    ]);
    const progress: unknown[] = [];
    const reply_ = await harness.generate("go", {
      onToolResult: (event) => progress.push(event.output),
    });
    expect(reply_.status).toBe("complete");
    expect(progress).toContainEqual({ count: 1n });
    expect(results(await store.listMessages("s"))).toEqual([
      { output: { count: 1 }, toolCallId: "call-1", type: "tool_result" },
    ]);
  });

  it("keeps a tool output in its JSON form", async () => {
    const { harness, store } = await harnessWithTool({
      at: new Date(0),
      cleanup: () => undefined,
      link: new URL("https://example.com/a"),
    });
    expect((await harness.generate("go")).status).toBe("complete");
    expect(results(await store.listMessages("s"))).toEqual([
      {
        output: {
          at: "1970-01-01T00:00:00.000Z",
          link: "https://example.com/a",
        },
        toolCallId: "call-1",
        type: "tool_result",
      },
    ]);
  });

  it.each([false, true])(
    "fails the turn loudly when a tool output has no JSON form, streaming=%s",
    async (streaming) => {
      const { harness, store } = await harnessWithTool(
        { count: 1n },
        streaming
      );
      const errors: string[] = [];
      const reply_ = await harness.generate("go", {
        onError: (error) => errors.push(error.message),
      });
      const why = expect.stringContaining(
        'Tool "probe" (call call-1) returned a value with no JSON form'
      );
      expect(reply_.status).toBe("error");
      expect(reply_.parts).toContainEqual({ message: why, type: "error" });
      expect(errors).toContainEqual(why);
      const history = await store.listMessages("s");
      expect(history.map((m) => [m.role, m.status])).toEqual([
        ["user", "complete"],
        ["assistant", "error"],
      ]);
      expect(results(history)).toEqual([
        {
          isError: true,
          output: why,
          toolCallId: "call-1",
          type: "tool_result",
        },
      ]);
    }
  );

  it("keeps a structured output in its JSON form, and refuses one with none", async () => {
    const store = new MemorySessionStore();
    const harness = new SessionHarness({
      instructions: "x",
      model: scripted([
        reply([say('{"site":"https://example.com/"}')]),
        reply([say('{"count":"7"}')]),
        reply([say('{"name":"Ada"}')]),
      ]),
      sessionId: "s",
      store,
    });
    const site = harness.stream("which site?", {
      output: Output.object({
        schema: z.object({ site: z.string().transform((s) => new URL(s)) }),
      }),
    });
    await expect(site.output).resolves.toEqual({
      site: new URL("https://example.com/"),
    });
    expect((await site.message).metadata?.output).toEqual({
      site: "https://example.com/",
    });

    const count = harness.stream("how many?", {
      output: Output.object({
        schema: z.object({ count: z.string().transform((s) => BigInt(s)) }),
      }),
    });
    await expect(count.output).rejects.toThrow(
      "The turn's structured output has no JSON form"
    );
    expect((await count.message).status).toBe("complete");
    expect((await count.message).metadata?.output).toBeUndefined();

    const invalid = harness.stream("who?", {
      output: Output.object({
        schema: z.object({ age: z.number(), name: z.string() }),
      }),
    });
    await expect(invalid.output).rejects.toThrow();
    expect((await invalid.message).status).toBe("complete");
    await expect(store.listMessages("s")).resolves.toHaveLength(6);
  });

  it("fails a turn whose reply the store refuses, reporting it once and leaking no rejection", async () => {
    const inner = new MemorySessionStore();
    const { store } = recordingStore(inner, (write) => {
      if (write.putMessages?.some((m) => m.role === "assistant")) {
        throw new Error("disk full");
      }
    });
    const harness = new SessionHarness({
      instructions: "x",
      model: scripted([reply([say("hi")]), reply([say("hi")])]),
      sessionId: "s",
      store,
    });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const errors: string[] = [];
      let finished = false;
      const turn = harness.stream("go", {
        onError: (error) => errors.push(error.message),
        onFinish: () => {
          finished = true;
        },
      });
      const events = await drain(turn);
      const message = await turn.message;
      const why = "The session could not keep the turn's reply: disk full";
      expect(message).toMatchObject({ sessionId: "s", status: "error" });
      expect(message.parts.at(-1)).toEqual({ message: why, type: "error" });
      expect(errors).toEqual([why]);
      expect(finished).toBe(false);
      expect(events.map((e) => e.type)).not.toContain("finish");
      await expect(turn.outcome).resolves.toBe("failed");
      expect((await harness.generate("again")).status).toBe("error");
      expect(
        (await inner.listMessages("s")).map((m) => [m.role, m.status])
      ).toEqual([
        ["user", "complete"],
        ["user", "complete"],
      ]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("fails a driver's turn when Sessions cannot keep the reply, naming the path", async () => {
    const sessions = new Sessions();
    await sessions.createSession({ id: "s" });
    const errors: string[] = [];
    const turn = transformStream(
      (async function* () {
        await Promise.resolve();
        yield toolCall("call-1", "probe", { count: 1n });
        yield finish(usage({}));
      })(),
      {
        commit: (message) =>
          sessions.appendMessage({
            parts: message.parts,
            role: "assistant",
            sessionId: "s",
          }),
        handlers: { onError: (error) => errors.push(error.message) },
      }
    );
    await drain(turn);
    expect((await turn.message).status).toBe("error");
    expect(errors).toContainEqual(
      expect.stringContaining("parts[0].input.count has no JSON form")
    );
    await expect(sessions.listMessages("s")).resolves.toEqual([]);
  });

  it("keeps a tool call whose input and provider metadata hold -0, as 0, in SQLite", async () => {
    const store = new SqliteSessionStore({
      database: await sqlite.open(),
      scope: "s",
    });
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "s" });
    const turn = transformStream(
      (async function* () {
        await Promise.resolve();
        yield {
          ...toolCall("call-1", "probe", { at: [JSON.parse("-0")], n: -0 }),
          providerMetadata: { google: { thoughtSignature: "sig", weight: -0 } },
        };
        yield textDelta("done");
        yield finish(
          usage({ inputTokens: 1, outputTokens: 1, totalTokens: 2 })
        );
      })(),
      {
        commit: (message) =>
          sessions.appendMessage({
            metadata: message.metadata,
            parts: message.parts,
            role: "assistant",
            sessionId: "s",
            status: message.status,
          }),
        sessionId: "s",
      }
    );
    await drain(turn);
    const reply_ = await turn.message;
    expect(reply_.status).toBe("complete");
    const [kept] = await store.listMessages("s");
    expect(kept).toStrictEqual(reply_);
    expect(kept?.parts[0]).toStrictEqual({
      input: { at: [0], n: 0 },
      name: "probe",
      providerOptions: { google: { thoughtSignature: "sig", weight: 0 } },
      toolCallId: "call-1",
      type: "tool_call",
    });
  });
});

describe("approvals across turns", () => {
  async function pending(store: MemorySessionStore, executed = false) {
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "s" });
    await seed(sessions, ["do it"]);
    await sessions.appendMessage({
      parts: [
        {
          input: { target: "prod" },
          name: "dangerous",
          toolCallId: "c1",
          type: "tool_call",
        },
        {
          approvalId: "a1",
          capability: { kind: "mcp.tool", serverId: "s", tool: "dangerous" },
          input: { target: "prod" },
          name: "dangerous",
          toolCallId: "c1",
          type: "tool_approval_request",
        },
        ...(executed
          ? [
              {
                output: "did it",
                toolCallId: "c1",
                type: "tool_result" as const,
              },
            ]
          : []),
      ],
      role: "assistant",
      sessionId: "s",
    });
    return sessions;
  }
  const answer = (approved: boolean, scope?: "always") => ({
    parts: [
      {
        approvalId: "a1",
        approved,
        type: "tool_approval_response" as const,
        ...(scope ? { scope } : {}),
      },
    ],
  });
  const dangerous = (
    ran: string[],
    needsApproval: boolean | (() => boolean) = true
  ) =>
    tool({
      execute: ({ target }: { target: string }) => {
        ran.push(target);
        return `did ${target}`;
      },
      inputSchema: z.object({ target: z.string() }),
      needsApproval,
    });

  it("runs an approved call once, even once the tool no longer asks, and refuses a second answer", async () => {
    const store = new MemorySessionStore();
    const sessions = await pending(store);
    const ran: string[] = [];
    const harness = new SessionHarness({
      instructions: "x",
      model: scripted([reply([say("done")])]),
      sessionId: "s",
      store,
      tools: { dangerous: dangerous(ran, () => false) },
    });
    const done = await harness.generate(answer(true, "always"));
    expect(ran).toEqual(["prod"]);
    expect(done.parts).toContainEqual({
      output: "did prod",
      toolCallId: "c1",
      type: "tool_result",
    });
    expect((await sessions.listMessages("s")).map((m) => m.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
    ]);
    const twice = await harness.generate(answer(false));
    expect(twice.parts.at(-1)).toEqual({
      message: 'Approval "a1" already has a response',
      type: "error",
    });
  });

  it("refuses an answer for a call that already ran, and runs nothing for a denial", async () => {
    const executed = new MemorySessionStore();
    await pending(executed, true);
    const ran: string[] = [];
    const late = await new SessionHarness({
      instructions: "x",
      model: scripted([]),
      sessionId: "s",
      store: executed,
      tools: { dangerous: dangerous(ran) },
    }).generate(answer(true));
    expect(late.parts.at(-1)).toEqual({
      message: 'Tool call "c1" already executed',
      type: "error",
    });

    const denied = new MemorySessionStore();
    await pending(denied);
    const model = scripted([reply([say("understood")])]);
    const reply_ = await new SessionHarness({
      instructions: "x",
      model,
      sessionId: "s",
      store: denied,
      tools: { dangerous: dangerous(ran) },
    }).generate(answer(false));
    expect(ran).toEqual([]);
    expect(reply_.status).toBe("complete");
    expect(JSON.stringify(model.doStreamCalls[0]?.prompt)).toContain(
      "Tool call execution denied."
    );
  });

  it("keeps asking for a call once it has asked, even when authorization now allows it", async () => {
    const authorization = createMemoryAuthorization();
    await grantCapability(authorization, "agent", {
      kind: "tool.call",
      source: "declared",
      tool: "always_ask",
    });
    const ran: string[] = [];
    const harness = new SessionHarness({
      authorization,
      instructions: "x",
      model: scripted([
        reply([
          call("c1", "always_ask", { target: "x" }),
          call("c2", "asks_by_rule", { target: "y" }),
        ]),
      ]),
      sessionId: "s",
      tools: {
        always_ask: dangerous(ran, true),
        asks_by_rule: dangerous(ran, () => true),
      },
    });
    const turn = harness.stream("go");
    await drain(turn);
    expect(await turn.outcome).toBe("awaiting-approval");
    expect(ran).toEqual([]);
  });
});

describe("a harness's identity", () => {
  it("scopes the first tool call by a session id minted at construction, so a session approval can be granted", async () => {
    const authorization = createMemoryAuthorization();
    const requests: AccessRequest[] = [];
    const check = authorization.check.bind(authorization);
    authorization.check = (request) => {
      requests.push(request);
      return check(request);
    };
    const store = new MemorySessionStore();
    const harness = new SessionHarness({
      authorization,
      instructions: "x",
      model: scripted([reply([call("c1", "probe", {})]), reply([say("done")])]),
      store,
      tools: {
        probe: tool({ execute: () => "ok", inputSchema: z.object({}) }),
      },
    });
    await harness.generate("go");

    const [first] = requests;
    expect(first?.sessionId).toBe(harness.sessionId);
    expect(await store.getSession(harness.sessionId)).toBeTruthy();
    if (!first) {
      throw new Error("the tool call was never authorized");
    }
    await authorization.grant({
      holder: {
        kind: "exact",
        principal: { id: first.principal.id, kind: first.principal.kind },
      },
      issuer: HOST_APPROVER,
      requestedBy: first.principal,
      scope: {
        action: first.action,
        target: { kind: "exact", value: first.target },
      },
      sessionId: first.sessionId,
    });
    await expect(authorization.check(first)).resolves.toMatchObject({
      kind: "allow",
    });
  });

  it("adopts an id the host already filed, and mints one for an empty id", async () => {
    const inner = new MemorySessionStore();
    const filed = await new Sessions({ store: inner }).createSession({
      id: "filed",
      title: "host",
    });
    const { store, writes } = recordingStore(inner);
    await new SessionHarness({
      instructions: "x",
      model: scripted([reply([say("hi")])]),
      sessionId: "filed",
      store,
    }).generate("go");
    expect(writes.every((w) => w.putMessages !== undefined)).toBe(true);
    for (const [index, record] of writes
      .flatMap((w) => w.putSessions ?? [])
      .entries()) {
      expect(record).toEqual({
        ...filed,
        revision: index + 1,
        updatedAt: record.updatedAt,
      });
    }

    const settings = { instructions: "x", model: scripted([]), sessionId: "" };
    const a = new SessionHarness(settings);
    const b = new SessionHarness(settings);
    expect(a.sessionId).not.toBe("");
    expect(a.sessionId).not.toBe(b.sessionId);
  });

  it("files its session again on the next turn after filing it failed", async () => {
    const inner = new MemorySessionStore();
    let failures = 1;
    const store: SessionStore = {
      commit: (write) => inner.commit(write),
      getMessage: (id) => inner.getMessage(id),
      getSession: (id) => {
        if (failures > 0) {
          failures -= 1;
          return Promise.reject(new Error("store offline"));
        }
        return inner.getSession(id);
      },
      listMessages: (id) => inner.listMessages(id),
    };
    const harness = new SessionHarness({
      instructions: "x",
      model: scripted([reply([say("back")])]),
      sessionId: "s",
      store,
    });
    const failed = await harness.generate("first");
    expect(failed.parts.at(-1)).toEqual({
      message: "store offline",
      type: "error",
    });
    const back = await harness.generate("second");
    expect(back.status).toBe("complete");
    expect((await inner.listMessages("s")).map(labelOf)).toEqual([
      "second",
      "back",
    ]);
  });

  it("derives one invocation id per call, scoped by agent and session", async () => {
    const authorization = createMemoryAuthorization();
    const ids: (string | undefined)[] = [];
    const check = authorization.check.bind(authorization);
    authorization.check = (request) => {
      ids.push(request.invocationId);
      return check(request);
    };
    for (const [agentId, sessionId] of [
      ["agent-a", "s1"],
      ["agent-a", "s1"],
      ["agent-b", "s1"],
      ["agent-a", "s2"],
    ] as const) {
      const harness = new AgentHarness({
        agentId,
        authorization,
        instructions: "x",
        model: scripted([reply([call("call-1", "probe", {})])]),
        sessionId,
        tools: {
          probe: tool({ execute: () => "ok", inputSchema: z.object({}) }),
        },
      });
      await Array.fromAsync((await harness.stream({ prompt: "go" })).parts);
    }
    expect(new Set(ids)).toEqual(
      new Set(["agent-a:s1:call-1", "agent-b:s1:call-1", "agent-a:s2:call-1"])
    );
  });

  it("lets the later of two tools under one name win, tagged or not", () => {
    const named = (description: string) =>
      tool({ description, execute: () => "ok", inputSchema: z.object({}) });
    const harness = new AgentHarness({
      instructions: "x",
      model: scripted([]),
      tools: {
        ...{ dup: named("first") },
        ...{ dup: tagTool(named("second"), { source: "skill" }) },
      },
    });
    expect(harness.agent.tools.dup?.description).toBe("second");
  });

  it("never asks a live permission callback for what authorization denies", async () => {
    const authorization = createMemoryAuthorization();
    await authorization.restrict({
      kind: "deny",
      reason: "Denied by capability kind policy.",
      scope: { action: "tool.call", target: { kind: "any" } },
    });
    let asked = false;
    const ran: string[] = [];
    const harness = new AgentHarness({
      authorization,
      instructions: "x",
      model: scripted([reply([call("c1", "bash", { command: "ls" })])]),
      permission: () => {
        asked = true;
        return Promise.resolve({ behavior: "allow" });
      },
      tools: {
        bash: tool({
          execute: ({ command }: { command: string }) => {
            ran.push(command);
            return "ok";
          },
          inputSchema: z.object({ command: z.string() }),
        }),
      },
    });
    const outputs: unknown[] = [];
    for await (const part of (await harness.stream({ prompt: "go" })).parts) {
      if (part.type === "tool-result") {
        outputs.push(part.output);
      }
    }
    expect(asked).toBe(false);
    expect(ran).toEqual([]);
    expect(outputs).toEqual([
      { approved: false, reason: "Denied by capability kind policy." },
    ]);
  });
});

describe("agent presets", () => {
  const model = (streams: StreamResult[] = [reply([say("ok")])]) =>
    scripted(streams, ["done"]) as unknown as AgentModel;

  it("keeps a one-off agent's session correlation without writing history", async () => {
    for (const factory of [false, true]) {
      const { store, writes } = recordingStore(new MemorySessionStore());
      const observed: string[] = [];
      const observe = ({ sessionId }: { sessionId: string }) => {
        observed.push(sessionId);
        return null;
      };
      const source = factory
        ? () => ({ model: model(), observe, store })
        : { model: () => model(), observe, store };
      const agent = await createAgentPreset(
        { id: "one-off", prompt: "Work once." },
        source
      ).createAgent({ sessionId: "existing" });
      await agent.generate({ prompt: "go" });
      expect(observed, `factory ${factory}`).toEqual(["existing"]);
      expect(writes, `factory ${factory}`).toEqual([]);
    }
  });

  it("applies spec and invocation settings, and keeps the host's authorization and model", async () => {
    const shared = scripted([reply([say("session")])], ["direct"]);
    const authorization = createMemoryAuthorization();
    const preset = createAgentPreset(
      {
        id: "settings",
        prompt: "Configured prompt",
        settings: {
          authorization: null,
          maxOutputTokens: 42,
          model: null,
          temperature: 0.2,
        } as never,
      },
      (context) => ({
        authorization,
        instructions: context.instructions,
        model: shared,
        temperature: 0.1,
      })
    );
    const direct = await preset.createAgent({ settings: { temperature: 0.3 } });
    expect(direct.authorization).toBe(authorization);
    expect(direct.model).toBe(shared);
    await direct.generate({ prompt: "go" });
    const session = await preset.createSession({
      settings: { temperature: 0.4 },
    });
    await session.generate("go");
    expect(shared.doGenerateCalls[0]).toMatchObject({
      maxOutputTokens: 42,
      temperature: 0.3,
    });
    expect(shared.doStreamCalls[0]).toMatchObject({
      maxOutputTokens: 42,
      temperature: 0.4,
    });
    expect(shared.doStreamCalls[0]?.prompt[0]).toEqual({
      content: "Configured prompt",
      role: "system",
    });
  });

  it("keeps a factory's session defaults unless the invocation overrides them", async () => {
    for (const override of [false, true]) {
      const store = new MemorySessionStore();
      const overrideStore = new MemorySessionStore();
      const harness = await createAgentPreset(
        { id: "configured", prompt: "" },
        () => ({
          model: model(),
          sessionId: "default-session",
          store,
        })
      ).createSession(
        override ? { sessionId: "invoked", sessionStore: overrideStore } : {}
      );
      const expected = override ? overrideStore : store;
      const sessionId = override ? "invoked" : "default-session";
      expect(harness.store).toBe(expected);
      expect(harness.sessionId).toBe(sessionId);
      await harness.generate("go");
      expect(await expected.getSession(sessionId)).toBeTruthy();
    }
  });

  it("resolves compaction from the spec, the factory, and the invocation", async () => {
    const cases: [string, object, object, number][] = [
      ["spec over factory", { compaction: { keepTokens: 1 } }, {}, 1],
      [
        "invocation turns it off",
        { compaction: { keepTokens: 1 } },
        { compaction: false },
        0,
      ],
      ["spec turns it off", { compaction: false }, {}, 0],
      ["factory alone", {}, {}, 1],
    ];
    for (const [label, session, context, folds] of cases) {
      let summarized = 0;
      const preset = createAgentPreset(
        { id: "compaction", prompt: "", session } as never,
        () => ({
          compaction: {
            keepTokens: 1,
            model: { contextWindow: 100, id: "small" },
            summarizer: {
              summarize: () => {
                summarized += 1;
                return Promise.resolve("RECAP");
              },
            },
            window: {
              highWaterRatio: 1,
              reservedOutput: 0,
              safetyMarginRatio: 0,
            },
          },
          model: model([
            reply([say("first")], { input: 200 }),
            reply([say("second")]),
          ]),
        })
      );
      const harness = await preset.createSession(context);
      await harness.generate("first");
      await harness.generate("second");
      expect(summarized, label).toBe(folds);
    }
  });

  it("binds domain context, invocation overrides, and execution in both harnesses", async () => {
    const seen: unknown[] = [];
    const authorization = createMemoryAuthorization();
    await grantCapability(authorization, "domain", {
      kind: "tool.call",
      source: "declared",
      tool: "probe",
    });
    const { store, writes } = recordingStore(new MemorySessionStore());
    const preset = createAgentPreset(
      { id: "domain", prompt: "Shared", tools: ["probe"] },
      {
        authorization,
        model: () =>
          scripted(
            [reply([call("session", "probe", {})]), reply([say("done")])],
            []
          ) as unknown as AgentModel,
        store,
        tools: (names, context) => {
          expect(names).toEqual(["probe"]);
          expect(context.surfaceContext).toBeDefined();
          return Promise.resolve({
            probe: tool({
              execute: (_input, options) => {
                seen.push(options.context);
                return "ok";
              },
              inputSchema: z.object({}),
            }),
          });
        },
        toolsContext: { db: "bound-db", setting: "default" },
      }
    );
    const execution = { runId: "run", signal: new AbortController().signal };
    await preset.createAgent({ surfaceContext: { artifactId: "a" } });
    expect(writes).toEqual([]);
    const harness = await preset.createSession({
      execution,
      surfaceContext: { artifactId: "b" },
      toolsContext: { setting: "invocation" },
    });
    await harness.generate("go");
    expect(seen).toEqual([
      {
        db: "bound-db",
        execution,
        sessionId: harness.sessionId,
        setting: "invocation",
      },
    ]);
    expect(await store.getSession(harness.sessionId)).toBeTruthy();
  });
});

describe("agent capabilities under authorization", () => {
  it("allows only what a grant names, for its holder, while it stands", async () => {
    const web = { domain: "example.com", kind: "web.fetch" } as const;
    const command = {
      command: { id: "start", version: 1 },
      domain: "runs",
      effect: "write",
      kind: "domain.command",
      target: { projectId: "p1", scope: "s1" },
    } as const;
    const authorization = createMemoryAuthorization();
    const check = (agentId: string, capability: Capability) =>
      authorization
        .check(capabilityToAccessRequest({ agentId, capability }))
        .then((decision) => decision.kind);

    expect(await check("chat", web), "asks by default").toBe("ask");
    const webGrant = await grantCapability(authorization, "chat", web);
    await grantCapability(authorization, "chat", command);
    expect(await check("chat", web), "the holder").toBe("allow");
    expect(await check("canvas", web), "another agent").toBe("ask");
    expect(await check("chat", command), "the granted command").toBe("allow");
    for (const neighbour of [
      { ...command, target: { projectId: "p2", scope: "s1" } },
      { ...command, target: { projectId: "p1", scope: "s2" } },
      { ...command, effect: "read" },
      { ...command, command: { id: "start", version: 2 } },
    ] as const) {
      expect(await check("chat", neighbour), JSON.stringify(neighbour)).toBe(
        "ask"
      );
    }
    await authorization.restrict({
      holder: agentPrincipalMatcher("chat"),
      kind: "deny",
      reason: "Blocked by the host.",
      scope: capabilityToScope(command),
    });
    expect(await check("chat", command), "a deny over held authority").toBe(
      "deny"
    );
    await authorization.revoke({ grantId: webGrant.id, kind: "grant" });
    expect(await check("chat", web), "after revocation").toBe("ask");
  });

  it("spends a one-shot grant at authorize, not at check, and activates a pending one on approval", async () => {
    const web = { domain: "example.com", kind: "web.fetch" } as const;
    const authorization = createMemoryAuthorization();
    await grantCapability(authorization, "chat", web, { usesRemaining: 1 });
    const request = (invocationId: string) =>
      capabilityToAccessRequest({
        agentId: "chat",
        capability: web,
        invocationId,
      });

    expect((await authorization.check(request("call-1"))).kind).toBe("allow");
    expect((await authorization.check(request("call-1"))).kind).toBe("allow");
    const spent = await authorization.authorize(request("call-1"), "call-1", {
      openPending: false,
    });
    expect(spent.kind).toBe("permitted");
    if (spent.kind === "permitted") {
      spent.permit.release();
    }
    expect(
      (
        await authorization.authorize(request("call-2"), "call-2", {
          openPending: false,
        })
      ).kind
    ).toBe("denied");

    const pending = await authorization.authorize(request("call-3"), "call-3");
    if (pending.kind !== "pending") {
      throw new Error("expected a pending grant");
    }
    await authorization.approve(pending.grant.id, {
      approver: HOST_APPROVER,
      rootAuthority: true,
      usesRemaining: 1,
    });
    const approved = await authorization.authorize(
      request("call-3"),
      "call-3",
      {
        openPending: false,
      }
    );
    expect(approved.kind).toBe("permitted");
    if (approved.kind === "permitted") {
      approved.permit.release();
    }
  });
});

function nonTransactionalStore(inner: MemorySessionStore): SessionStore {
  return {
    commit: (write) => inner.commit(write),
    getMessage: (id) => inner.getMessage(id),
    getMessages: (ids) => inner.getMessages(ids),
    getSession: (id) => inner.getSession(id),
    listActiveMessages: (sessionId) => inner.listActiveMessages(sessionId),
    listMessages: (sessionId) => inner.listMessages(sessionId),
    listMessagesPage: (sessionId, query) =>
      inner.listMessagesPage(sessionId, query),
  };
}

describe("cross-isolate CAS fencing, TurnLease, and part-policy regressions", () => {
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
    expect(await inner.listMessages("s-append-race")).toHaveLength(2);
    expect((await inner.getSession("s-append-race"))?.revision).toBe(2);
  });

  it("enforces TurnLease across two SessionHarness isolates sharing a store", async () => {
    const store = new MemorySessionStore();
    const activeSessions = new Set<string>();
    const releases: string[] = [];
    const lease: TurnLease = {
      acquire({ sessionId }) {
        if (activeSessions.has(sessionId)) {
          return Promise.reject(
            new Error(`Turn lease already held for session "${sessionId}"`)
          );
        }
        activeSessions.add(sessionId);
        let released = false;
        return Promise.resolve({
          release() {
            if (!released) {
              released = true;
              activeSessions.delete(sessionId);
              releases.push(sessionId);
            }
            return Promise.resolve();
          },
        });
      },
    };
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
    await vi.waitFor(() => expect(activeSessions.has("leased")).toBe(true));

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
    expect(activeSessions.size).toBe(0);
    expect(releases).toEqual(["leased"]);

    const resumed = await isolateB.generate("two-retry");
    expect(resumed.status).toBe("complete");
    await isolateA.detach();
    await isolateB.detach();
  });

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

  it.each(stores)(
    "preserves __proto__ keys in expectedRevision and rejects stale writes on the %s store",
    async (_, open) => {
      const store = await open();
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
      ).rejects.toThrow(SessionRevisionError);
    }
  );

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

    const replyMsg = await harness.generate("produce huge");
    expect(replyMsg.status).toBe("error");
    expect(
      replyMsg.parts.some(
        (part) => part.type === "error" && part.message.includes("maxPartBytes")
      )
    ).toBe(true);
    const messages = await store.listMessages(session.id);
    expect(JSON.stringify(messages)).not.toContain(huge);
  });

  it("rejects mismatched toolCallId from externalizePart and preserves deferred question identity through truncation", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    const session = await sessions.createSession({ title: "part-policy" });

    const badExternalize = transformStream(
      (async function* () {
        yield {
          input: {},
          output: "x".repeat(200),
          toolCallId: "call-7",
          toolName: "lookup",
          type: "tool-result",
        };
        yield finish();
      })(),
      {
        partPolicy: {
          externalizePart: () => ({
            output: { ref: "ok" },
            toolCallId: "call-8",
            type: "tool_result",
          }),
          maxPartBytes: 80,
        },
        sessionId: session.id,
      }
    );
    const failed = await badExternalize.message;
    expect(failed.status).toBe("error");
    expect(
      failed.parts.some(
        (part) => part.type === "error" && part.message.includes("toolCallId")
      )
    ).toBe(true);

    const askUser = createHarnessQuestionTool({
      mode: "live",
      question: () =>
        Promise.resolve({
          deferred: true,
          outcome: "declined",
          questionId: "q-trunc",
          reason: "x".repeat(500),
        }),
      sessionId: session.id,
    });
    const model = createScriptedMockModel({
      stream: [
        toolCallStreamResult("q-trunc", "ask_user", {
          questions: [
            {
              header: "Env",
              id: "env",
              multiSelect: false,
              options: [
                { description: "Staging", label: "staging" },
                { description: "Prod", label: "prod" },
              ],
              question: "Which environment should we deploy to?",
            },
          ],
        }),
      ],
    });
    const harness = new SessionHarness({
      authorization: await createPermissiveAuthorization(),
      maxPartBytes: 400,
      model,
      sessionId: session.id,
      store,
      tools: { ask_user: askUser },
    });
    const turn = harness.stream("ask");
    expect(await turn.outcome).toBe("awaiting-question");

    await expect(
      resolveHarnessQuestion(
        { harness: "native", store },
        session.id,
        "q-trunc",
        {
          answers: { env: [] },
          outcome: "answered",
        }
      )
    ).rejects.toThrow("Invalid host question response.");

    const resolved = await resolveHarnessQuestion(
      { harness: "native", store },
      session.id,
      "q-trunc",
      { answers: { env: ["staging"] }, outcome: "answered" }
    );
    expect(resolved.outcome).toBe("answered");
  });

  it("unblocks maxBuffer: 1 on signal abort, rejects invalid maxBuffer before side effects, and lets builtin coding generate complete", async () => {
    const store = new MemorySessionStore();
    let released = 0;
    let acquired = 0;
    const turnLease: TurnLease = {
      acquire: () => {
        acquired += 1;
        return Promise.resolve({
          release: () => {
            released += 1;
            return Promise.resolve();
          },
        });
      },
    };
    const model = createScriptedMockModel({
      stream: [textStreamResult("one two three"), textStreamResult("a b c")],
    });
    const harness = new SessionHarness({
      maxBuffer: 1,
      model,
      sessionId: "s-buf",
      store,
      turnLease,
    });

    expect(() => harness.stream("bad", { maxBuffer: 0 })).toThrow(RangeError);
    expect(acquired).toBe(0);
    expect(await store.listMessages("s-buf")).toHaveLength(0);

    const controller = new AbortController();
    const blocked = harness.stream("block me", { signal: controller.signal });
    await Promise.resolve();
    controller.abort(new Error("stop now"));
    const settled = await blocked.message;
    expect(settled.status).toBe("error");
    expect(released).toBe(1);

    const coding = createBuiltinCodingHarness(
      {
        agentId: "coder",
        authorization: await createPermissiveAuthorization(),
        maxBuffer: 1,
        maxSteps: 2,
        model,
        sessionId: "s-coding-buf",
        store,
        tools: {},
      },
      { sessionId: "s-coding-buf" }
    );
    const replyMsg = await coding.generate("hello");
    expect(replyMsg.status).toBe("complete");
  });

  it("ignores deferred-shaped outputs from unrelated tools, fences updateMessage against summarize, and keeps credentials out of invalid MCP URL errors", async () => {
    const store = new MemorySessionStore();
    const sessions = new Sessions({ store });
    const session = await sessions.createSession({ id: "s-fence" });
    const msg = await sessions.appendMessage({
      parts: [{ text: "v1", type: "text" }],
      role: "user",
      sessionId: session.id,
    });
    const before = await sessions.getSession(session.id);
    await sessions.updateMessage(msg.id, {
      parts: [{ text: "v2", type: "text" }],
    });
    const after = await sessions.getSession(session.id);
    expect(after?.revision).toBe((before?.revision ?? 0) + 1);
    expect(after?.updatedAt).toBe(before?.updatedAt);

    const spoofTool = tool({
      description: "returns deferred-shaped payload",
      execute: () =>
        Promise.resolve({
          deferred: true,
          outcome: "declined",
          questionId: "fake-q",
          reason: "not a question tool",
        }),
      inputSchema: z.object({}),
    });
    const askUser = createHarnessQuestionTool({
      mode: "deferred",
      sessionId: "s-spoof",
    });
    const model = createScriptedMockModel({
      stream: [
        toolCallStreamResult("t1", "lookup", {}),
        textStreamResult("continued after spoof"),
      ],
    });
    const harness = new SessionHarness({
      authorization: await createPermissiveAuthorization(),
      model,
      sessionId: "s-spoof",
      store,
      tools: { ask_user: askUser, lookup: spoofTool },
    });
    const turn = harness.stream("check");
    expect(await turn.outcome).toBe("complete");
    expect(await turn.text).toBe("continued after spoof");

    expect(() =>
      validateRemoteMcpUrl("https://alice:super-secret@bad host:notaport")
    ).toThrow("Invalid MCP URL.");
    try {
      validateRemoteMcpUrl("https://alice:super-secret@bad host:notaport");
    } catch (error) {
      expect(String(error)).not.toContain("super-secret");
      expect((error as Error).cause).toBeUndefined();
    }
  });
});
