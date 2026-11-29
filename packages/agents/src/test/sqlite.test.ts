import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import type { SessionMessage, SessionRecord } from "@foundry/agents";
import { Sessions } from "@foundry/agents";
import type { SessionStoreWrite } from "@foundry/agents/store";
import {
  capturedSessionWrite,
  type SessionDatabase,
  SqliteSessionStore,
} from "@foundry/agents/store/sqlite";
import { agentMessages, agentSessions } from "@foundry/agents/store/tables";
import {
  type ChildScript,
  startScript,
} from "@foundry/lib/testing/child-script";
import { sql } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { describe, expect, test } from "vitest";
import { libsqlDatabases } from "./helpers/sqlite";

const memory = libsqlDatabases("memory");
const files = libsqlDatabases("file");
const LOCKED = /locked|busy/i;
const SESSION_KEY = String.raw`SEARCH agent_sessions USING INDEX sqlite_autoindex_agent_sessions_1 \(scope=\? AND id=\?\)`;
const MESSAGE_KEY = String.raw`SEARCH agent_messages USING INDEX sqlite_autoindex_agent_messages_1 \(scope=\? AND id=\?\)`;
const SESSION_RUN = String.raw`SEARCH agent_messages USING (COVERING )?INDEX agent_messages_scope_session_position \(scope=\? AND session_id=\?\)`;
const ACTIVE_RUN = String.raw`SEARCH agent_messages USING INDEX agent_messages_scope_session_(?:summarized_)?position \(scope=\? AND session_id=\?`;
const LAST_OF_RUN = /order by "agent_messages"\."position" desc limit \?$/;

const UNSTORABLE: [string, (plain: string) => string][] = [
  ["U+0000", (plain) => `${plain}\u0000tail`],
  ["a lone high surrogate", (plain) => `${plain}\uD800`],
  ["a lone low surrogate", (plain) => `\uDC00${plain}`],
];

type Fields = Readonly<Record<string, unknown>>;

function session(id: string, fields: Fields = {}): SessionRecord {
  return {
    createdAt: 1,
    id,
    parentMessageId: null,
    parentSessionId: null,
    status: "active",
    title: null,
    updatedAt: 1,
    ...fields,
  } as SessionRecord;
}

function message(
  id: string,
  sessionId: string,
  fields: Fields = {}
): SessionMessage {
  return {
    createdAt: 1,
    id,
    parts: [{ text: id, type: "text" }],
    role: "user",
    sessionId,
    status: "complete",
    updatedAt: 1,
    ...fields,
  } as SessionMessage;
}

function without<T extends object>(record: T, field: keyof T): T {
  const { [field]: _left, ...rest } = record;
  return rest as T;
}

function untyped<T>(value: unknown): T {
  return value as T;
}

async function rowsIn(database: SessionDatabase) {
  return {
    messages: await database.select().from(agentMessages),
    sessions: await database.select().from(agentSessions),
  };
}

const NOTHING = { messages: [], sessions: [] };

function messageRow(scope: string, fields: Fields = {}): Fields {
  return {
    created_at: 1,
    id: "m",
    metadata: null,
    parts: "[]",
    position: 1,
    role: "user",
    scope,
    session_id: "a",
    status: "complete",
    summarized: null,
    updated_at: 1,
    ...fields,
  };
}

function sessionRow(scope: string, fields: Fields = {}): Fields {
  return {
    created_at: 1,
    id: "a",
    parent_message_id: null,
    parent_session_id: null,
    recursion_depth: null,
    scope,
    status: "active",
    title: null,
    updated_at: 1,
    ...fields,
  };
}

async function insertRow(
  database: SessionDatabase,
  table: "agent_messages" | "agent_sessions",
  row: Fields
) {
  const columns = Object.keys(row);
  await database.run(
    sql.join([
      sql.raw(
        `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (`
      ),
      sql.join(
        columns.map((column) => sql`${row[column]}`),
        sql.raw(", ")
      ),
      sql.raw(")"),
    ])
  );
}

const changes = sqliteTable("changes", {
  ids: text("ids", { mode: "json" }).notNull(),
});

async function withChanges() {
  const database = await memory.open();
  await database.run(sql`CREATE TABLE "changes" ("ids" text NOT NULL)`);
  return database;
}

class Point {
  readonly x = 1;
}

const cyclic: Record<string, unknown> = {};
cyclic.self = cyclic;
const holed: unknown[] = [1];
holed[2] = 3;

const UNDEFINED_REFUSAL =
  "a property holding undefined does not read back from SQLite; leave the field out";

const TEXT_REFUSALS: [SessionStoreWrite, string][] = UNSTORABLE.flatMap(
  ([, bad]) =>
    (
      [
        [{ putSessions: [session(bad("id"))] }, "putSessions[0].id"],
        [
          { putSessions: [session("kept"), session("t", { title: bad("t") })] },
          "putSessions[1].title",
        ],
        [
          { putSessions: [session("p", { parentSessionId: bad("p") })] },
          "putSessions[0].parentSessionId",
        ],
        [
          { putSessions: [session("p", { parentMessageId: bad("m") })] },
          "putSessions[0].parentMessageId",
        ],
        [
          { putSessions: [session("p", { status: bad("active") })] },
          "putSessions[0].status",
        ],
        [
          {
            putMessages: [message(bad("m"), "kept")],
            putSessions: [session("kept")],
          },
          "putMessages[0].id",
        ],
        [
          { putMessages: [message("m", "kept"), message("n", bad("kept"))] },
          "putMessages[1].sessionId",
        ],
        [
          { putMessages: [message("m", "kept", { role: bad("user") })] },
          "putMessages[0].role",
        ],
        [
          { putMessages: [message("m", "kept", { status: bad("complete") })] },
          "putMessages[0].status",
        ],
      ] as [SessionStoreWrite, string][]
    ).map(([write, field]): [SessionStoreWrite, string] => [
      write,
      `${field}: text holding U+0000 or a lone surrogate`,
    ])
);

const NUMBER_REFUSALS: [SessionStoreWrite, string][] = (
  [
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["-0", -0],
    [String(2 ** 53), 2 ** 53],
    [String(-(2 ** 53)), -(2 ** 53)],
    ["1e+300", 1e300],
    ["-1e+300", -1e300],
  ] as const
).flatMap(([shown, value]) =>
  (
    [
      [
        { putSessions: [session("a", { createdAt: value })] },
        "putSessions[0].createdAt",
      ],
      [
        { putSessions: [session("a", { updatedAt: value })] },
        "putSessions[0].updatedAt",
      ],
      [
        { putSessions: [session("a", { recursionDepth: value })] },
        "putSessions[0].recursionDepth",
      ],
      [
        { putMessages: [message("m", "a", { createdAt: value })] },
        "putMessages[0].createdAt",
      ],
      [
        { putMessages: [message("m", "a", { updatedAt: value })] },
        "putMessages[0].updatedAt",
      ],
    ] as [SessionStoreWrite, string][]
  ).map(([write, field]): [SessionStoreWrite, string] => [
    write,
    `${field}: ${shown} does not read back intact from SQLite`,
  ])
);

const JSON_REFUSALS: [SessionStoreWrite, string][] = (
  [
    [Number.NaN, "", "NaN does not read back intact from JSON"],
    [
      Number.POSITIVE_INFINITY,
      "",
      "Infinity does not read back intact from JSON",
    ],
    [
      Number.NEGATIVE_INFINITY,
      "",
      "-Infinity does not read back intact from JSON",
    ],
    [-0, "", "-0 does not read back intact from JSON"],
    [
      [1, undefined],
      "[1]",
      "undefined in an array reads back from JSON as null",
    ],
    [holed, "[1]", "a hole in an array reads back from JSON as null"],
    [new Date(0), "", "a Date does not read back intact from JSON"],
    [new Map(), "", "a Map does not read back intact from JSON"],
    [new Point(), "", "a Point does not read back intact from JSON"],
    [
      Object.create(Object.create(null)),
      "",
      "an object that is not plain does not read back intact from JSON",
    ],
    [1n, "", "a bigint has no JSON form"],
    [() => 1, "", "a function has no JSON form"],
    [Symbol("s"), "", "a symbol has no JSON form"],
    [cyclic, ".self", "a value that contains itself has no JSON form"],
    [
      { list: [{ "odd key": Number.NaN }] },
      '.list[0]["odd key"]',
      "NaN does not read back intact from JSON",
    ],
  ] as [unknown, string, string][]
).flatMap(([value, below, reason]): [SessionStoreWrite, string][] => [
  [
    {
      putMessages: [
        message("m", "a", {
          parts: [
            { text: "t", type: "text" },
            { input: value, name: "n", toolCallId: "c", type: "tool_call" },
          ],
        }),
      ],
    },
    `putMessages[0].parts[1].input${below}: ${reason}`,
  ],
  [
    {
      putMessages: [
        message("ok", "a"),
        message("m", "a", { metadata: { output: value } }),
      ],
    },
    `putMessages[1].metadata.output${below}: ${reason}`,
  ],
]);

const SHAPE_REFUSALS: [SessionStoreWrite, string][] = [
  [
    { putMessages: [message("m", "a", { summarized: undefined })] },
    `putMessages[0].summarized: ${UNDEFINED_REFUSAL}`,
  ],
  [
    { putMessages: [message("m", "a", { metadata: undefined })] },
    `putMessages[0].metadata: ${UNDEFINED_REFUSAL}`,
  ],
  [
    { putSessions: [session("a", { recursionDepth: undefined })] },
    `putSessions[0].recursionDepth: ${UNDEFINED_REFUSAL}`,
  ],
  [
    { putSessions: [session("a", { parentSessionId: undefined })] },
    `putSessions[0].parentSessionId: ${UNDEFINED_REFUSAL}`,
  ],
  [
    {
      putMessages: [
        message("m", "a", {
          parts: [
            {
              isError: undefined,
              output: 1,
              toolCallId: "c",
              type: "tool_result",
            },
          ],
        }),
      ],
    },
    `putMessages[0].parts[0].isError: ${UNDEFINED_REFUSAL}`,
  ],
  [
    {
      putMessages: [
        message("m", "a", {
          metadata: { model: { id: "x", provider: undefined } },
        }),
      ],
    },
    `putMessages[0].metadata.model.provider: ${UNDEFINED_REFUSAL}`,
  ],
  [
    { putSessions: [without(session("a"), "parentSessionId")] },
    "putSessions[0].parentSessionId: a field left out reads back from SQLite as null",
  ],
  [
    { putSessions: [without(session("a"), "parentMessageId")] },
    "putSessions[0].parentMessageId: a field left out reads back from SQLite as null",
  ],
  [
    { putMessages: [message("m", "a", { parts: [null] })] },
    "putMessages[0].parts[0]: holds null, not a part",
  ],
  [
    {
      putMessages: [
        message("m", "a", { parts: [{ text: "t", type: "note" }] }),
      ],
    },
    'putMessages[0].parts[0].type: holds "note", which is no part type',
  ],
  [
    { putMessages: [message("m", "a", { parts: [{ type: "text" }] })] },
    "putMessages[0].parts[0].text: is missing",
  ],
  [
    { putMessages: [message("m", "a", { metadata: { usage: false } })] },
    "putMessages[0].metadata.usage: holds false, not an object",
  ],
  [
    {
      putMessages: [
        message("m", "a", {
          parts: [
            {
              approvalId: "ap",
              approved: true,
              scope: "forever",
              type: "tool_approval_response",
            },
          ],
        }),
      ],
    },
    "putMessages[0].parts[0].scope: holds",
  ],
  [
    { putMessages: [message("m", "a", { role: "invalid" })] },
    'putMessages[0].role: holds "invalid", which is no role',
  ],
  [
    { putMessages: [message("m", "a", { status: "invalid" })] },
    'putMessages[0].status: holds "invalid", which is no message status',
  ],
  [
    { putSessions: [session("a", { status: "invalid" })] },
    'putSessions[0].status: holds "invalid", which is no session status',
  ],
  [
    { putMessages: [message("m", "a", { extra: 1 })] },
    "putMessages[0].extra: is no field of a message, and SQLite has no column for it",
  ],
  [
    { putSessions: [session("a", { extra: 1 })] },
    "putSessions[0].extra: is no field of a session record, and SQLite has no column for it",
  ],
  [
    { putSessions: [without(session("a"), "title")] },
    "putSessions[0].title: is missing",
  ],
  [
    { putMessages: [without(message("m", "a"), "role")] },
    "putMessages[0].role: is missing",
  ],
  [
    untyped<SessionStoreWrite>({ putMessages: [null] }),
    "putMessages[0]: holds null, not a message",
  ],
  [
    untyped<SessionStoreWrite>({ putSessions: [["a"]] }),
    "putSessions[0]: holds an array, not a session record",
  ],
  [
    untyped<SessionStoreWrite>({ putSessions: ["a"] }),
    'putSessions[0]: holds "a", not a session record',
  ],
  [
    { putMessages: [message("m", "a", { id: 7 })] },
    "putMessages[0].id: holds 7, not text",
  ],
  [
    { putSessions: [session("a", { title: {} })] },
    "putSessions[0].title: holds an object, not text",
  ],
  [
    { putMessages: [message("m", "a", { summarized: "yes" })] },
    'putMessages[0].summarized: holds "yes", not a boolean',
  ],
  [
    { putMessages: [message("m", "a", { createdAt: "now" })] },
    'putMessages[0].createdAt: holds "now", not a number',
  ],
  [
    { putSessions: [session("a", { recursionDepth: true })] },
    "putSessions[0].recursionDepth: holds true, not a number",
  ],
];

const REFUSALS = [
  ...TEXT_REFUSALS,
  ...NUMBER_REFUSALS,
  ...JSON_REFUSALS,
  ...SHAPE_REFUSALS,
];

describe("SqliteSessionStore", () => {
  test("refuses a scope it cannot key rows by", async () => {
    const database = await memory.open();
    for (const scope of ["", ...UNSTORABLE.map(([, bad]) => bad("scope"))]) {
      expect(
        () => new SqliteSessionStore({ database, scope }),
        JSON.stringify(scope)
      ).toThrow(RangeError);
    }
  });

  test("refuses, before writing anything, every write that would not read back intact, naming the field", async () => {
    let committed = 0;
    const database = await memory.open();
    const store = new SqliteSessionStore({
      database,
      onCommit: () => {
        committed += 1;
        return Promise.resolve();
      },
      scope: "s",
    });
    const sessions = new Sessions({ store });
    await sessions.createSession({ id: "kept" });
    const before = await rowsIn(database);

    for (const [write, refusal] of REFUSALS) {
      const expected = `SqliteSessionStore cannot store ${refusal}`;
      await expect(store.commit(write), `commit: ${refusal}`).rejects.toThrow(
        expected
      );
      await expect(
        store.transaction((view) => view.commit(write)),
        `view commit: ${refusal}`
      ).rejects.toThrow(expected);
      expect(
        () => capturedSessionWrite(write),
        `capturedSessionWrite: ${refusal}`
      ).toThrow(expected);
    }
    await expect(
      sessions.createSession({ title: UNSTORABLE[0]?.[1]("via Sessions") }),
      "through Sessions"
    ).rejects.toThrow(RangeError);
    const unreadable = message("m", "kept");
    Object.defineProperty(unreadable.parts[0], "text", {
      enumerable: true,
      get: () => {
        throw new Error("the caller's getter threw");
      },
    });
    await expect(
      store.commit({ putMessages: [unreadable] }),
      "a getter that throws"
    ).rejects.toThrow("the caller's getter threw");

    expect(committed, "hook calls after refusals").toBe(1);
    expect(await rowsIn(database), "rows after refusals").toEqual(before);
  });

  test("keeps exactly what it can store, and writes back every record it reads", async () => {
    const database = await memory.open();
    const store = new SqliteSessionStore({ database, scope: "s" });
    const jsonHoldingUnstorableText = UNSTORABLE.map(([kind, bad]) =>
      message(`json ${kind}`, "a", {
        metadata: {
          output: { [bad("key")]: [bad("item")] },
          providerOptions: { [bad("p")]: { [bad("k")]: bad("v") } },
        },
        parts: [
          { text: bad("text"), type: "text" },
          { output: bad("out"), toolCallId: "c", type: "tool_result" },
        ],
      })
    );
    const records = {
      messages: [
        ...jsonHoldingUnstorableText,
        message("usage", "a", {
          metadata: {
            output: { n: 1.5 },
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          },
          summarized: true,
        }),
        message("fractions", "a", { createdAt: 0, updatedAt: 1.25 }),
        message("negative", "a", { createdAt: -5, updatedAt: 0.25 }),
      ],
      sessions: [
        session("a", {
          createdAt: Number.MAX_SAFE_INTEGER,
          recursionDepth: 0.5,
          title: "",
          updatedAt: -Number.MAX_SAFE_INTEGER,
        }),
        session("b", { recursionDepth: 0 }),
      ],
    };
    await store.commit({
      putMessages: records.messages,
      putSessions: records.sessions,
    });

    for (const stored of records.messages) {
      expect(await store.getMessage(stored.id), stored.id).toStrictEqual(
        stored
      );
    }
    expect(await store.getSession("a"), "extreme numbers").toStrictEqual(
      records.sessions[0]
    );
    expect(await store.listMessages("a"), "listed").toStrictEqual(
      records.messages
    );

    const read = {
      messages: await store.listMessages("a"),
      sessions: await store.getSessions(["a", "b"]),
    };
    await store.commit({
      putMessages: read.messages,
      putSessions: read.sessions,
    });
    expect(await store.listMessages("a"), "after writing back").toStrictEqual(
      records.messages
    );
    expect(
      await store.getSessions(["a", "b"]),
      "sessions written back"
    ).toStrictEqual(records.sessions);
  });

  test("a key it could never have stored finds nothing, and pages filter and resume in SQL", async () => {
    const store = new SqliteSessionStore({
      database: await memory.open(),
      scope: "s",
    });
    const lookalikes = ["�", "", "x"];
    const paged = [
      message("p1", "p", { summarized: true }),
      message("p2", "p", { role: "assistant", summarized: false }),
      message("p3", "p"),
      message("p4", "p", { role: "summary" }),
    ];
    await store.commit({
      putMessages: [...lookalikes.map((id) => message(id, id)), ...paged],
      putSessions: [...lookalikes, "p"].map((id) => session(id)),
    });

    for (const [kind, bad] of UNSTORABLE) {
      for (const key of [bad("x").slice(0, 2), bad("")]) {
        const label = `${kind} ${JSON.stringify(key)}`;
        expect(await store.getSession(key), label).toBeNull();
        expect(await store.getMessage(key), label).toBeNull();
        expect(await store.listMessages(key), label).toEqual([]);
        expect(await store.getSessions([key]), label).toEqual([]);
        expect(await store.messageTallies([key]), label).toEqual(new Map());
        expect(await store.listMessagesPage(key), label).toEqual({ items: [] });
        await expect(
          store.listMessagesPage(key, { cursor: "p1" }),
          label
        ).rejects.toThrow("Page cursor is invalid");
        await expect(
          store.listMessagesPage("p", { cursor: key }),
          label
        ).rejects.toThrow("Page cursor is invalid");
      }
    }

    const first = await store.listMessagesPage("p", { limit: 2 });
    expect(first, "first page").toEqual({
      items: paged.slice(0, 2),
      nextCursor: "p2",
    });
    expect(
      await store.listMessagesPage("p", { cursor: "p2", limit: 2 }),
      "second page"
    ).toEqual({ items: paged.slice(2) });
    await expect(
      store.listMessagesPage("p", { cursor: "x" }),
      "cursor from another session"
    ).rejects.toThrow("Page cursor is invalid");
    expect(
      (await store.listMessagesPage("p", { role: "user" })).items,
      "by role"
    ).toEqual([paged[0], paged[2]]);
    expect(
      (await store.listMessagesPage("p", { summarized: true })).items,
      "summarized"
    ).toEqual([paged[0]]);
    expect(
      (await store.listMessagesPage("p", { summarized: false })).items,
      "unsummarized, NULL included"
    ).toEqual([paged[1], paged[2], paged[3]]);
  });

  test("refuses a row another writer left that no write could store, naming the row and the field", async () => {
    const database = await memory.open();
    const messageFaults: [string, Fields, string][] = [
      [
        "parts [null]",
        { parts: "[null]" },
        "field parts[0] holds null, not a part",
      ],
      [
        "parts holding no array",
        { parts: '{"not":"a list"}' },
        "field parts holds an object, not an array",
      ],
      [
        "a part of no known type",
        { parts: '[{"type":"note"}]' },
        'field parts[0].type holds "note", which is no part type',
      ],
      [
        "a part missing a field its type requires",
        { parts: '[{"type":"tool_call","toolCallId":"c"}]' },
        "field parts[0].name is missing",
      ],
      [
        "a nested field of the wrong type",
        {
          parts:
            '[{"type":"harness_tool","event":{"agentId":"a","harness":"h","inputSummary":"i","outcome":"ran","sessionId":"a","toolCallId":"c","toolName":7}}]',
        },
        "field parts[0].event.toolName holds 7, not a string",
      ],
      [
        "a part enum outside its values",
        {
          parts:
            '[{"approvalId":"ap","approved":true,"scope":"forever","type":"tool_approval_response"}]',
        },
        "field parts[0].scope holds",
      ],
      [
        "a number too large for a double",
        { parts: '[{"type":"tool_result","toolCallId":"c","output":1e400}]' },
        "field parts[0].output Infinity does not read back intact from JSON",
      ],
      [
        "a negative one",
        { parts: '[{"type":"tool_result","toolCallId":"c","output":-1e400}]' },
        "field parts[0].output -Infinity does not read back intact from JSON",
      ],
      [
        "-0 in JSON",
        { parts: '[{"type":"tool_result","toolCallId":"c","output":-0}]' },
        "field parts[0].output -0 does not read back intact from JSON",
      ],
      [
        "parts that are no text",
        { parts: new Uint8Array([1]) },
        "column parts holds an object, not JSON text",
      ],
      [
        "parts that are not JSON",
        { parts: "[{" },
        "column parts holds text that is not JSON",
      ],
      [
        'metadata {"usage":false}',
        { metadata: '{"usage":false}' },
        "field metadata.usage holds false, not an object",
      ],
      [
        "metadata holding an array",
        { metadata: "[1]" },
        "field metadata holds an array, not an object",
      ],
      [
        "metadata usage missing a count",
        { metadata: '{"usage":{"inputTokens":1,"outputTokens":1}}' },
        "field metadata.usage.totalTokens is missing",
      ],
      [
        "metadata that is not JSON",
        { metadata: "{usage" },
        "column metadata holds text that is not JSON",
      ],
      [
        "summarized 7",
        { summarized: 7 },
        "column summarized holds 7, not 0, 1 or NULL",
      ],
      [
        "summarized text",
        { summarized: "yes" },
        'column summarized holds "yes", not 0, 1 or NULL',
      ],
      [
        "summarized bytes",
        { summarized: new Uint8Array([1]) },
        "column summarized holds an object, not 0, 1 or NULL",
      ],
      [
        "an unknown role",
        { role: "robot" },
        'field role holds "robot", which is no role',
      ],
      [
        "an unknown status",
        { status: "done" },
        'field status holds "done", which is no message status',
      ],
      [
        "a timestamp that is text",
        { created_at: "yesterday" },
        'field createdAt holds "yesterday", not a number',
      ],
      [
        "a created_at beyond the safe integers",
        { created_at: 1e300 },
        "field createdAt 1e+300 does not read back intact from SQLite",
      ],
      [
        "an updated_at beyond the safe integers",
        { updated_at: -1e300 },
        "field updatedAt -1e+300 does not read back intact from SQLite",
      ],
    ];
    const sessionFaults: [string, Fields, string][] = [
      [
        "an unknown status",
        { status: "paused" },
        'field status holds "paused", which is no session status',
      ],
      [
        "a recursion depth that is text",
        { recursion_depth: "deep" },
        'field recursionDepth holds "deep", not a number',
      ],
      [
        "a recursion depth beyond the safe integers",
        { recursion_depth: 1e300 },
        "field recursionDepth 1e+300 does not read back intact from SQLite",
      ],
      [
        "a timestamp that is text",
        { updated_at: "later" },
        'field updatedAt holds "later", not a number',
      ],
    ];

    for (const [index, [kind, fields, fault]] of messageFaults.entries()) {
      const scope = `message-${index}`;
      await insertRow(database, "agent_messages", messageRow(scope, fields));
      const store = new SqliteSessionStore({ database, scope });
      const named = `SqliteSessionStore cannot read message "m" of session "a" in scope "${scope}": ${fault}`;
      await expect(store.getMessage("m"), kind).rejects.toThrow(named);
      await expect(store.listMessages("a"), kind).rejects.toThrow(named);
    }
    for (const [index, [kind, fields, fault]] of sessionFaults.entries()) {
      const scope = `session-${index}`;
      await insertRow(database, "agent_sessions", sessionRow(scope, fields));
      const store = new SqliteSessionStore({ database, scope });
      await expect(store.getSession("a"), kind).rejects.toThrow(
        `SqliteSessionStore cannot read session "a" in scope "${scope}": ${fault}`
      );
      await expect(store.getSessions(["a"]), kind).rejects.toThrow(fault);
    }
  });

  test("reads summarized 0, 1 and NULL, and one bad row fails its session's whole list", async () => {
    const database = await memory.open();
    for (const [position, summarized] of [0, 1, null].entries()) {
      await insertRow(
        database,
        "agent_messages",
        messageRow("s", { id: `m${position}`, position, summarized })
      );
    }
    const store = new SqliteSessionStore({ database, scope: "s" });
    expect(await store.listMessages("a"), "summarized columns").toStrictEqual([
      message("m0", "a", { parts: [], summarized: false }),
      message("m1", "a", { parts: [], summarized: true }),
      message("m2", "a", { parts: [] }),
    ]);

    await store.commit({
      putMessages: [message("good-1", "b"), message("good-2", "b")],
      putSessions: [session("b")],
    });
    await insertRow(
      database,
      "agent_messages",
      messageRow("s", {
        id: "bad",
        parts: "[null]",
        position: 99,
        session_id: "b",
      })
    );
    await expect(
      store.listMessages("b"),
      "list with a bad row"
    ).rejects.toThrow('cannot read message "bad" of session "b" in scope "s"');
    expect(await store.getMessage("good-1"), "good row alone").toStrictEqual(
      message("good-1", "b")
    );
  });

  test("onCommit runs inside the commit on the store's own copy of the write, and its throw rolls everything back", async () => {
    const database = await withChanges();
    const seen: { readonly rows: number; readonly write: SessionStoreWrite }[] =
      [];
    const store = new SqliteSessionStore({
      database,
      onCommit: async (transaction, write) => {
        const rows = await transaction.select().from(agentMessages);
        seen.push({ rows: rows.length, write });
        await transaction
          .insert(changes)
          .values({ ids: (write.putMessages ?? []).map((m) => m.id) });
        if (write.putSessions?.some((s) => s.title === "refused by the host")) {
          throw new Error("host refused");
        }
      },
      scope: "host",
    });
    const sessions = new Sessions({ store });
    const created = await sessions.createSession({ id: "a" });
    const appended = await sessions.appendMessage({
      parts: [{ text: "hi", type: "text" }],
      role: "user",
      sessionId: "a",
    });
    expect(seen[0]?.write, "session created").toEqual({
      events: [
        expect.objectContaining({ sessionId: "a", type: "session.created" }),
      ],
      expectedRevision: { a: null },
      putSessions: [created],
    });
    expect(seen[1]?.rows, "rows the hook sees").toBe(1);
    expect(seen[1]?.write.putMessages, "message appended").toEqual([appended]);

    const written = message("later", "a", {
      parts: [{ text: "before", type: "text" }],
    });
    const committed = store.commit({ putMessages: [written] });
    (written.parts[0] as { text: string }).text = "after";
    (written as { status: string }).status = "error";
    await committed;
    const asCalled = message("later", "a", {
      parts: [{ text: "before", type: "text" }],
    });
    expect(seen[2]?.write, "the hook's copy").toStrictEqual({
      putMessages: [asCalled],
    });
    expect(seen[2]?.write.putMessages?.[0], "not the caller's").not.toBe(
      written
    );
    expect(await store.getMessage("later"), "stored copy").toStrictEqual(
      asCalled
    );

    const input = { n: 1 };
    const loose = {
      extra: () => undefined,
      putMessages: [
        message("m", "a", {
          parts: [{ input, name: "t", toolCallId: "c", type: "tool_call" }],
        }),
      ],
    };
    const capture = capturedSessionWrite(loose);
    input.n = 2;
    loose.putMessages.length = 0;
    expect(capture, "capturedSessionWrite").toEqual({
      putMessages: [
        message("m", "a", {
          parts: [
            { input: { n: 1 }, name: "t", toolCallId: "c", type: "tool_call" },
          ],
        }),
      ],
    });

    const before = await rowsIn(database);
    const changed = await database.select().from(changes);
    expect(changed, "hook rows that landed").toEqual([
      { ids: [] },
      { ids: [appended.id] },
      { ids: ["later"] },
    ]);
    await expect(
      store.commit({
        putMessages: [message("lost", "a")],
        putSessions: [session("a", { title: "refused by the host" })],
      }),
      "refused by the hook"
    ).rejects.toThrow("host refused");
    expect(await rowsIn(database), "rows after the hook threw").toEqual(before);
    expect(
      await database.select().from(changes),
      "hook rows after it threw"
    ).toEqual(changed);
  });

  test("onCommit calling the store it belongs to is refused at once", async () => {
    const outcomes: [string, string][] = [];
    let store: SqliteSessionStore | undefined;
    const attempt = async (name: string, call: () => Promise<unknown>) => {
      outcomes.push([
        name,
        await call().then(
          () => "resolved",
          (error: unknown) => String(error)
        ),
      ]);
    };
    store = new SqliteSessionStore({
      database: await memory.open(),
      onCommit: async (transaction) => {
        const outer = store as SqliteSessionStore;
        await attempt("getSession", () => outer.getSession("a"));
        await attempt("getSessions", () => outer.getSessions(["a"]));
        await attempt("getMessage", () => outer.getMessage("m"));
        await attempt("listMessages", () => outer.listMessages("a"));
        await attempt("listMessagesPage", () => outer.listMessagesPage("a"));
        await attempt("messageTallies", () => outer.messageTallies(["a"]));
        await attempt("commit", () => outer.commit({}));
        await attempt("transaction", () =>
          outer.transaction(() => Promise.resolve())
        );
        await transaction.select().from(agentSessions);
      },
      scope: "s",
    });

    await store.commit({ putSessions: [session("a")] });

    expect(outcomes, "every method tried").toHaveLength(8);
    for (const [name, outcome] of outcomes) {
      expect(outcome, name).toContain("ReentrantCallError");
      expect(outcome, name).toContain("the transaction passed to onCommit");
    }
    expect(await store.getSession("a"), "the commit itself").toStrictEqual(
      session("a")
    );
  });

  test("a host transaction can be the database, so a commit joins it", async () => {
    const database = await memory.open();

    await expect(
      database.transaction(async (transaction) => {
        const joined = new SqliteSessionStore({
          database: transaction,
          scope: "s",
        });
        await joined.commit({ putSessions: [session("a")] });
        expect(await joined.getSession("a"), "inside").toStrictEqual(
          session("a")
        );
        throw new Error("host rolled back");
      }),
      "host transaction"
    ).rejects.toThrow("host rolled back");
    expect(await rowsIn(database), "after the host rolled back").toEqual(
      NOTHING
    );
  });

  test("large writes: more rows than one statement takes, moves and re-puts among them, and a message of tens of megabytes", async () => {
    const store = new SqliteSessionStore({
      database: await memory.open(),
      scope: "s",
    });
    await store.commit({
      putMessages: [message("old-1", "x"), message("old-2", "x")],
      putSessions: [session("x")],
    });
    const sessionIds = Array.from({ length: 4000 }, (_, index) => `s${index}`);
    const messages = Array.from({ length: 33_000 }, (_, index) =>
      message(`m${index}`, sessionIds[index % 2] ?? "s0", { createdAt: index })
    );
    const moved = message("old-1", "s0", { status: "error" });
    const again = message("m5", "s1", { status: "streaming" });
    await store.commit({
      putMessages: [...messages, moved, again],
      putSessions: sessionIds.map((id) => session(id)),
    });

    expect(await store.listMessages("s0"), "even, then moved").toStrictEqual([
      ...messages.filter((_, index) => index % 2 === 0),
      moved,
    ]);
    expect(
      await store.listMessages("s1"),
      "odd, re-put in place"
    ).toStrictEqual(
      messages
        .filter((_, index) => index % 2 === 1)
        .map((m) => (m.id === again.id ? again : m))
    );
    expect(await store.listMessages("x"), "moved away").toStrictEqual([
      message("old-2", "x"),
    ]);
    expect(await store.getSession("s3999"), "last session").toStrictEqual(
      session("s3999")
    );

    const big = message("big", "a", {
      parts: [
        { text: "x".repeat(32 * 1024 * 1024), type: "text" },
        ...Array.from({ length: 5000 }, (_, index) => ({
          output: { index, text: "y".repeat(100) },
          toolCallId: `c${index}`,
          type: "tool_result",
        })),
      ],
    });
    await store.commit({ putMessages: [big], putSessions: [session("a")] });
    expect(await store.getMessage("big"), "tens of megabytes").toStrictEqual(
      big
    );
  }, 30_000);

  test("batch reads find many sessions and tally their messages, leaving out what no row holds", async () => {
    const store = new SqliteSessionStore({
      database: await memory.open(),
      maxParameters: 20,
      scope: "s",
    });
    const ids = Array.from({ length: 50 }, (_, index) => `s${index}`);
    await store.commit({
      putMessages: [
        message("m1", "s1"),
        message("m2", "s1", { role: "summary" }),
        message("m3", "s2"),
      ],
      putSessions: ids.map((id) => session(id)),
    });

    expect(await store.getSessions([]), "none asked").toEqual([]);
    expect(
      (
        await store.getSessions([
          ...ids,
          ...ids,
          "missing",
          "",
          "\u0000",
          "\uD800",
        ])
      )
        .map((found) => found.id)
        .sort(),
      "many, across batches"
    ).toEqual([...ids].sort());
    expect(
      await store.messageTallies([...ids, "s1", "missing", "\u0000"]),
      "tallies"
    ).toEqual(
      new Map([
        ["s1", { messages: 2, summarized: true }],
        ["s2", { messages: 1, summarized: false }],
      ])
    );
  });

  test("reads and commits search their index, with no scan and no sort", async () => {
    const cases: [
      string,
      (store: SqliteSessionStore) => Promise<unknown>,
      string[],
    ][] = [
      ["getSession", (store) => store.getSession("a"), [SESSION_KEY]],
      ["getMessage", (store) => store.getMessage("m"), [MESSAGE_KEY]],
      ["listMessages", (store) => store.listMessages("a"), [SESSION_RUN]],
      [
        "listActiveMessages",
        (store) => store.listActiveMessages("a"),
        [`${ACTIVE_RUN}.*`],
      ],
      [
        "commit",
        (store) =>
          store.commit({ putMessages: [message("m", "a"), message("n", "b")] }),
        [MESSAGE_KEY, SESSION_RUN, SESSION_RUN],
      ],
    ];

    for (const [name, act, expected] of cases) {
      const database = await files.open();
      const queries: string[] = [];
      await act(
        new SqliteSessionStore({
          database: files.connect(database, {
            onQuery: (query) => queries.push(query),
          }),
          scope: "s",
        })
      );
      const plans = await Promise.all(
        queries
          .filter((query) => query.startsWith("select"))
          .map(async (query) => {
            const steps = await database.all<{ detail: string }>(
              sql.raw(`EXPLAIN QUERY PLAN ${query}`)
            );
            return steps.map((step) => step.detail).join("; ");
          })
      );
      expect(plans, name).toEqual(
        expected.map((plan) => expect.stringMatching(new RegExp(`^${plan}$`)))
      );
      if (name === "commit") {
        expect(queries, "next position reads one entry").toContainEqual(
          expect.stringMatching(LAST_OF_RUN)
        );
      }
    }
  });

  test("a file database keeps its records for the next connection", async () => {
    const first = await files.open();
    const sessions = new Sessions({
      store: new SqliteSessionStore({ database: first, scope: "s" }),
    });
    const created = await sessions.createSession({ id: "a", title: "t" });
    const appended = await sessions.appendMessage({
      parts: [{ text: "hi", type: "text" }],
      role: "user",
      sessionId: "a",
    });
    const reopened = new SqliteSessionStore({
      database: await files.reopen(first),
      scope: "s",
    });

    expect(await reopened.getSession("a"), "session").toStrictEqual({
      ...created,
      revision: 1,
      updatedAt: appended.createdAt,
    });
    expect(await reopened.listMessages("a"), "messages").toStrictEqual([
      appended,
    ]);
  });
});

describe.each([
  ["memory", memory],
  ["file", files],
] as const)("a commit that fails as it runs (%s)", (_location, databases) => {
  test("rolls back the statements before the one that failed, and a view commit caught inside a transaction rolls back only itself", async () => {
    let armed = false;
    const ran: string[] = [];
    const store = new SqliteSessionStore({
      database: await databases.open({
        onQuery: (query) => {
          if (!armed) {
            return;
          }
          if (query.startsWith('insert into "agent_messages"')) {
            armed = false;
            throw new Error("insert failed");
          }
          ran.push(query);
        },
      }),
      scope: "s",
    });
    const sessionInsertRan = () =>
      ran
        .splice(0)
        .some((query) => query.startsWith('insert into "agent_sessions"'));
    await store.commit({
      putMessages: [message("a1", "a"), message("b1", "b")],
      putSessions: [session("a"), session("b")],
    });

    armed = true;
    await expect(
      store.commit({
        putMessages: [message("a1", "b"), message("a2", "a")],
        putSessions: [session("a", { title: "changed" })],
      }),
      "failing commit"
    ).rejects.toThrow("insert failed");
    expect(sessionInsertRan(), "sessions were written first").toBe(true);
    expect(await store.getSession("a"), "session after rollback").toStrictEqual(
      session("a")
    );
    expect(await store.listMessages("a"), "a after rollback").toStrictEqual([
      message("a1", "a"),
    ]);
    expect(await store.listMessages("b"), "b after rollback").toStrictEqual([
      message("b1", "b"),
    ]);

    await store.transaction(async (view) => {
      await view.commit({ putMessages: [message("m1", "a")] });
      armed = true;
      await expect(
        view.commit({
          putMessages: [message("m2", "a")],
          putSessions: [session("a", { title: "lost" })],
        }),
        "failing view commit"
      ).rejects.toThrow("insert failed");
      expect(sessionInsertRan(), "view sessions were written first").toBe(true);
      expect(
        await view.getSession("a"),
        "inside, after rollback"
      ).toStrictEqual(session("a"));
      await view.commit({ putMessages: [message("m3", "a")] });
    });
    expect(
      (await store.listMessages("a")).map((m) => m.id),
      "the transaction's other commits"
    ).toEqual(["a1", "m1", "m3"]);
    expect(
      await store.getSession("a"),
      "session after transaction"
    ).toStrictEqual(session("a"));
  });
});

describe("a transaction against another connection to its file", () => {
  test("a second client in this process is refused, and lands nothing", async () => {
    const database = await files.open();
    const store = new SqliteSessionStore({ database, scope: "s" });
    const elsewhere = new SqliteSessionStore({
      database: files.connect(database),
      scope: "s",
    });
    await store.commit({ putSessions: [session("a")] });

    const outcome = await store.transaction(async (view) => {
      const refused = await elsewhere
        .commit({ putSessions: [session("a", { title: "outside" })] })
        .then(
          () => "landed",
          (error: unknown) => String(error)
        );
      const after = await view.getSession("a");
      await view.commit({ putSessions: [session("a", { title: "inside" })] });
      return { after, refused };
    });

    expect(outcome.refused, "other client").toContain("SQLITE_BUSY");
    expect(outcome.after, "inside the transaction").toStrictEqual(session("a"));
    expect(await elsewhere.getSession("a"), "after").toStrictEqual(
      session("a", { title: "inside" })
    );
  });

  test("another process's write is held off, then lands after it commits", async () => {
    const database = files.connect(await files.open(), { busyTimeout: 5000 });
    const store = new SqliteSessionStore({ database, scope: "s" });
    await store.commit({ putSessions: [session("a")] });
    let writer: ChildScript | undefined;

    try {
      const outcome = await store.transaction(async (view) => {
        writer = await startScript(WRITER, [
          pathToFileURL(
            createRequire(import.meta.url).resolve("@libsql/client")
          ).href,
          `file:${files.path(database)}`,
          "outside",
        ]);
        const probe = await writer.line();
        const after = await view.getSession("a");
        await view.commit({ putSessions: [session("a", { title: "inside" })] });
        return { after, probe, writer };
      });

      expect(outcome.probe, "probe while held").toMatch(LOCKED);
      expect(outcome.after, "inside the transaction").toStrictEqual(
        session("a")
      );
      expect(await outcome.writer.line(), "writer").toBe("written");
      await outcome.writer.exited();
      expect(await store.getSession("a"), "after the writer").toStrictEqual(
        session("a", { title: "outside" })
      );
    } finally {
      await writer?.stop();
    }
  });
});

const WRITER = `const [client, url, title] = process.argv.slice(2);
const { createClient } = await import(client);
const probe = createClient({ url });
try {
  const attempt = await probe.transaction("write");
  await attempt.rollback();
  console.log("free");
} catch (error) {
  console.log(String(error));
} finally {
  probe.close();
}
const db = createClient({ url, timeout: 10000 });
const transaction = await db.transaction("write");
await transaction.execute({
  sql: "UPDATE agent_sessions SET title = ? WHERE scope = 's' AND id = 'a'",
  args: [title],
});
await transaction.commit();
db.close();
console.log("written");
`;
