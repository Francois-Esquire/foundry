import { SQLITE_D1_MAX_PARAMETERS } from "@foundry/lib/sqlite";
import { execInAnotherProcess } from "@foundry/lib/testing";
import {
  WorkspaceCatalog,
  type WorkspaceEntry,
  type WorkspaceEntryId,
  type WorkspaceFile,
  type WorkspaceId,
  type WorkspaceRegistration,
  type WorkspaceStoreWrite,
} from "@foundry/workspaces";
import { workspaceEntrySchema } from "@foundry/workspaces/schema";
import {
  SqliteWorkspaceStore,
  type WorkspaceDatabase,
} from "@foundry/workspaces/store/sqlite";
import { workspaceEntries, workspaces } from "@foundry/workspaces/store/tables";
import { eq, sql } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { describe, expect, test } from "vitest";
import {
  directoryEntry,
  fileEntry,
  newRoot,
  registration,
  seed,
} from "./helpers/records";
import { libsqlDatabases } from "./helpers/sqlite";

const LOCKED = /locked|busy/i;
const memory = libsqlDatabases("memory");
const files = libsqlDatabases("file");

const UNSTORABLE: [string, (plain: string) => string][] = [
  ["U+0000", (plain) => `${plain}\u0000tail`],
  ["a lone high surrogate", (plain) => `${plain}\uD800`],
  ["a lone low surrogate", (plain) => `\uDC00${plain}`],
];

const changes = sqliteTable("changes", {
  workspace: text("workspace").notNull(),
});

async function withChanges() {
  const database = await memory.open();
  await database.run(sql`CREATE TABLE "changes" ("workspace" text NOT NULL)`);
  return database;
}

async function rowCounts(database: WorkspaceDatabase) {
  const [registrations, entries] = await Promise.all([
    database.select().from(workspaces),
    database.select().from(workspaceEntries),
  ]);
  return { entries: entries.length, registrations: registrations.length };
}

function rootFiles(workspaceId: WorkspaceId, count: number): WorkspaceFile[] {
  return Array.from({ length: count }, (_, index) =>
    fileEntry(workspaceId, { path: `f${String(index).padStart(5, "0")}.md` })
  );
}

function symlinkEntry(workspaceId: WorkspaceId, path: string, target: string) {
  return {
    ...directoryEntry(workspaceId, path),
    target,
    type: "symlink",
  } satisfies WorkspaceEntry;
}

describe("SqliteWorkspaceStore", () => {
  test("refuses an empty scope or one holding unstorable text", async () => {
    const database = await memory.open();
    for (const scope of ["", ...UNSTORABLE.map(([, bad]) => bad("scope"))]) {
      expect(
        () => new SqliteWorkspaceStore({ database, scope }),
        JSON.stringify(scope)
      ).toThrow(RangeError);
    }
  });

  test.each(UNSTORABLE)(
    "refuses text holding %s in every write field, by name, and matches no row for it on a read or delete",
    async (_kind, bad) => {
      let committed = 0;
      const store = new SqliteWorkspaceStore({
        database: await memory.open(),
        onCommit: () => {
          committed += 1;
          return Promise.resolve();
        },
        scope: "s",
      });
      const workspace = registration({
        path: newRoot("kept"),
        sourceId: "source",
      });
      const file = fileEntry(workspace.id, { path: "a.md" });
      const link = symlinkEntry(workspace.id, "link", "a.md");
      await seed(store, workspace, [file, link]);
      const before = {
        entries: await store.listEntries(workspace.id),
        list: await store.listWorkspaces(),
      };
      const { source } = workspace;
      const refusals: [WorkspaceStoreWrite, string][] = [
        [
          { workspace: { ...workspace, id: bad("w") as WorkspaceId } },
          "workspace.id",
        ],
        [{ workspace: { ...workspace, name: bad("name") } }, "workspace.name"],
        [
          {
            workspace: { ...workspace, source: { ...source, kind: bad("k") } },
          },
          "workspace.source.kind",
        ],
        [
          {
            workspace: { ...workspace, source: { ...source, path: bad("/p") } },
          },
          "workspace.source.path",
        ],
        [
          {
            workspace: {
              ...workspace,
              source: { ...source, sourceId: bad("i") },
            },
          },
          "workspace.source.sourceId",
        ],
        ...(
          [
            "id",
            "workspaceId",
            "name",
            "path",
            "type",
            "digest",
            "extension",
            "kind",
            "mime",
          ] as const
        ).map((field): [WorkspaceStoreWrite, string] => [
          {
            deleteEntries: [file.id],
            putEntries: [file, { ...file, [field]: bad(field) }],
            workspace,
          },
          `putEntries[1].${field}`,
        ]),
        [
          { putEntries: [{ ...link, target: bad("t") }], workspace },
          "putEntries[0].target",
        ],
      ];
      for (const [write, field] of refusals) {
        await expect(store.commit(write), field).rejects.toThrow(
          `cannot store ${field}: text holding U+0000 or a lone surrogate`
        );
        await expect(
          store.transaction((view) => view.commit(write)),
          `${field} in a transaction`
        ).rejects.toThrow(`cannot store ${field}`);
      }
      await expect(
        new WorkspaceCatalog(store, () => undefined).create({
          entries: [],
          workspace: registration({ name: bad("via catalog"), path: "/c" }),
        }),
        "via catalog"
      ).rejects.toThrow(RangeError);
      expect(committed, "hook runs only for the seed").toBe(1);
      expect(await store.listWorkspaces(), "list after refusals").toEqual(
        before.list
      );
      expect(
        await store.listEntries(workspace.id),
        "entries after refusals"
      ).toEqual(before.entries);

      const lookalikes = ["�", "", "x"].map((key) =>
        registration({ id: key as WorkspaceId, path: key, sourceId: key })
      );
      const lookalikeEntries = lookalikes.map((each) =>
        fileEntry(each.id, {
          id: each.id as string as WorkspaceEntryId,
          path: "a.md",
        })
      );
      for (const [index, each] of lookalikes.entries()) {
        await seed(store, each, [lookalikeEntries[index] as WorkspaceFile]);
      }
      const seeded = await store.listWorkspaces();
      for (const key of [bad("x").slice(0, 2), bad("")]) {
        const id = key as WorkspaceId;
        const entryId = key as WorkspaceEntryId;
        const label = JSON.stringify(key);
        expect(await store.getWorkspace(id), `${label} by id`).toBeNull();
        expect(
          await store.getWorkspace({ path: key }),
          `${label} by path`
        ).toBeNull();
        expect(
          await store.getWorkspace({ sourceId: key }),
          `${label} by sourceId`
        ).toBeNull();
        expect(await store.listEntries(id), `${label} entries`).toEqual([]);
        expect(await store.getEntry(id, entryId), `${label} entry`).toBeNull();
        expect(
          await store.getEntry("x" as WorkspaceId, entryId),
          `${label} entry of x`
        ).toBeNull();
        await store.commit({ removeWorkspace: id });
        await store.commit({
          deleteEntries: [entryId],
          workspace: lookalikes[2] as WorkspaceRegistration,
        });
      }
      expect(await store.listWorkspaces(), "lookalikes kept").toEqual(seeded);
      for (const [index, each] of lookalikes.entries()) {
        expect(
          await store.listEntries(each.id),
          `lookalike ${index} entries`
        ).toEqual([lookalikeEntries[index]]);
      }
    }
  );

  test("refuses numbers the schema accepts and an integer column cannot keep, naming the field", async () => {
    const store = new SqliteWorkspaceStore({
      database: await memory.open(),
      scope: "s",
    });
    const workspace = registration({ path: newRoot("numbers") });
    const negativeZero = fileEntry(workspace.id, { bytes: -0, path: "z" });
    expect(
      workspaceEntrySchema.safeParse(negativeZero).success,
      "schema accepts -0"
    ).toBe(true);

    const refusals: [WorkspaceStoreWrite, string][] = [
      [
        { putEntries: [negativeZero], workspace },
        "SqliteWorkspaceStore cannot store putEntries[0].bytes: SQLite keeps",
      ],
      [
        {
          putEntries: [fileEntry(workspace.id, { bytes: 0.5, path: "half" })],
          workspace,
        },
        "cannot store putEntries[0].bytes",
      ],
      [
        { workspace: { ...workspace, lastReconciledAt: Number.NaN } },
        "cannot store workspace.lastReconciledAt",
      ],
      [
        {
          putEntries: [
            fileEntry(workspace.id, { path: "a", updatedAt: Number.NaN }),
          ],
          workspace,
        },
        "cannot store putEntries[0].updatedAt",
      ],
    ];
    for (const [write, message] of refusals) {
      await expect(store.commit(write), message).rejects.toThrow(message);
    }
    expect(await store.getWorkspace(workspace.id), "nothing landed").toBeNull();
  });

  test("runs onCommit inside the commit after the store's statements, with the whole write, and refuses its call to its own store", async () => {
    const database = await withChanges();
    const seen: { rows: number; write: WorkspaceStoreWrite }[] = [];
    const outcomes: string[] = [];
    const workspace = registration({ path: newRoot("hooked") });
    const entries = rootFiles(workspace.id, 2);
    const attempt = async (call: () => Promise<unknown>) => {
      outcomes.push(
        await Promise.race([
          call().then(
            () => "resolved",
            (error: unknown) => String(error)
          ),
          new Promise<string>((resolve) => {
            setTimeout(() => resolve("still pending"), 1000);
          }),
        ])
      );
    };
    let store: SqliteWorkspaceStore | undefined;
    store = new SqliteWorkspaceStore({
      database,
      onCommit: async (transaction, write) => {
        const outer = store as SqliteWorkspaceStore;
        await attempt(() => outer.getWorkspace(workspace.id));
        await attempt(() => outer.listWorkspaces());
        await attempt(() => outer.listEntries(workspace.id));
        await attempt(() => outer.commit({ workspace }));
        await attempt(() => outer.transaction(() => Promise.resolve()));
        const rows = await transaction
          .select()
          .from(workspaceEntries)
          .where(eq(workspaceEntries.scope, "host"));
        seen.push({ rows: rows.length, write });
        await transaction
          .insert(changes)
          .values({ workspace: write.workspace?.id ?? "removal" });
      },
      scope: "host",
    });

    await seed(store, workspace, entries);

    expect(seen, "hook saw the rows and the write").toEqual([
      { rows: 2, write: { putEntries: entries, workspace } },
    ]);
    expect(await database.select().from(changes), "hook's own row").toEqual([
      { workspace: workspace.id },
    ]);
    expect(outcomes, "reentry").toHaveLength(5);
    for (const outcome of outcomes) {
      expect(outcome, "reentry refused").toContain("ReentrantCallError");
      expect(outcome, "reentry names the way out").toContain(
        "the transaction passed to onCommit"
      );
    }
    expect(await store.getWorkspace(workspace.id), "commit landed").toEqual(
      workspace
    );
  });

  test.each([
    ["memory", memory],
    ["file", files],
  ] as const)(
    "onCommit receives the write as it stood when commit was called, not the caller's object (%s)",
    async (_location, databases) => {
      const received: WorkspaceStoreWrite[] = [];
      const store = new SqliteWorkspaceStore({
        database: await databases.open(),
        onCommit: (_transaction, write) => {
          received.push(write);
          return Promise.resolve();
        },
        scope: "host",
      });
      const saveOf = (label: string) => {
        const workspace = registration({ path: newRoot(label) });
        return {
          putEntries: [fileEntry(workspace.id, { path: "a.md" })],
          workspace,
        };
      };
      const change = (save: ReturnType<typeof saveOf>) => {
        Object.assign(save.workspace, { name: "changed", updatedAt: 0 });
        for (const entry of save.putEntries) {
          Object.assign(entry, { path: "changed.md" });
        }
        save.putEntries.push(fileEntry(save.workspace.id, { path: "late.md" }));
      };

      const held = Promise.withResolvers<undefined>();
      const entered = Promise.withResolvers<undefined>();
      const running = store.transaction(async () => {
        entered.resolve(undefined);
        await held.promise;
      });
      await entered.promise;
      const queued = saveOf("queued");
      const expected: WorkspaceStoreWrite[] = [structuredClone(queued)];
      const landing = store.commit(queued);
      change(queued);
      held.resolve(undefined);
      await Promise.all([running, landing]);
      const viewed = saveOf("viewed");
      expected.push(structuredClone(viewed));
      await store.transaction(async (view) => {
        const committed = view.commit(viewed);
        change(viewed);
        await committed;
      });

      expect(received, "writes as called").toEqual(expected);
      expect(received[0], "queued is a copy").not.toBe(queued);
      expect(received[1], "viewed is a copy").not.toBe(viewed);
      for (const write of received) {
        const id = write.workspace?.id as WorkspaceId;
        expect(await store.getWorkspace(id), "stored registration").toEqual(
          write.workspace
        );
        expect(await store.listEntries(id), "stored entries").toEqual(
          write.putEntries
        );
      }
    }
  );

  test("rolls back a save larger than one batch, and onCommit's own statements, when onCommit throws", async () => {
    const database = await withChanges();
    const store = new SqliteWorkspaceStore({
      database,
      onCommit: async (transaction, write) => {
        await transaction
          .insert(changes)
          .values({ workspace: write.workspace?.id ?? "" });
        throw new Error("host refused");
      },
      scope: "host",
    });
    const workspace = registration({ path: newRoot("refused") });

    await expect(
      seed(store, workspace, rootFiles(workspace.id, 5000)),
      "refused save"
    ).rejects.toThrow("host refused");
    expect(await rowCounts(database), "store rows").toEqual({
      entries: 0,
      registrations: 0,
    });
    expect(await database.select().from(changes), "hook rows").toEqual([]);
  });

  test("joins a host transaction given as the database", async () => {
    const database = await memory.open();
    const workspace = registration({ path: newRoot("joined") });

    await expect(
      database.transaction(async (transaction) => {
        const joined = new SqliteWorkspaceStore({
          database: transaction,
          scope: "s",
        });
        await seed(joined, workspace, rootFiles(workspace.id, 1));
        expect(
          await joined.getWorkspace(workspace.id),
          "inside the host"
        ).toEqual(workspace);
        expect(
          (await joined.listWorkspaces()).total,
          "listed inside the host"
        ).toBe(1);
        throw new Error("host rolled back");
      })
    ).rejects.toThrow("host rolled back");
    expect(await rowCounts(database), "after the host rolled back").toEqual({
      entries: 0,
      registrations: 0,
    });
  });

  test("keeps a file database's records for the next connection", async () => {
    const first = await files.open();
    const workspace = registration({ path: newRoot("kept") });
    const entries = rootFiles(workspace.id, 3);
    await seed(
      new SqliteWorkspaceStore({ database: first, scope: "s" }),
      workspace,
      entries
    );

    const reopened = new SqliteWorkspaceStore({
      database: await files.reopen(first),
      scope: "s",
    });
    expect(
      await reopened.getWorkspace(workspace.id),
      "registration after reopen"
    ).toEqual(workspace);
    expect(
      await reopened.listEntries(workspace.id),
      "entries after reopen"
    ).toEqual(entries);
  });

  test("reads every kind of entry back as written, so an update as given or as read emits and publishes nothing", async () => {
    const events: unknown[] = [];
    const published: unknown[] = [];
    const store = new SqliteWorkspaceStore({
      database: await memory.open(),
      onCommit: (_transaction, write) => {
        events.push(...(write.events ?? []));
        return Promise.resolve();
      },
      scope: "s",
    });
    const catalog = new WorkspaceCatalog(store, (delivered) => {
      published.push(...delivered);
    });
    const workspace = registration({ path: newRoot("same") });
    const given: WorkspaceEntry[] = [
      directoryEntry(workspace.id, "docs"),
      fileEntry(workspace.id, { path: "docs/a.md" }),
      fileEntry(workspace.id, { extension: null, mime: null, path: "docs/p" }),
      symlinkEntry(workspace.id, "link", "docs/a.md"),
      { ...directoryEntry(workspace.id, "socket"), type: "socket" },
      { ...directoryEntry(workspace.id, "device"), type: "device" },
      { ...directoryEntry(workspace.id, "pipe"), type: "pipe" },
    ];
    await catalog.create({ entries: given, workspace });
    events.length = 0;
    published.length = 0;
    const stored = await store.listEntries(workspace.id);
    expect(
      [...stored].sort((a, b) => a.path.localeCompare(b.path)),
      "read back"
    ).toEqual([...given].sort((a, b) => a.path.localeCompare(b.path)));

    for (const [label, updated] of [
      ["as given", given],
      ["as read", stored],
    ] as const) {
      expect(
        await catalog.applyChange({
          change: { deleted: [], inserted: [], updated },
          updatedAt: 9000,
          workspaceId: workspace.id,
        }),
        label
      ).toEqual({ kind: "committed" });
    }

    expect(events, "events").toEqual([]);
    expect(published, "published").toEqual([]);
    expect(await store.getWorkspace(workspace.id), "registration").toEqual(
      workspace
    );
    expect(await store.listEntries(workspace.id), "entries").toEqual(stored);
  });

  test("lands writes, reads, deletes, and removals larger than maxParameters (D1 100-param cap) whole or not at all", async () => {
    const database = await memory.open();
    let refuseRemoval = true;
    const removals: WorkspaceStoreWrite[] = [];
    const store = new SqliteWorkspaceStore({
      database,
      maxParameters: SQLITE_D1_MAX_PARAMETERS,
      onCommit: (_transaction, write) => {
        if (write.removeWorkspace === undefined) {
          return Promise.resolve();
        }
        removals.push(write);
        if (refuseRemoval) {
          refuseRemoval = false;
          return Promise.reject(new Error("host refused"));
        }
        return Promise.resolve();
      },
      scope: "d1",
    });
    const catalog = new WorkspaceCatalog(store, () => undefined);
    const workspace = registration({ path: newRoot("large") });
    const kept = registration({ path: newRoot("kept") });
    const entries = rootFiles(workspace.id, 1200);

    expect(await catalog.create({ entries, workspace }), "create").toEqual({
      kind: "committed",
    });
    await catalog.create({ entries: rootFiles(kept.id, 1), workspace: kept });
    expect(
      (await store.listEntries(workspace.id)).map((entry) => entry.path),
      "listed"
    ).toEqual(entries.map((entry) => entry.path));
    expect(
      await store.countEntries(workspace.id, { type: "file" }),
      "counted"
    ).toBe(1200);
    expect(
      (await store.listEntriesPage(workspace.id, { cursor: 600, limit: 150 }))
        .items,
      "page"
    ).toEqual(entries.slice(600, 750));

    const dropped = entries.slice(0, 700);
    await store.commit({
      deleteEntries: dropped.map((entry) => entry.id),
      workspace,
    });
    expect(await rowCounts(database), "after deleting 700").toEqual({
      entries: 501,
      registrations: 2,
    });

    await expect(
      catalog.remove(workspace.id),
      "refused removal"
    ).rejects.toThrow("host refused");
    expect(await rowCounts(database), "after the refused removal").toEqual({
      entries: 501,
      registrations: 2,
    });
    expect(await catalog.remove(workspace.id), "removal").toEqual({
      kind: "removed",
    });
    expect(await rowCounts(database), "after removal").toEqual({
      entries: 1,
      registrations: 1,
    });
    expect(await catalog.getWorkspace(kept.id), "kept").toEqual(kept);
    const removal = {
      events: [
        {
          at: expect.any(String),
          id: expect.any(String),
          type: "workspace.removed",
          workspaceId: workspace.id,
        },
      ],
      expectedRevision: workspace.revision,
      removeWorkspace: workspace.id,
    };
    expect(removals, "removal writes").toEqual([removal, removal]);
    expect(removals[0]?.events?.[0]?.id, "fresh event per attempt").not.toBe(
      removals[1]?.events?.[0]?.id
    );
  });

  test("searches an index for every read and a removal, with no scan and no sort", async () => {
    const database = await files.open();
    const queries: string[] = [];
    const store = new SqliteWorkspaceStore({
      database: files.connect(database, {
        onQuery: (query) => queries.push(query),
      }),
      scope: "s",
    });
    const plansOf = async (call: () => Promise<unknown>) => {
      queries.length = 0;
      await call();
      return Promise.all(
        queries
          .filter(
            (query) => query.startsWith("select") || query.startsWith("delete")
          )
          .map(async (query) => {
            const steps = await database.all<{ detail: string }>(
              sql.raw(`EXPLAIN QUERY PLAN ${query}`)
            );
            return steps.map((step) => step.detail).join("; ");
          })
      );
    };
    const w = "w" as WorkspaceId;
    const e = "e" as WorkspaceEntryId;
    const cases: [string, () => Promise<unknown>, (string | null)[]][] = [
      [
        "getWorkspace",
        () => store.getWorkspace(w),
        ["sqlite_autoindex_workspaces_1"],
      ],
      [
        "getWorkspace by path",
        () => store.getWorkspace({ path: "/p" }),
        ["workspaces_scope_source_path"],
      ],
      [
        "getWorkspace by sourceId",
        () => store.getWorkspace({ sourceId: "id" }),
        ["workspaces_scope_source_id"],
      ],
      [
        "listWorkspaces",
        () => store.listWorkspaces(),
        [null, "workspaces_scope_created"],
      ],
      [
        "getEntry",
        () => store.getEntry(w, e),
        ["sqlite_autoindex_workspace_entries_1"],
      ],
      ["listEntries", () => store.listEntries(w), [null]],
      [
        "listEntriesPage",
        () => store.listEntriesPage(w),
        [null, "workspace_entries_scope_workspace_path"],
      ],
      [
        "listEntriesPage by type",
        () => store.listEntriesPage(w, { type: "file" }),
        [
          "workspace_entries_scope_workspace_type_path",
          "workspace_entries_scope_workspace_type_path",
        ],
      ],
      [
        "countEntries by type",
        () => store.countEntries(w, { type: "file" }),
        ["workspace_entries_scope_workspace_type_path"],
      ],
      [
        "removeWorkspace",
        () => store.commit({ removeWorkspace: w }),
        [null, "sqlite_autoindex_workspaces_1"],
      ],
    ];
    for (const [label, call, indexes] of cases) {
      const plans = await plansOf(call);
      expect(plans, `${label} statements`).toHaveLength(indexes.length);
      for (const [step, plan] of plans.entries()) {
        const index = indexes[step] ?? String.raw`\S+`;
        expect(plan, `${label} step ${step}`).toMatch(
          new RegExp(
            String.raw`^SEARCH \S+ USING (COVERING )?INDEX ${index} \(scope=\?`
          )
        );
        expect(plan, `${label} step ${step} scans`).not.toContain("SCAN");
        expect(plan, `${label} step ${step} sorts`).not.toContain(
          "TEMP B-TREE"
        );
      }
    }
  });

  test("reads an entry row it did not write when well formed, and refuses a malformed one naming the scope, Workspace, entry, and column", async () => {
    const database = await memory.open();
    const store = new SqliteWorkspaceStore({ database, scope: "s" });
    const rowOf = (workspaceId: string) =>
      ({
        bytes: null,
        createdAt: 1,
        digest: null,
        extension: null,
        id: "e",
        kind: null,
        mime: null,
        name: "e",
        path: "e",
        scope: "s",
        target: null,
        updatedAt: 1,
        workspaceId,
      }) as const;
    const fileRow = (workspaceId: string) =>
      ({
        ...rowOf(workspaceId),
        bytes: 4,
        digest: "d",
        extension: "md",
        kind: "document",
        mime: "text/markdown",
        type: "file",
      }) as const;
    const malformed: [string, Record<string, unknown>, string][] = [
      [
        "missing-digest",
        { ...fileRow("missing-digest"), digest: null },
        "column digest is null on a file row",
      ],
      [
        "unknown-kind",
        { ...fileRow("unknown-kind"), kind: "spreadsheet" },
        'column kind holds "spreadsheet", which is no file kind',
      ],
      [
        "no-target",
        { ...rowOf("no-target"), type: "symlink" },
        "column target is null on a symlink row",
      ],
      [
        "directory-bytes",
        { ...rowOf("directory-bytes"), bytes: 4, type: "directory" },
        "column bytes holds a value on a directory row, which has none",
      ],
      [
        "unknown-type",
        { ...rowOf("unknown-type"), type: "fifo" },
        'column type holds "fifo", which is no entry type',
      ],
    ];
    await database
      .insert(workspaceEntries)
      .values([
        fileRow("good"),
        ...malformed.map(([, row]) => row),
      ] as unknown as (typeof workspaceEntries.$inferInsert)[]);

    const { scope: _scope, target: _target, ...entry } = fileRow("good");
    expect(
      await store.getEntry("good" as WorkspaceId, "e" as WorkspaceEntryId),
      "well formed"
    ).toEqual(entry);
    for (const [workspaceId, , fault] of malformed) {
      const message = `SqliteWorkspaceStore cannot read entry "e" of Workspace "${workspaceId}" in scope "s": ${fault}`;
      await expect(
        store.getEntry(workspaceId as WorkspaceId, "e" as WorkspaceEntryId),
        `${workspaceId} by getEntry`
      ).rejects.toThrow(message);
      await expect(
        store.listEntries(workspaceId as WorkspaceId),
        `${workspaceId} by listEntries`
      ).rejects.toThrow(message);
    }
  });

  test("omits exact total when exactTotal is false", async () => {
    const store = new SqliteWorkspaceStore({
      database: await memory.open(),
      exactTotal: false,
      scope: "exact-total-off",
    });
    const w1 = registration({ createdAt: 1, path: newRoot("w1") });
    const w2 = registration({ createdAt: 2, path: newRoot("w2") });
    const f1 = fileEntry(w1.id, { path: "a.md" });
    const f2 = fileEntry(w1.id, { path: "b.md" });
    await store.commit({ putEntries: [f1, f2], workspace: w1 });
    await store.commit({ workspace: w2 });

    const wsPage = await store.listWorkspaces({ limit: 1 });
    expect(wsPage.items, "workspaces page").toEqual([w1]);
    expect(wsPage.total, "workspaces total omitted").toBeUndefined();
    expect(wsPage.nextCursor, "workspaces next cursor").toBe(1);

    const entryPage = await store.listEntriesPage(w1.id, { limit: 1 });
    expect(entryPage.items, "entries page").toEqual([f1]);
    expect(entryPage.total, "entries total omitted").toBeUndefined();
    expect(entryPage.nextCursor, "entries next cursor").toBe(1);
  });
});

describe.each([
  ["memory", memory],
  ["file", files],
] as const)(
  "two catalogs over one SqliteWorkspaceStore (%s)",
  (_location, databases) => {
    test("lets only one of two catalogs register a root", async () => {
      const store = new SqliteWorkspaceStore({
        database: await databases.open(),
        scope: "s",
      });
      const [first, second] = [
        new WorkspaceCatalog(store, () => undefined),
        new WorkspaceCatalog(store, () => undefined),
      ];
      const root = newRoot("contested");
      const [a, b] = [
        registration({ path: root }),
        registration({ path: root }),
      ];

      const results = await Promise.all([
        first.create({ entries: [], workspace: a }),
        second.create({ entries: [], workspace: b }),
      ]);

      expect(results, "outcomes").toEqual([
        { kind: "committed" },
        { existingId: a.id, kind: "workspace-exists" },
      ]);
      expect((await store.listWorkspaces()).items, "registered").toEqual([a]);
    });
  }
);

describe("another connection to the same file", () => {
  test("keeps a commit from another connection from landing between a list's count and its page", async () => {
    const database = await files.open();
    let attempted: string | undefined;
    const reader = files.connect(database, {
      onQuery: (query) => {
        if (attempted === undefined && query.includes("order by")) {
          attempted = execInAnotherProcess(files.path(database), [
            "BEGIN IMMEDIATE",
            `INSERT INTO workspaces (created_at, id, last_reconciled_at, name, revision, scope, source_kind, source_path, source_id, updated_at)
                VALUES (0, 'b', 0, 'b', 1, 's', 'host', '/b', NULL, 0)`,
            "COMMIT",
          ]);
        }
      },
    });
    const workspace = registration({ path: newRoot("a") });
    await seed(new SqliteWorkspaceStore({ database, scope: "s" }), workspace);

    const page = await new SqliteWorkspaceStore({
      database: reader,
      scope: "s",
    }).listWorkspaces();

    expect(attempted, "other process").toMatch(LOCKED);
    expect(page, "page").toEqual({ items: [workspace], total: 1 });
  });

  test("refuses a commit from another connection during a transaction, and lands nothing of it", async () => {
    const database = await files.open();
    const store = new SqliteWorkspaceStore({ database, scope: "s" });
    const elsewhere = new SqliteWorkspaceStore({
      database: files.connect(database),
      scope: "s",
    });
    const workspace = registration({ path: newRoot("a") });
    await seed(store, workspace);

    const outcome = await store.transaction(async (view) => {
      const refused = await elsewhere
        .commit({ workspace: { ...workspace, name: "outside" } })
        .then(
          () => "landed",
          (error: unknown) => String(error)
        );
      const after = await view.getWorkspace(workspace.id);
      await view.commit({
        putEntries: [fileEntry(workspace.id, { path: "a.md" })],
        workspace: { ...workspace, name: "inside" },
      });
      return { after, refused };
    });

    expect(outcome.refused, "outside commit").toContain("SQLITE_BUSY");
    expect(outcome.after, "inside view").toEqual(workspace);
    expect(
      (await elsewhere.getWorkspace(workspace.id))?.name,
      "after commit"
    ).toBe("inside");
  });
});
