import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  assertScope,
  batches,
  describeNumber,
  excluded,
  joinFieldPath,
  maxBatchRows,
  RecordFault,
  replacing,
  resolveMaxParameters,
  rowBatches,
  SQLITE_D1_MAX_PARAMETERS,
  SQLITE_MAX_PARAMETERS,
  type SqliteSyncDatabase,
  sqliteBytes,
  storableNumber,
  storableText,
  UNSTORABLE_TEXT,
  whyUnstorable,
  writeTransaction,
} from "@foundry/lib/sqlite";
import {
  execInAnotherProcess,
  libsqlDatabases,
  tableStatements,
} from "@foundry/lib/testing";
import { asc, eq, sql } from "drizzle-orm";
import type { LibSQLDatabase } from "drizzle-orm/libsql";
import { drizzle as drizzleSync } from "drizzle-orm/sql-js";
import {
  foreignKey,
  index,
  integer,
  primaryKey,
  SQLiteSyncDialect,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { describe, expect, it, onTestFinished } from "vitest";

const items = sqliteTable(
  "items",
  {
    count: integer("item_count").notNull(),
    data: sqliteBytes("data").notNull(),
    id: text("id").notNull(),
    note: text("note"),
    scope: text("scope").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.scope, table.id] }),
    index("items_scope_count").on(table.scope, table.count),
    uniqueIndex("items_scope_note").on(table.scope, table.note),
  ]
);

const COLUMNS = 5;
const LOCKED_ERROR = /locked|busy/i;

interface Item {
  readonly count: number;
  readonly data: Uint8Array;
  readonly id: string;
  readonly note: string | null;
  readonly scope: string;
}

function refusedWhy(row: Item): string | undefined {
  return (
    whyUnstorable(row.note, "text") ??
    whyUnstorable(row.count, "integer") ??
    whyUnstorable(row.id, "text")
  );
}

async function put(
  db: LibSQLDatabase,
  rows: readonly Item[],
  maxParameters?: number
): Promise<number> {
  const runs = rowBatches(rows, COLUMNS, maxParameters);
  for (const run of runs) {
    await db
      .insert(items)
      .values([...run])
      .onConflictDoUpdate({
        set: replacing(
          {
            count: items.count,
            data: items.data,
            id: items.id,
            note: items.note,
            scope: items.scope,
          },
          [items.scope, items.id]
        ),
        target: [items.scope, items.id],
      });
  }
  return runs.length;
}

function read(rows: readonly Record<string, unknown>[]): Item[] {
  return rows.map((row, at) => {
    if (typeof row.count !== "number") {
      throw new RecordFault(
        joinFieldPath(`rows[${at}]`, "count"),
        `holds ${typeof row.count}, not a number`
      );
    }
    return row as unknown as Item;
  });
}

const item = (
  scope: string,
  n: number,
  note: string | null = `n${n}`
): Item => ({
  count: n,
  data: new Uint8Array([n % 256, 1, 2]),
  id: `item-${String(n).padStart(3, "0")}`,
  note,
  scope,
});

const locations = ["memory", "file"] as const;

describe.each(locations)("a scoped item table in %s libSQL", (location) => {
  const databases = libsqlDatabases(location, { name: "lib", tables: [items] });

  it("stores, batches, upserts, refuses, and reads back scoped rows", async () => {
    const db = await databases.open();
    const scope = "tenant-a";
    assertScope(scope);

    const wanted = [
      ...Array.from({ length: 250 }, (_, n) => item(scope, n)),
      item(scope, 900, "bad\u0000note"),
      item(scope, 901, "\ud800"),
      { ...item(scope, 902), count: 1.5 },
      { ...item(scope, 903), count: -0 },
      item("tenant-b", 1, null),
    ];
    const refused = wanted.flatMap((row) => {
      const why = refusedWhy(row);
      return why === undefined ? [] : [[row.id, why]];
    });
    expect(refused, "refused before writing").toEqual([
      ["item-900", UNSTORABLE_TEXT],
      ["item-901", UNSTORABLE_TEXT],
      ["item-902", whyUnstorable(1.5, "integer")],
      ["item-903", whyUnstorable(-0, "integer")],
    ]);
    const stored = wanted.filter((row) => refusedWhy(row) === undefined);

    expect(await put(db, stored, SQLITE_D1_MAX_PARAMETERS), "D1 batches").toBe(
      13
    );
    expect(
      await put(
        db,
        stored.slice(0, 3).map((row) => ({ ...row, count: row.count + 1000 }))
      ),
      "upsert in one batch"
    ).toBe(1);

    const back = read(
      await db
        .select()
        .from(items)
        .where(eq(items.scope, scope))
        .orderBy(asc(items.id))
    );
    expect(back.length, "count in scope").toBe(250);
    expect(
      back.slice(0, 4).map((row) => [row.id, row.count, row.note]),
      "after upsert"
    ).toEqual([
      ["item-000", 1000, "n0"],
      ["item-001", 1001, "n1"],
      ["item-002", 1002, "n2"],
      ["item-003", 3, "n3"],
    ]);
    expect(
      back.every(
        (row) =>
          row.data instanceof Uint8Array && row.data.constructor === Uint8Array
      ),
      "plain bytes"
    ).toBe(true);
    expect([...(back[7]?.data ?? [])], "bytes intact").toEqual([7, 1, 2]);
    expect(
      await db.select().from(items).where(eq(items.scope, "tenant-b")),
      "other scope"
    ).toEqual([
      {
        count: 1,
        data: new Uint8Array([1, 1, 2]),
        id: "item-001",
        note: null,
        scope: "tenant-b",
      },
    ]);
    await expect(
      db.insert(items).values({ ...item(scope, 3), id: "dup", note: "n3" }),
      "unique index"
    ).rejects.toThrow();

    await db.run(
      sql`UPDATE items SET item_count = 'lots' WHERE id = 'item-004' AND scope = ${scope}`
    );
    const damaged = await db
      .select()
      .from(items)
      .where(eq(items.scope, scope))
      .orderBy(asc(items.id))
      .limit(5);
    expect(() => read(damaged), "damaged row").toThrow(
      new RecordFault("rows[4].count", "holds string, not a number")
    );
  });
});

describe("a file database other connections and processes share", () => {
  const databases = libsqlDatabases("file", {
    name: "shared",
    tables: [items],
  });

  it("sees writes from another connection, another process, and after a reopen", async () => {
    const [db, sibling] = await Promise.all([
      databases.open(),
      databases.open(),
    ]);
    const path = databases.path(db);
    expect(path, "own files").not.toBe(databases.path(sibling));

    await put(db, [item("s", 1)]);
    const second = databases.connect(db, { busyTimeout: 1000 });
    expect(
      (await second.select().from(items)).map((row) => row.id),
      "second connection"
    ).toEqual(["item-001"]);

    expect(
      execInAnotherProcess(path, [
        "INSERT INTO items (scope, id, item_count, data, note) VALUES ('s', 'item-002', 2, x'0102', 'from afar')",
      ]),
      "another process"
    ).toBe("committed");
    expect(
      execInAnotherProcess(path, ["INSERT INTO nowhere VALUES (1)"]),
      "another process fails"
    ).toContain("no such table");

    const queries: string[] = [];
    const watched = databases.connect(db, { onQuery: (q) => queries.push(q) });
    const reopened = await databases.reopen(db);
    const rows = await reopened.select().from(items).orderBy(asc(items.id));
    expect(
      rows.map((row) => [row.id, row.note, [...row.data]]),
      "after reopen"
    ).toEqual([
      ["item-001", "n1", [1, 1, 2]],
      ["item-002", "from afar", [1, 2]],
    ]);
    await watched.select().from(items);
    expect(queries, "query log").toEqual([
      expect.stringContaining('from "items"'),
    ]);
    expect(
      await databases
        .client(reopened)
        .execute("SELECT count(*) AS n FROM items"),
      "raw client"
    ).toMatchObject({ rows: [{ n: 2 }] });
  });

  it("runs writeTransaction with an immediate write lock, rollback, and nested savepoints", async () => {
    const db = await databases.open();
    const path = databases.path(db);

    let externalAttempt: string | undefined;
    const saved = await writeTransaction(db, async (tx) => {
      // Even before any write runs, BEGIN IMMEDIATE already holds the write lock.
      externalAttempt = execInAnotherProcess(path, [
        "BEGIN IMMEDIATE",
        "INSERT INTO items (scope, id, item_count, data, note) VALUES ('s', 'ext', 1, x'01', 'ext')",
        "COMMIT",
      ]);
      await tx.insert(items).values(item("s", 1));
      await expect(
        writeTransaction(tx, async (nested) => {
          await nested.insert(items).values(item("s", 2));
          throw new Error("inner rollback");
        }),
        "nested savepoint rolls back"
      ).rejects.toThrow("inner rollback");
      return "ok";
    });
    expect(saved, "returned value").toBe("ok");
    expect(externalAttempt, "external writer blocked immediately").toMatch(
      LOCKED_ERROR
    );
    expect(
      (await db.select().from(items)).map((row) => row.id),
      "outer committed, inner rolled back"
    ).toEqual(["item-001"]);

    await expect(
      writeTransaction(db, async (tx) => {
        await tx.insert(items).values(item("s", 3));
        throw new Error("outer rollback");
      }),
      "outer rolls back on error"
    ).rejects.toThrow("outer rollback");
    expect(
      (await db.select().from(items)).map((row) => row.id),
      "rolled back write absent"
    ).toEqual(["item-001"]);

    const inferredCount: number = await writeTransaction(db, async () => 42);
    expect(inferredCount, "infers async callback return type").toBe(42);
  });

  it("runs writeTransaction on a real synchronous SQLite driver and rejects Promise-returning callbacks with rollback", () => {
    const raw = new DatabaseSync(":memory:");
    onTestFinished(() => raw.close());
    const queries: string[] = [];
    const client = {
      prepare(query: string) {
        const statement = raw.prepare(query);
        let rows: unknown[][] = [];
        let rowIndex = -1;
        return {
          bind(params: SQLInputValue[] = []) {
            statement.setReturnArrays(true);
            rows = statement.all(...params) as unknown as unknown[][];
            rowIndex = -1;
          },
          free() {
            // node:sqlite statements are finalized automatically.
          },
          get(params?: SQLInputValue[]) {
            if (params !== undefined) {
              statement.setReturnArrays(true);
              return (statement.get(...params) as unknown[] | undefined) ?? [];
            }
            return rows[rowIndex] ?? [];
          },
          getAsObject(params?: SQLInputValue[]) {
            statement.setReturnArrays(false);
            const row = statement.get(...(params ?? [])) as
              | Record<string, unknown>
              | undefined;
            return row ?? {};
          },
          run(params: SQLInputValue[] = []) {
            statement.run(...params);
          },
          step() {
            rowIndex += 1;
            return rowIndex < rows.length;
          },
        };
      },
    };
    const syncDb: SqliteSyncDatabase = drizzleSync(client as never, {
      logger: { logQuery: (query) => queries.push(query) },
    });
    for (const statement of tableStatements(items)) {
      syncDb.run(statement);
    }

    const value: number = writeTransaction(syncDb, (tx) => {
      tx.insert(items).values(item("sync", 1)).run();
      return 7;
    });
    expect(value, "synchronous return value").toBe(7);
    expect(queries, "acquired immediate transaction").toContain(
      "begin immediate"
    );
    expect(
      syncDb
        .select()
        .from(items)
        .all()
        .map((row) => row.id),
      "synchronous write committed"
    ).toEqual(["item-001"]);

    expect(
      () =>
        // @ts-expect-error synchronous SQLite databases must reject async callbacks
        writeTransaction(syncDb, async (tx) => {
          tx.insert(items).values(item("sync", 2)).run();
          await Promise.resolve();
          return 99;
        }),
      "rejects Promise-returning callback at runtime"
    ).toThrow(
      new TypeError(
        "writeTransaction callback for a synchronous SQLite database must not return a Promise"
      )
    );
    expect(
      syncDb
        .select()
        .from(items)
        .all()
        .map((row) => row.id),
      "rejected async callback rolled back its write"
    ).toEqual(["item-001"]);
  });

  it("refuses to hand out a client, file, or reopen for a database it did not open", async () => {
    const memory = libsqlDatabases("memory", { name: "m", tables: [] });
    const opened = await memory.open();
    const stranger = {} as LibSQLDatabase;

    expect(() => databases.client(stranger), "client").toThrow(
      "only a database opened here has a client"
    );
    expect(() => memory.path(opened), "memory has no file").toThrow(
      "only a file database opened here has a file"
    );
    expect(() => databases.connect(stranger), "connect").toThrow(
      "only a file database opened here has a file"
    );
    expect(memory.client(opened), "memory client").toBeDefined();
  });
});

it("plans writes within SQLite's bound-parameter limits and spells values it cannot keep", () => {
  expect(
    [resolveMaxParameters(), resolveMaxParameters(SQLITE_D1_MAX_PARAMETERS)],
    "limits"
  ).toEqual([SQLITE_MAX_PARAMETERS, 100]);
  expect(
    [
      maxBatchRows(6, SQLITE_D1_MAX_PARAMETERS),
      maxBatchRows(1, SQLITE_D1_MAX_PARAMETERS, 1),
      maxBatchRows(5, 10, 5),
    ],
    "rows per batch"
  ).toEqual([16, 99, 1]);
  expect(rowBatches([1, 2, 3, 4], 1, 3, 1), "reserved parameters").toEqual([
    [1, 2],
    [3, 4],
  ]);
  expect(
    [
      batches([1, 2, 3, 4, 5], 2),
      batches([1, 2, 3, 4], 2.9),
      batches([1, 2], 0.5),
      batches([], 10),
      batches([1, 2, 3]),
    ],
    "batches"
  ).toEqual([
    [[1, 2], [3, 4], [5]],
    [
      [1, 2],
      [3, 4],
    ],
    [[1], [2]],
    [],
    [[1, 2, 3]],
  ]);
  for (const [work, message] of [
    [
      () => resolveMaxParameters(0),
      "maxParameters must be a positive safe integer",
    ],
    [
      () => resolveMaxParameters(Number.NaN),
      "maxParameters must be a positive safe integer",
    ],
    [
      () => maxBatchRows(200, SQLITE_D1_MAX_PARAMETERS),
      "a single row (200 columns + 0 reserved parameters) exceeds maxParameters (100)",
    ],
    [
      () => maxBatchRows(5, 10, 6),
      "a single row (5 columns + 6 reserved parameters) exceeds maxParameters (10)",
    ],
    [() => maxBatchRows(0, 100), "columnCount must be a positive safe integer"],
    [
      () => maxBatchRows(1, 100, -1),
      "reservedParameters must be a non-negative safe integer",
    ],
    [() => batches([1], Number.NaN), "batch size must not be NaN"],
    [
      () => assertScope(""),
      "scope must be a nonempty string with no U+0000 and no lone surrogate",
    ],
    [
      () => assertScope("a\u0000"),
      "scope must be a nonempty string with no U+0000 and no lone surrogate",
    ],
  ] as const) {
    expect(work, message).toThrow(new RangeError(message));
  }

  expect(
    ["", "plain \u{1f600}", "a\u0000b", "\ud800", "x\udc00", 1, undefined].map(
      storableText
    ),
    "storable text"
  ).toEqual([true, true, false, false, false, false, false]);
  expect(
    [
      0,
      1.5,
      Number.MAX_SAFE_INTEGER,
      -Number.MAX_SAFE_INTEGER,
      -0,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 2,
    ].map(storableNumber),
    "storable numbers"
  ).toEqual([true, true, true, true, false, false, false, false]);
  expect([-0, 0, Number.NaN].map(describeNumber), "numbers spelled").toEqual([
    "-0",
    "0",
    "NaN",
  ]);
  expect(
    [
      whyUnstorable(new Date(Number.NaN), "time"),
      whyUnstorable(new Date(0), "time"),
      whyUnstorable(undefined, "time"),
      whyUnstorable("7", "integer"),
      whyUnstorable(undefined, "text"),
    ],
    "storable values"
  ).toEqual([
    "a time that is not a valid Date has no epoch milliseconds to store",
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
  expect(
    whyUnstorable(Number.MAX_SAFE_INTEGER + 1, "integer"),
    "unsafe integer"
  ).toBe(
    "SQLite keeps an integer column as a safe integer, and reads -0 back as 0"
  );
  expect(
    new SQLiteSyncDialect().sqlToQuery(
      excluded(sqliteTable("quoted", { weird: text('a"b') }).weird)
    ).sql,
    "quoted column"
  ).toBe('excluded."a""b"');
  expect(
    Object.keys(replacing({ count: items.count, id: items.id })),
    "replace all"
  ).toEqual(["count", "id"]);
  expect(new RecordFault("", "is not an object").message, "whole record").toBe(
    "(record): is not an object"
  );
  expect(
    [joinFieldPath("putRuns[0]", ""), joinFieldPath("putRuns[0]", '["a b"]')],
    "field paths"
  ).toEqual(["putRuns[0]", 'putRuns[0]["a b"]']);
});

it("reads binary driver values as plain bytes whatever view the driver hands back", () => {
  const blobs = sqliteTable("blobs", { data: sqliteBytes("data").notNull() });
  const raw = new Uint8Array([1, 2, 3]);
  const fromDriver = (value: unknown) =>
    blobs.data.mapFromDriverValue(value as never) as Uint8Array;

  expect(blobs.data.mapToDriverValue(raw), "to driver").toBe(raw);
  for (const [what, value, bytes] of [
    ["ArrayBuffer", raw.buffer, [1, 2, 3]],
    ["Uint8Array", raw, [1, 2, 3]],
    ["Buffer", Buffer.from([4, 5]), [4, 5]],
    ["DataView", new DataView(new Uint8Array([9, 8, 7]).buffer, 1, 2), [8, 7]],
  ] as const) {
    const back = fromDriver(value);
    expect([back.constructor === Uint8Array, [...back]], what).toEqual([
      true,
      bytes,
    ]);
  }
});

it("creates only tables it can express, naming what it refuses", () => {
  const parents = sqliteTable("parents", { id: text("id").primaryKey() });
  const refusals = [
    sqliteTable("defaulted", { id: text("id").notNull().default("x") }),
    sqliteTable("uniques", { id: text("id").notNull() }, (table) => [
      unique("uniques_id").on(table.id),
    ]),
    sqliteTable("children", { parent: text("parent").notNull() }, (table) => [
      foreignKey({ columns: [table.parent], foreignColumns: [parents.id] }),
    ]),
    sqliteTable("partial", { id: text("id").notNull() }, (table) => [
      index("partial_id").on(table.id).where(sql`${table.id} <> ''`),
    ]),
    parents,
  ];
  expect(
    refusals.map((table) => {
      try {
        tableStatements(table);
        return "created";
      } catch (error) {
        return (error as Error).message.split(":")[0];
      }
    }),
    "refused"
  ).toEqual(["defaulted", "uniques", "children", "partial", "parents"]);
});
