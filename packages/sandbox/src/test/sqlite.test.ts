import { copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import {
  type ChildScript,
  startScript,
} from "@foundry/lib/testing/child-script";
import { createContainers } from "@foundry/sandbox";
import type { ContainerRow, ContainerStoreWrite } from "@foundry/sandbox/store";
import { SqliteContainerStore } from "@foundry/sandbox/store/sqlite";
import { sandboxContainers } from "@foundry/sandbox/store/tables";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { createClient } from "@libsql/client";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { libsqlDatabases } from "./helpers/sqlite";

const memory = libsqlDatabases("memory");
const files = libsqlDatabases("file");
const LOCATIONS = [
  ["memory", memory],
  ["file", files],
] as const;

const INSERT = 'insert into "sandbox_containers"';
const DELETE = 'delete from "sandbox_containers"';
const LOCKED = /locked|busy/i;
const BUSY = /SQLITE_BUSY/;

const UNSTORABLE_TEXT: [string, (plain: string) => string][] = [
  ["U+0000", (plain) => `${plain}\u0000tail`],
  ["a lone high surrogate", (plain) => `${plain}\uD800`],
  ["a lone low surrogate", (plain) => `\uDC00${plain}`],
];

const UNSTORABLE_NUMBERS: [string, number][] = [
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ["-Infinity", Number.NEGATIVE_INFINITY],
  ["-0", -0],
  [String(2 ** 53), 2 ** 53],
  [String(-(2 ** 53)), -(2 ** 53)],
  [String(1e20), 1e20],
];

function row(id: string, fields: Partial<ContainerRow> = {}): ContainerRow {
  return {
    createdAt: 1,
    id,
    nativeId: undefined,
    spec: "{}",
    status: "starting",
    updatedAt: 1,
    ...fields,
  };
}

const changes = sqliteTable("changes", {
  write: text("write", { mode: "json" }).notNull(),
});

async function withChanges() {
  const database = await memory.open();
  await database.run(sql`CREATE TABLE "changes" ("write" text NOT NULL)`);
  return database;
}

async function landing() {
  const landed: ContainerStoreWrite[] = [];
  const store = new SqliteContainerStore({
    database: await memory.open(),
    onCommit: (_transaction, write) => {
      landed.push(write);
      return Promise.resolve();
    },
    scope: "s",
  });
  return { landed, store };
}

describe("the SQLite container store's identity", () => {
  it("keeps its identity in its database, per scope, bound to where the database lives", async () => {
    const original = await files.open();
    const at = files.path(original);
    const first = await new SqliteContainerStore({
      database: original,
      location: at,
      scope: "w",
    }).identity();
    expect(
      await new SqliteContainerStore({
        database: files.connect(original),
        location: at,
        scope: "w",
      }).identity(),
      "another connection to the same file"
    ).toBe(first);
    const copy = `${at}.copy.db`;
    copyFileSync(at, copy);
    const client = createClient({ url: `file:${copy}` });
    try {
      expect(
        await new SqliteContainerStore({
          database: drizzle(client),
          location: copy,
          scope: "w",
        }).identity(),
        "a byte copy"
      ).not.toBe(first);
    } finally {
      client.close();
    }
    expect(
      await new SqliteContainerStore({
        database: files.connect(original),
        location: `${at}.moved`,
        scope: "w",
      }).identity(),
      "the database moved"
    ).not.toBe(first);

    const database = await files.open();
    const plain = await new SqliteContainerStore({
      database,
      scope: "s",
    }).identity();
    expect(
      await new SqliteContainerStore({ database, scope: "s" }).identity(),
      "the same scope"
    ).toBe(plain);
    expect(
      await new SqliteContainerStore({ database, scope: "t" }).identity(),
      "another scope"
    ).not.toBe(plain);
    expect(
      await new SqliteContainerStore({
        database: await files.open(),
        scope: "s",
      }).identity(),
      "another database"
    ).not.toBe(plain);
    expect(
      await new SqliteContainerStore({ database, scope: "s" }).list(),
      "never a row"
    ).toEqual([]);

    const rolledBack = new SqliteContainerStore({
      database: await files.open(),
      scope: "w",
    });
    let inside = "";
    await rolledBack
      .transaction(async (view) => {
        inside = await view.identity();
        throw new Error("rolled back");
      })
      .catch(() => undefined);
    expect(await rolledBack.identity(), "kept after a rollback").toBe(inside);
  });

  it("reads an existing identity without writing, and takes an explicit one without a query", async () => {
    const queries: string[] = [];
    const database = await files.open({
      onQuery: (query) => queries.push(query),
    });
    const first = await new SqliteContainerStore({
      database,
      scope: "w",
    }).identity();
    queries.length = 0;
    const second = new SqliteContainerStore({ database, scope: "w" });
    expect(await second.identity(), "read back").toBe(first);
    await second.transaction((view) => view.list());
    expect(
      queries.filter((query) => query.startsWith(INSERT)),
      "no write to read it"
    ).toEqual([]);
    queries.length = 0;
    expect(
      await new SqliteContainerStore({
        database,
        identity: "fixed-store-id",
        scope: "w",
      }).identity(),
      "explicit"
    ).toBe("fixed-store-id");
    expect(queries, "no query for an explicit identity").toEqual([]);
  });

  it("refuses a scope or identity it could not keep apart", async () => {
    const database = await memory.open();
    for (const [label, options] of [
      ["an empty scope", { scope: "" }],
      ["a scope holding U+001F", { scope: "w\u001fstore" }],
      ...UNSTORABLE_TEXT.map(
        ([kind, bad]) =>
          [`a scope holding ${kind}`, { scope: bad("scope") }] as const
      ),
      ["an empty identity", { identity: "", scope: "w" }],
    ] as const) {
      expect(
        () => new SqliteContainerStore({ database, ...options }),
        label
      ).toThrow(RangeError);
    }
  });

  it("keeps a copy's or a moved home's sweep from removing the original's live VM", async () => {
    const original = await files.open();
    const at = files.path(original);
    const ours = new SqliteContainerStore({
      database: original,
      location: at,
      scope: "w",
    });
    await ours.identity();
    const copy = `${at}.copy.db`;
    copyFileSync(at, copy);
    const client = createClient({ url: `file:${copy}` });
    try {
      const runtime = createFakeDriver();
      const engine = createContainers({
        driver: runtime,
        instanceLabel: "w",
        report: () => undefined,
        store: ours,
      });
      const held = await engine.start({});
      const name = held.row.nativeId ?? "";
      for (const [label, store] of [
        [
          "a copy",
          new SqliteContainerStore({
            database: drizzle(client),
            location: copy,
            scope: "w",
          }),
        ],
        [
          "moved",
          new SqliteContainerStore({
            database: files.connect(original),
            location: `${at}.moved`,
            scope: "w",
          }),
        ],
      ] as const) {
        const other = createContainers({
          driver: runtime,
          instanceLabel: "w",
          report: () => undefined,
          store,
        });
        const swept = await other.sweep();
        expect([[...swept], swept.passedOver], label).toEqual([[], [name]]);
      }
      expect(runtime.handles[0]?.removed, "the live VM kept").toBe(false);
      await held.close();
      await engine.shutdown();
    } finally {
      client.close();
    }
  });
});

describe("the SQLite container store's writes", () => {
  it.each(UNSTORABLE_TEXT)(
    "refuses, before writing anything, %s in a text field, naming it",
    async (_kind, bad) => {
      const { landed, store } = await landing();
      const kept = row("kept", { nativeId: "kept-1" });
      await store.commit({ putContainers: [kept] });
      const refusals: [ContainerStoreWrite, string][] = [
        [
          { putContainers: [{ ...kept, id: bad("id") }] },
          "putContainers[0].id",
        ],
        [
          { putContainers: [kept, { ...row("b"), nativeId: bad("b-1") }] },
          "putContainers[1].nativeId",
        ],
        [
          {
            deleteContainers: [kept.id],
            putContainers: [{ ...kept, spec: bad("{}") }],
          },
          "putContainers[0].spec",
        ],
        [
          { putContainers: [{ ...kept, holder: bad("h") }] },
          "putContainers[0].holder",
        ],
        [
          {
            putContainers: [
              { ...kept, status: bad("running") as ContainerRow["status"] },
            ],
          },
          "putContainers[0].status",
        ],
      ];
      for (const [write, field] of refusals) {
        await expect(store.commit(write), field).rejects.toThrow(
          `cannot store ${field}: text holding U+0000 or a lone surrogate`
        );
        await expect(
          store.transaction((view) => view.commit(write)),
          `${field} in a view`
        ).rejects.toThrow(`cannot store ${field}`);
      }
      expect(landed, "nothing landed").toHaveLength(1);
      expect(await store.list(), "the row kept").toStrictEqual([kept]);
    }
  );

  it.each(UNSTORABLE_NUMBERS)(
    "refuses, before writing anything, a timestamp of %s, naming it",
    async (kind, value) => {
      const { landed, store } = await landing();
      const kept = row("kept");
      await store.commit({ putContainers: [kept] });
      for (const field of ["createdAt", "updatedAt"] as const) {
        const write = {
          deleteContainers: [kept.id],
          putContainers: [row("a"), row("b", { [field]: value })],
        };
        const message = `cannot store putContainers[1].${field}: ${kind} does not read back intact`;
        await expect(store.commit(write), field).rejects.toThrow(message);
        await expect(
          store.transaction((view) => view.commit(write)),
          `${field} in a view`
        ).rejects.toThrow(message);
      }
      expect(landed, "nothing landed").toHaveLength(1);
      expect(await store.list(), "the row kept").toStrictEqual([kept]);
    }
  );

  it("keeps every timestamp it accepts, whole or fractional, exactly", async () => {
    const store = new SqliteContainerStore({
      database: await memory.open(),
      scope: "s",
    });
    const timestamps = [
      0,
      1,
      -1,
      0.5,
      -0.25,
      1_700_000_000_000.25,
      Number.MAX_SAFE_INTEGER,
      -Number.MAX_SAFE_INTEGER,
      Number.MIN_VALUE,
      2 ** 52 + 0.5,
    ];
    const rows = timestamps.map((value, index) =>
      row(`t${index}`, { createdAt: value, holder: "h", updatedAt: 0 - value })
    );
    await store.commit({ putContainers: rows });
    expect(await store.list(), "read back exactly").toStrictEqual(rows);
  });

  it.each(UNSTORABLE_TEXT)(
    "touches no other row when read or deleted by an id holding %s",
    async (_kind, bad) => {
      const store = new SqliteContainerStore({
        database: await memory.open(),
        scope: "s",
      });
      const lookalikes = ["�", "", "x"].map((id) => row(id));
      await store.commit({ putContainers: lookalikes });
      const key = bad("x").slice(0, 2);
      expect(
        [await store.get(key), await store.get(bad(""))],
        "no match"
      ).toEqual([null, null]);
      await store.commit({ deleteContainers: [key, bad("")] });
      expect(await store.list(), "nothing deleted").toStrictEqual(lookalikes);
    }
  );

  it("carries thousands of rows in one write, and keeps them for the next connection", async () => {
    const store = new SqliteContainerStore({
      database: await memory.open(),
      scope: "s",
    });
    const rows = Array.from({ length: 40_000 }, (_, index) =>
      row(`c${index}`, { nativeId: `c${index}-1` })
    );
    await store.commit({ putContainers: rows });
    expect(
      (await store.list()).map((each) => each.id),
      "all kept, in order"
    ).toEqual(rows.map((each) => each.id));
    await store.commit({ deleteContainers: rows.map((each) => each.id) });
    expect(await store.list(), "all deleted").toEqual([]);

    const first = await files.open();
    const kept = [row("b", { nativeId: "b-1" }), row("a")];
    await new SqliteContainerStore({ database: first, scope: "s" }).commit({
      putContainers: kept,
    });
    expect(
      await new SqliteContainerStore({
        database: await files.reopen(first),
        scope: "s",
      }).list(),
      "a file keeps its rows"
    ).toStrictEqual(kept);
  });
});

describe("the SQLite container store's onCommit hook", () => {
  it("runs the hook inside the commit, after the store's statements, with the whole write, and rolls it back with the commit", async () => {
    const database = await withChanges();
    const seen: {
      readonly rows: number;
      readonly write: ContainerStoreWrite;
    }[] = [];
    const host: { refuses: boolean } = { refuses: false };
    const store = new SqliteContainerStore({
      database,
      onCommit: async (transaction, write) => {
        const rows = await transaction
          .select()
          .from(sandboxContainers)
          .where(eq(sandboxContainers.scope, "host"));
        seen.push({ rows: rows.length, write });
        await transaction.insert(changes).values({ write });
        if (host.refuses) {
          throw new Error("host refused");
        }
      },
      scope: "host",
    });
    await store.commit({ putContainers: [row("a")] });
    expect(seen, "after the store's statements").toEqual([
      { rows: 1, write: { putContainers: [row("a")] } },
    ]);
    host.refuses = true;
    await expect(
      store.commit({ putContainers: [row("b")] }),
      "refused"
    ).rejects.toThrow("host refused");
    await expect(
      store.transaction((view) => view.commit({ putContainers: [row("c")] })),
      "refused in a view"
    ).rejects.toThrow("host refused");
    expect(await store.list(), "rolled back").toStrictEqual([row("a")]);
    expect(
      (await database.select().from(changes)).map((each) => each.write),
      "its own rows too"
    ).toEqual([{ putContainers: [row("a")] }]);
  });

  it.each(LOCATIONS)(
    "passes the hook the write as it stood when commit was called (%s)",
    async (_location, databases) => {
      const received: ContainerStoreWrite[] = [];
      const store = new SqliteContainerStore({
        database: await databases.open(),
        onCommit: (_transaction, write) => {
          received.push(write);
          return Promise.resolve();
        },
        scope: "host",
      });
      const writeOf = (id: string) => ({ putContainers: [row(id)] });
      const change = (write: ReturnType<typeof writeOf>) => {
        for (const put of write.putContainers) {
          Object.assign(put, { nativeId: "changed", status: "failed" });
        }
        write.putContainers.push(row("late"));
      };
      const held = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const running = store.transaction(async () => {
        entered.resolve();
        await held.promise;
      });
      await entered.promise;
      const queued = writeOf("queued");
      const expected: ContainerStoreWrite[] = [structuredClone(queued)];
      const landed = store.commit(queued);
      change(queued);
      held.resolve();
      await Promise.all([running, landed]);
      const viewed = writeOf("viewed");
      expected.push(structuredClone(viewed));
      await store.transaction(async (view) => {
        const committed = view.commit(viewed);
        change(viewed);
        await committed;
      });
      expect(received, "as called").toStrictEqual(expected);
      expect(await store.list(), "stored as called").toStrictEqual(
        received.flatMap((write) => write.putContainers ?? [])
      );
    }
  );

  it("refuses at once a hook's call back into its own store, and accepts a host transaction as the database", async () => {
    const outcomes: string[] = [];
    const database = await memory.open();
    const store: SqliteContainerStore = new SqliteContainerStore({
      database,
      onCommit: async (transaction) => {
        for (const call of [
          () => store.get("a"),
          () => store.list(),
          () => store.commit({}),
          () => store.transaction(() => Promise.resolve()),
        ]) {
          outcomes.push(
            await call().then(
              () => "resolved",
              (error: unknown) => String(error)
            )
          );
        }
        await transaction.select().from(sandboxContainers);
      },
      scope: "s",
    });
    await store.commit({ putContainers: [row("a")] });
    expect(
      outcomes.every((outcome) => outcome.includes("ReentrantCallError")),
      "every call refused"
    ).toBe(true);
    expect(outcomes[0], "names the way out").toContain(
      "the transaction passed to onCommit"
    );
    expect(await store.get("a"), "the commit landed").toStrictEqual(row("a"));

    await expect(
      database.transaction(async (transaction) => {
        const joined = new SqliteContainerStore({
          database: transaction,
          scope: "t",
        });
        await joined.commit({ putContainers: [row("b")] });
        expect(
          await joined.get("b"),
          "inside the host's transaction"
        ).toStrictEqual(row("b"));
        throw new Error("host rolled back");
      })
    ).rejects.toThrow("host rolled back");
    expect(
      await new SqliteContainerStore({ database, scope: "t" }).list(),
      "rolled back with the host"
    ).toEqual([]);
  });
});

describe.each(LOCATIONS)(
  "a SQLite commit that fails as it runs (%s)",
  (_location, databases) => {
    it("rolls back what ran before the failure, and keeps a view's other commits", async () => {
      let armed = false;
      const ran: string[] = [];
      const database = await databases.open({
        onQuery: (query) => {
          if (!armed) {
            return;
          }
          if (query.startsWith(INSERT)) {
            armed = false;
            throw new Error("insert failed");
          }
          ran.push(query);
        },
      });
      const store = new SqliteContainerStore({ database, scope: "s" });
      await store.commit({ putContainers: [row("a"), row("b")] });
      armed = true;
      await expect(
        store.commit({ deleteContainers: ["a"], putContainers: [row("c")] }),
        "failed"
      ).rejects.toThrow("insert failed");
      expect(
        ran.some((query) => query.startsWith(DELETE)),
        "the delete ran"
      ).toBe(true);
      expect(await store.list(), "and was rolled back").toStrictEqual([
        row("a"),
        row("b"),
      ]);

      await store.transaction(async (view) => {
        await view.commit({ putContainers: [row("c1")] });
        armed = true;
        await expect(
          view.commit({ deleteContainers: ["a"], putContainers: [row("c2")] }),
          "caught in a view"
        ).rejects.toThrow("insert failed");
        expect(
          (await view.list()).map((kept) => kept.id),
          "the view after"
        ).toEqual(["a", "b", "c1"]);
        await view.commit({ putContainers: [row("c4")] });
      });
      expect(
        (await store.list()).map((kept) => kept.id),
        "the others kept"
      ).toEqual(["a", "b", "c1", "c4"]);
    });
  }
);

describe("a SQLite file locked by another connection", () => {
  it("refuses a second client in this process, landing nothing", async () => {
    const database = await files.open();
    const store = new SqliteContainerStore({ database, scope: "s" });
    const elsewhere = new SqliteContainerStore({
      database: files.connect(database),
      scope: "s",
    });
    await store.commit({ putContainers: [row("a")] });
    const outcome = await store.transaction(async (view) => {
      const refused = await elsewhere
        .commit({ putContainers: [row("a", { status: "failed" })] })
        .then(
          () => "landed",
          (error: unknown) => String(error)
        );
      const after = await view.get("a");
      await view.commit({ putContainers: [row("a", { status: "running" })] });
      return { after, refused };
    });
    expect(outcome.refused, "refused").toContain("SQLITE_BUSY");
    expect(outcome.after, "unchanged inside").toStrictEqual(row("a"));
    expect(await elsewhere.get("a"), "the holder's write").toStrictEqual(
      row("a", { status: "running" })
    );
  });

  it("holds another process's write off until it commits", async () => {
    const opened = await files.open();
    const database = files.connect(opened, { busyTimeout: 5000 });
    const store = new SqliteContainerStore({ database, scope: "s" });
    await store.commit({ putContainers: [row("a")] });
    let writer: ChildScript | undefined;
    try {
      const outcome = await store.transaction(async (view) => {
        writer = await startScript(WRITER, [
          pathToFileURL(
            createRequire(import.meta.url).resolve("@libsql/client")
          ).href,
          `file:${files.path(database)}`,
          "failed",
        ]);
        const probe = await writer.line();
        const after = await view.get("a");
        await view.commit({ putContainers: [row("a", { status: "running" })] });
        return { after, probe, writer };
      });
      expect(outcome.probe, "locked").toMatch(LOCKED);
      expect(outcome.after, "unchanged inside").toStrictEqual(row("a"));
      expect(await outcome.writer.line(), "then written").toBe("written");
      await outcome.writer.exited();
      expect(await store.get("a"), "the later write wins").toStrictEqual(
        row("a", { status: "failed" })
      );
    } finally {
      await writer?.stop();
    }
  });

  it("fails a start cleanly, leaving no VM", async () => {
    const database = await files.open();
    const store = new SqliteContainerStore({ database, scope: "s" });
    const other = files.connect(database);
    const runtime = createFakeDriver();
    const create = runtime.create.bind(runtime);
    const locked = Promise.withResolvers<void>();
    const unlock = Promise.withResolvers<void>();
    let holder: Promise<void> | undefined;
    runtime.create = (request) => {
      holder = other.transaction(async () => {
        locked.resolve();
        await unlock.promise;
      });
      return locked.promise.then(() => create(request));
    };
    const containers = createContainers({
      driver: runtime,
      instanceLabel: "a",
      store,
    });
    await expect(containers.start({}), "busy").rejects.toThrow(BUSY);
    expect(
      runtime.handles.map((handle) => handle.removed),
      "the VM it booted removed"
    ).toEqual([true]);
    unlock.resolve();
    await holder;
    expect((await store.list())[0]?.status, "the row as last written").toBe(
      "starting"
    );
    expect(await containers.sweep(), "nothing to sweep").toEqual([]);
    await containers.shutdown();
  });
});

const WRITER = `const [client, url, status] = process.argv.slice(2);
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
  sql: "UPDATE sandbox_containers SET status = ? WHERE scope = 's' AND id = 'a'",
  args: [status],
});
await transaction.commit();
db.close();
console.log("written");
`;
