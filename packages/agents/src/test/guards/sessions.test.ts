import {
  type SessionEvent,
  SessionHarness,
  type SessionMessage,
  type SessionPart,
  type SessionStore,
  Sessions,
} from "@foundry/agents";
import { createMemoryAuthorization } from "@foundry/agents/authorization";
import { transformStream } from "@foundry/agents/harness";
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
import { grantCapability } from "../helpers/authorizer";
import {
  call,
  reply,
  type StreamResult,
  say,
  textGenerateResult,
} from "../helpers/mock-language-model";
import { recordingStore } from "../helpers/recording-store";
import { libsqlDatabases } from "../helpers/sqlite";
import { finish, textDelta, toolCall, usage } from "../helpers/stream-parts";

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
      {
        output: { count: 1 },
        status: "complete",
        toolCallId: "call-1",
        type: "tool_result",
      },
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
        status: "complete",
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
          status: "failed",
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

  it("reads session revision before message snapshot on transactionless updateMessage and counts trailing tokens after latest measured usage in maybeCompact", async () => {
    const inner = new MemorySessionStore();
    let raced = false;
    const transactionless: SessionStore = {
      commit: (write) => inner.commit(write),
      getMessage: async (id) => {
        const msg = await inner.getMessage(id);
        if (!raced && msg !== null) {
          raced = true;
          await new Sessions({ store: inner }).updateMessage(id, {
            parts: [{ text: "concurrent-write", type: "text" }],
          });
        }
        return msg;
      },
      getSession: (id) => inner.getSession(id),
      listMessages: (id) => inner.listMessages(id),
    };
    const sessions = new Sessions({ store: inner });
    await sessions.createSession({ id: "s-race" });
    const msg = await sessions.appendMessage({
      parts: [{ text: "initial", type: "text" }],
      role: "assistant",
      sessionId: "s-race",
    });
    const txlessSessions = new Sessions({ store: transactionless });
    const updated = await txlessSessions.updateMessage(msg.id, {
      status: "complete",
    });
    expect(updated.parts, "concurrent edit preserved").toEqual([
      { text: "concurrent-write", type: "text" },
    ]);

    const compactStore = new MemorySessionStore();
    const compactSessions = new Sessions({ store: compactStore });
    await compactSessions.createSession({ id: "s-tail" });
    await compactSessions.appendMessage({
      parts: [{ text: "turn 1", type: "text" }],
      role: "user",
      sessionId: "s-tail",
    });
    await compactSessions.appendMessage({
      metadata: {
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
      },
      parts: [{ text: "reply 1", type: "text" }],
      role: "assistant",
      sessionId: "s-tail",
    });
    await compactSessions.appendMessage({
      parts: [{ text: "a".repeat(200), type: "text" }],
      role: "user",
      sessionId: "s-tail",
    });
    const { maybeCompact } = await import("@foundry/agents/session");
    const result = await maybeCompact(
      compactStore,
      { summarize: () => Promise.resolve("summary") },
      "s-tail",
      {
        counter: { count: (m) => JSON.stringify(m.parts).length },
        keepTokens: 50,
        limit: 100,
      }
    );
    expect(
      result,
      "trailing user message pushes context over limit despite small measured usage"
    ).not.toBeNull();
  });
});
