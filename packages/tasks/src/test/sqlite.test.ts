import { settlesWithin } from "@foundry/core/testing";
import { INITIAL_REVISION } from "@foundry/lib/revision";
import { SQLITE_D1_MAX_PARAMETERS } from "@foundry/lib/sqlite";
import {
  type ChildScript,
  execInAnotherProcess,
  startLibsqlWriter,
} from "@foundry/lib/testing";
import { toIsoString } from "@foundry/lib/time";
import {
  type Task,
  TaskConflictError,
  type TaskEvent,
  type TaskId,
  Tasks,
  taskId,
} from "@foundry/tasks";
import type { TaskStore, TaskStoreWrite } from "@foundry/tasks/store";
import {
  listTaskPage,
  rebuildTaskMetadataIndex,
  SqliteTaskStore,
} from "@foundry/tasks/store/sqlite";
import { taskMetadata, tasks as taskRows } from "@foundry/tasks/store/tables";
import { eq, sql } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { describe, expect, test } from "vitest";
import { steppingClock } from "./helpers/clock";
import { ids } from "./helpers/ids";
import { fixturePath } from "./helpers/paths";
import { libsqlDatabases } from "./helpers/sqlite";

const LOCKED = /locked|busy/i;

async function loadSnapshot(store: TaskStore) {
  const [rows, dependencies] = await Promise.all([
    store.list(),
    store.listDependencies(),
  ]);
  return { dependencies, tasks: rows };
}

const BASE_TIME = Date.parse("2026-11-01T00:00:00.000Z");
const clock = () => BASE_TIME;
const id = (value: string) => value as TaskId;

const UNSTORABLE: [string, (plain: string) => string][] = [
  ["U+0000", (plain) => `${plain}\u0000tail`],
  ["a lone high surrogate", (plain) => `${plain}\uD800`],
  ["a lone low surrogate", (plain) => `\uDC00${plain}`],
];

function taskRecord(name: string, overrides: Partial<Task> = {}): Task {
  const path = overrides.path ?? fixturePath(name);
  return {
    createdAt: BASE_TIME,
    depth: overrides.depth ?? path.length / 6 - 1,
    description: null,
    id: id(name),
    metadata: {},
    parentId: null,
    path,
    revision: INITIAL_REVISION,
    scope: "s",
    settledAt: null,
    status: "open",
    tags: [],
    title: name,
    updatedAt: BASE_TIME,
    ...overrides,
  };
}
const memory = libsqlDatabases("memory");
const files = libsqlDatabases("file");

const changes = sqliteTable("changes", {
  event: text("event", { mode: "json" }).notNull(),
});

async function withChanges() {
  const database = await memory.open();
  await database.run(sql`CREATE TABLE "changes" ("event" text NOT NULL)`);
  return database;
}

describe("SqliteTaskStore", () => {
  test("refuses an empty scope", async () => {
    const database = await memory.open();
    expect(() => new SqliteTaskStore({ database, scope: "" })).toThrow(
      RangeError
    );
  });

  test.each(UNSTORABLE)(
    "refuses, before writing anything, %s in a text field, naming it",
    async (_kind, bad) => {
      let committed = 0;
      const store = new SqliteTaskStore({
        database: await memory.open(),
        onCommit: () => {
          committed += 1;
          return Promise.resolve();
        },
        scope: "s",
      });
      const backlog = new Tasks({ clock, store });
      const kept = await backlog.create({ title: "kept" });
      const before = await loadSnapshot(store);
      const refusals: [TaskStoreWrite, string][] = [
        [{ putTasks: [{ ...kept, title: bad("title") }] }, "putTasks[0].title"],
        [
          { putTasks: [kept, { ...kept, description: bad("d"), id: id("b") }] },
          "putTasks[1].description",
        ],
        [{ putTasks: [{ ...kept, id: id(bad("id")) }] }, "putTasks[0].id"],
        [
          { putTasks: [{ ...kept, parentId: id(bad("parent")) }] },
          "putTasks[0].parentId",
        ],
        [{ putTasks: [{ ...kept, path: bad("000001") }] }, "putTasks[0].path"],
        [
          {
            deleteTasks: [kept.id],
            putDependencies: [{ dependsOnId: id(bad("t")), taskId: kept.id }],
          },
          "putDependencies[0].dependsOnId",
        ],
      ];
      for (const [write, field] of refusals) {
        await expect(store.commit(write)).rejects.toThrow(
          `cannot store ${field}: text holding U+0000 or a lone surrogate`
        );
        await expect(
          store.transaction((view) => view.commit(write))
        ).rejects.toThrow(`cannot store ${field}`);
      }
      await expect(backlog.create({ title: bad("via Tasks") })).rejects.toThrow(
        RangeError
      );

      expect(committed).toBe(1);
      expect(await loadSnapshot(store)).toEqual(before);
      const json = await backlog.create({
        metadata: { note: bad("m") },
        tags: [bad("t")],
        title: "json",
      });
      expect(await store.get(json.id)).toEqual(json);
    }
  );

  test.each(UNSTORABLE)(
    "touches no other row for a read or delete by a key holding %s",
    async (_kind, bad) => {
      const store = new SqliteTaskStore({
        database: await memory.open(),
        scope: "s",
      });
      const lookalikes = ["\uFFFD", "", "x"].map((name) =>
        taskRecord(name, { title: `lookalike ${JSON.stringify(name)}` })
      );
      const edges = lookalikes.map((record) => ({
        dependsOnId: record.id,
        taskId: record.id,
      }));
      await store.commit({ putDependencies: edges, putTasks: lookalikes });
      const key = id(bad("x").slice(0, 2));

      expect(await store.get(key)).toBeNull();
      expect(await store.get(id(bad("")))).toBeNull();
      await store.commit({
        deleteDependencies: [{ dependsOnId: key, taskId: key }],
        deleteTasks: [key, id(bad(""))],
      });
      expect(await loadSnapshot(store)).toEqual({
        dependencies: edges,
        tasks: lookalikes,
      });
    }
  );

  test.each(UNSTORABLE)("refuses a scope holding %s", async (_kind, bad) => {
    const database = await memory.open();
    expect(
      () => new SqliteTaskStore({ database, scope: bad("scope") })
    ).toThrow(RangeError);
  });

  test("runs onCommit inside the commit, after the store's statements, with the whole write", async () => {
    const database = await withChanges();
    const seen: { readonly rows: number; readonly write: TaskStoreWrite }[] =
      [];
    const store = new SqliteTaskStore({
      database,
      onCommit: async (transaction, write) => {
        const rows = await transaction
          .select()
          .from(taskRows)
          .where(eq(taskRows.scope, "host"));
        seen.push({ rows: rows.length, write });
        for (const event of write.events ?? []) {
          await transaction.insert(changes).values({ event });
        }
      },
      scope: "host",
    });
    const created = await new Tasks({ clock, store }).create({ title: "a" });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.rows).toBe(1);
    expect(seen[0]?.write.putTasks).toEqual([created]);
    const [recorded] = await database.select().from(changes);
    expect(recorded?.event).toEqual({
      at: toIsoString(created.createdAt),
      dependencies: { added: [], removed: [] },
      id: expect.any(String),
      tasks: [
        {
          id: created.id,
          kind: "created" as const,
          revision: created.revision,
          status: created.status,
        },
      ],
      type: "tasks.changed",
    });
  });

  test.each([
    ["memory", memory],
    ["file", files],
  ] as const)(
    "onCommit receives the write as it stood when commit was called, not the caller's object (%s)",
    async (_location, databases) => {
      const received: TaskStoreWrite[] = [];
      const store = new SqliteTaskStore({
        database: await databases.open(),
        onCommit: (_transaction, write) => {
          received.push(write);
          return Promise.resolve();
        },
        scope: "host",
      });
      const writeOf = (name: string) => {
        const record = taskRecord(name, {
          metadata: { list: ["x"] },
          scope: "host",
        });
        return {
          events: [
            {
              at: toIsoString(record.createdAt),
              dependencies: { added: [], removed: [] },
              id: `event-${name}`,
              tasks: [
                {
                  id: record.id,
                  kind: "created" as const,
                  revision: record.revision,
                  status: record.status,
                },
              ],
              type: "tasks.changed",
            } satisfies TaskEvent,
          ],
          putTasks: [record],
        };
      };
      const change = (write: ReturnType<typeof writeOf>) => {
        for (const record of write.putTasks) {
          Object.assign(record, { title: "changed" });
          (record.metadata.list as string[]).push("changed");
        }
        for (const delta of write.events.flatMap((event) => event.tasks)) {
          Object.assign(delta, { status: "cancelled" });
        }
        write.putTasks.push(taskRecord("late"));
      };

      const held = Promise.withResolvers<void>();
      const entered = Promise.withResolvers<void>();
      const running = store.transaction(async () => {
        entered.resolve();
        await held.promise;
      });
      await entered.promise;
      const queued = writeOf("queued");
      const expected = [structuredClone(queued)];
      const landing = store.commit(queued);
      change(queued);
      held.resolve();
      await Promise.all([running, landing]);
      const viewed = writeOf("viewed");
      expected.push(structuredClone(viewed));
      await store.transaction(async (view) => {
        const committed = view.commit(viewed);
        change(viewed);
        await committed;
      });

      expect(received).toEqual(expected);
      expect(received[0]).not.toBe(queued);
      expect(received[1]).not.toBe(viewed);
      expect(await store.list()).toEqual(
        received.flatMap((write) => write.putTasks ?? [])
      );
    }
  );

  test("runs onCommit for a write that changed nothing, which has no events", async () => {
    const writes: TaskStoreWrite[] = [];
    const store = new SqliteTaskStore({
      database: await memory.open(),
      onCommit: (_transaction, write) => {
        writes.push(write);
        return Promise.resolve();
      },
      scope: "host",
    });
    const backlog = new Tasks({ clock, store });
    const task = await backlog.create({ title: "a" });
    await backlog.update(task.id, { status: "open" });

    expect(writes).toHaveLength(2);
    expect(writes[1]).not.toHaveProperty("events");
  });

  test("refuses an onCommit that calls its own store", async () => {
    const outcomes: string[] = [];
    let store: SqliteTaskStore | undefined;
    const attempt = async (call: () => Promise<unknown>) => {
      outcomes.push(await settlesWithin(call(), 1000));
    };
    store = new SqliteTaskStore({
      database: await memory.open(),
      onCommit: async (transaction) => {
        const outer = store as SqliteTaskStore;
        await attempt(() => outer.get(id("a")));
        await attempt(() => outer.list());
        await attempt(() => outer.listDependencies());
        await attempt(() => outer.commit({}));
        await attempt(() => outer.transaction(() => Promise.resolve()));
        await transaction.select().from(taskRows);
      },
      scope: "s",
    });

    const created = await new Tasks({ clock, store }).create({ title: "a" });

    expect(outcomes).toHaveLength(5);
    for (const outcome of outcomes) {
      expect(outcome).toContain("ReentrantCallError");
      expect(outcome).toContain("the transaction passed to onCommit");
    }
    expect(await store.get(created.id)).toEqual(created);
  });

  test("rolls back the store's statements and onCommit's own when onCommit throws", async () => {
    const database = await withChanges();
    const store = new SqliteTaskStore({
      database,
      onCommit: async (transaction, write) => {
        for (const event of write.events ?? []) {
          await transaction.insert(changes).values({ event });
        }
        throw new Error("host refused");
      },
      scope: "host",
    });

    await expect(
      new Tasks({ clock, store }).create({ title: "a" })
    ).rejects.toThrow("host refused");
    expect(await loadSnapshot(store)).toEqual({ dependencies: [], tasks: [] });
    expect(await database.select().from(changes)).toEqual([]);
  });

  test("joins a host transaction passed as the database", async () => {
    const database = await memory.open();
    const task = await new Tasks({ clock }).create({ title: "a" });

    await expect(
      database.transaction(async (transaction) => {
        const joined = new SqliteTaskStore({
          database: transaction,
          scope: "s",
        });
        await joined.commit({ putTasks: [task] });
        expect(await joined.get(task.id)).toEqual(task);
        throw new Error("host rolled back");
      })
    ).rejects.toThrow("host rolled back");
    expect(
      await loadSnapshot(new SqliteTaskStore({ database, scope: "s" }))
    ).toEqual({ dependencies: [], tasks: [] });
  });

  test("carries thousands of tasks and edges in one write", async () => {
    const store = new SqliteTaskStore({
      database: await memory.open(),
      scope: "s",
    });
    const records = Array.from({ length: 4000 }, (_, index) => ({
      createdAt: BASE_TIME,
      depth: 0,
      description: null,
      id: `t${index}` as TaskId,
      metadata: {},
      parentId: null,
      path: String(index + 1).padStart(6, "0"),
      revision: INITIAL_REVISION,
      scope: "s",
      settledAt: null,
      status: "open" as const,
      tags: [],
      title: `t${index}`,
      updatedAt: BASE_TIME,
    }));
    const edges = records.slice(1).map((task) => ({
      dependsOnId: records[0]?.id as TaskId,
      taskId: task.id,
    }));
    await store.commit({ putDependencies: edges, putTasks: records });
    const stored = await loadSnapshot(store);
    expect(stored.tasks.map((task) => task.id)).toEqual(
      records.map((task) => task.id)
    );
    expect(stored.dependencies).toHaveLength(edges.length);
    await store.commit({
      deleteDependencies: edges,
      deleteTasks: records.map((task) => task.id),
    });

    expect(await loadSnapshot(store)).toEqual({ dependencies: [], tasks: [] });
  });

  test("batches writes, dependency lookups, and deletes within maxParameters (D1 100-param cap)", async () => {
    const store = new SqliteTaskStore({
      database: await memory.open(),
      maxParameters: SQLITE_D1_MAX_PARAMETERS,
      scope: "d1",
    });
    const records = Array.from({ length: 120 }, (_, index) =>
      taskRecord(`d1-${index}`, { scope: "d1" })
    );
    const edges = records.slice(1).map((task) => ({
      dependsOnId: records[0]?.id as TaskId,
      taskId: task.id,
    }));

    await store.commit({ putDependencies: edges, putTasks: records });
    expect(await store.list({ status: "open" })).toHaveLength(120);
    const deps = await store.dependenciesOf(records.map((task) => task.id));
    expect(deps).toHaveLength(edges.length);

    await store.commit({
      deleteDependencies: edges,
      deleteTasks: records.map((task) => task.id),
    });
    expect(await loadSnapshot(store)).toEqual({ dependencies: [], tasks: [] });
  });

  test("keeps a file database's records for the next connection", async () => {
    const first = await files.open();
    const tasksOnFile = new Tasks({
      clock,
      store: new SqliteTaskStore({ database: first, scope: "s" }),
    });
    const a = await tasksOnFile.create({ title: "a" });
    const b = await tasksOnFile.create({ dependsOn: [a.id], title: "b" });
    const reopened = await files.reopen(first);
    expect(
      await loadSnapshot(
        new SqliteTaskStore({ database: reopened, scope: "s" })
      )
    ).toEqual({
      dependencies: [{ dependsOnId: a.id, taskId: b.id }],
      tasks: [a, b],
    });
  });
});

function storedTask(name: string, title = name): Task {
  return {
    createdAt: BASE_TIME,
    depth: 0,
    description: null,
    id: id(name),
    metadata: {},
    parentId: null,
    path: "000001",
    revision: INITIAL_REVISION,
    scope: "s",
    settledAt: null,
    status: "open",
    tags: [],
    title,
    updatedAt: BASE_TIME,
  };
}

describe.each([
  ["memory", memory],
  ["file", files],
] as const)(
  "two Tasks over one SqliteTaskStore (%s)",
  (_location, databases) => {
    test("refuses a dependency cycle closed across the two", async () => {
      const store = new SqliteTaskStore({
        database: await databases.open(),
        scope: "s",
      });
      const first = new Tasks({ clock, store });
      const second = new Tasks({ clock, store });
      const a = await first.create({ title: "A" });
      const b = await first.create({ title: "B" });

      const results = await Promise.allSettled([
        first.addDependency(a.id, b.id),
        second.addDependency(b.id, a.id),
      ]);

      expect(
        results.map((result) =>
          result.status === "fulfilled"
            ? "fulfilled"
            : (result.reason as { code?: string }).code
        )
      ).toEqual(["fulfilled", "cycle"]);
      expect(await store.listDependencies()).toHaveLength(1);
    });
  }
);

describe("snapshot reads across connections to one file", () => {
  test("reads one state, with no commit landing between its two reads", async () => {
    const database = await files.open();
    let attempted: string | undefined;
    const reader = files.connect(database, {
      onQuery: (query) => {
        if (
          attempted === undefined &&
          query.includes('from "task_dependencies"')
        ) {
          attempted = execInAnotherProcess(files.path(database), [
            "BEGIN IMMEDIATE",
            `INSERT INTO tasks (created_at, description, id, metadata, parent_id, path, position, revision, scope, settled_at, status, tags, title, updated_at)
                VALUES (${BASE_TIME}, NULL, 'b', '{}', NULL, '000002', 2, 1, 's', NULL, 'open', '[]', 'b', ${BASE_TIME})`,
            "INSERT INTO task_dependencies (depends_on_id, position, scope, task_id) VALUES ('b', 1, 's', 'a')",
            "COMMIT",
          ]);
        }
      },
    });
    const store = new SqliteTaskStore({ database, scope: "s" });
    await store.commit({ putTasks: [storedTask("a")] });

    const snapshot = await new SqliteTaskStore({
      database: reader,
      scope: "s",
    }).transaction((view) => loadSnapshot(view));

    expect(attempted).toMatch(LOCKED);
    expect(snapshot).toEqual({ dependencies: [], tasks: [storedTask("a")] });
  });
});

describe("transactions across connections to one file", () => {
  test("refuses a second client in this process, landing nothing", async () => {
    const database = await files.open();
    const store = new SqliteTaskStore({ database, scope: "s" });
    const elsewhere = new SqliteTaskStore({
      database: files.connect(database),
      scope: "s",
    });
    const a = storedTask("a");
    await store.commit({ putTasks: [a] });

    const outcome = await store.transaction(async (view) => {
      const refused = await elsewhere
        .commit({ putTasks: [storedTask("a", "outside")] })
        .then(
          () => "landed",
          (error: unknown) => String(error)
        );
      const after = await view.get(a.id);
      await view.commit({ putTasks: [storedTask("a", "inside")] });
      return { after, refused };
    });

    expect(outcome.refused).toContain("SQLITE_BUSY");
    expect(outcome.after).toEqual(a);
    expect(await elsewhere.get(a.id)).toEqual(storedTask("a", "inside"));
  });

  test("holds off another process's write until the transaction commits", async () => {
    const database = files.connect(await files.open(), { busyTimeout: 5000 });
    const store = new SqliteTaskStore({ database, scope: "s" });
    const a = storedTask("a");
    await store.commit({ putTasks: [a] });
    let writer: ChildScript | undefined;

    try {
      const outcome = await store.transaction(async (view) => {
        writer = startLibsqlWriter(
          files.path(database),
          "UPDATE tasks SET title = ? WHERE scope = 's' AND id = 'a'",
          ["outside"]
        );
        const probe = await writer.line();
        const after = await view.get(a.id);
        await view.commit({ putTasks: [storedTask("a", "inside")] });
        return { after, probe, writer };
      });

      expect(outcome.probe).toMatch(LOCKED);
      expect(outcome.after).toEqual(a);
      expect(await outcome.writer.line()).toBe("written");
      await outcome.writer.exited();
      expect(await store.get(a.id)).toEqual(storedTask("a", "outside"));
    } finally {
      await writer?.stop();
    }
  });
});

describe("large plans", () => {
  test("pages its queries under a small parameter budget and refuses text SQLite cannot keep", async () => {
    const committed: number[] = [];
    const store = new SqliteTaskStore({
      database: await memory.open(),
      maxParameters: 32,
      onCommit: (_transaction, write) => {
        committed.push(write.putTasks?.length ?? 0);
        return Promise.resolve();
      },
      scope: "big",
    });
    const tasks = new Tasks({ clock: steppingClock(), store });
    await tasks.create({ id: "root", title: "Root" });
    const leaves = Array.from({ length: 40 }, (_unused, i) => ({
      dependsOn: i === 0 ? [] : [`leaf-${i - 1}`],
      id: `leaf-${i}`,
      parentId: "root",
      title: `Leaf ${i}`,
    }));
    await tasks.create(leaves);
    expect(committed, "commit hook").toEqual([1, 41]);

    expect(
      (await tasks.children("root")).length,
      "children across batches"
    ).toBe(40);
    expect(ids((await tasks.ready()).items), "ready across batches").toEqual([
      "leaf-0",
      "root",
    ]);
    await tasks.update(
      leaves.slice(0, 20).map((leaf) => ({ id: leaf.id, status: "completed" }))
    );
    expect(
      await tasks.availability("leaf-20"),
      "unblocked after bulk update"
    ).toEqual({ kind: "ready" });
    expect(
      (await tasks.dependencies("leaf-20")).dependsOn.map((t) => t.id),
      "relations across batches"
    ).toEqual(["leaf-19"]);
    await tasks.move("leaf-39", null);
    expect(
      (await tasks.get("root", { depth: 1 }))?.subtasks?.length,
      "subtree"
    ).toBe(39);

    await expect(
      tasks.create({ title: "nul\u0000byte" }),
      "NUL in title"
    ).rejects.toThrow(RangeError);
    expect(await tasks.get("\uD800"), "lone surrogate id").toBeNull();
    expect(
      (await tasks.list({ parentId: taskId("\uD800") })).items,
      "lone surrogate parent"
    ).toEqual([]);
  });

  test("indexes task metadata in SQLite with covering indexes, cross-scope queries, cleanup, and parameter batching", async () => {
    const database = await memory.open();
    const storeA = new SqliteTaskStore({
      database,
      maxParameters: 32,
      scope: "ws-a",
    });
    const storeB = new SqliteTaskStore({
      database,
      maxParameters: 32,
      scope: "ws-b",
    });
    const tasksA = new Tasks({ clock: steppingClock(), store: storeA });
    const tasksB = new Tasks({ clock: steppingClock(), store: storeB });

    const createdA = await tasksA.create(
      Array.from({ length: 40 }, (_unused, i) => ({
        id: `a-${i}`,
        metadata: {
          linearId: `ENG-${i}`,
          provider: "linear",
        },
        title: `Task A ${i}`,
      }))
    );
    await tasksB.create({
      id: "b-7",
      metadata: {
        linearId: "ENG-7",
        provider: "linear",
      },
      title: "Task B 7",
    });

    const scopedPlan = await database.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN SELECT id FROM tasks WHERE scope = 'ws-a' AND id IN (SELECT task_id FROM task_metadata WHERE scope = 'ws-a' AND key = '"linearId"' AND value = '"ENG-7"')`
    );
    expect(
      scopedPlan.map((row) => row.detail).join("\n"),
      "scoped metadata query uses covering index"
    ).toContain("task_metadata_scope_key_value");

    const unscopedPlan = await database.all<{ detail: string }>(
      sql`EXPLAIN QUERY PLAN SELECT id FROM tasks WHERE id IN (SELECT task_id FROM task_metadata WHERE key = '"linearId"' AND value = '"ENG-7"')`
    );
    expect(
      unscopedPlan.map((row) => row.detail).join("\n"),
      "unscoped metadata query uses covering index"
    ).toContain("task_metadata_key_value");

    const acrossScopes = await listTaskPage(database, {
      metadata: { linearId: "ENG-7" },
    });
    expect(
      ids(acrossScopes.items),
      "unscoped listTaskPage finds matches across scopes"
    ).toEqual(["a-7", "b-7"]);

    const scopedPage = await listTaskPage(
      database,
      { metadata: { linearId: "ENG-7" } },
      "ws-a"
    );
    expect(ids(scopedPage.items), "scoped listTaskPage isolates scope").toEqual(
      ["a-7"]
    );

    const batchedByIds = await storeA.list({
      ids: createdA.map((task) => task.id),
      metadata: { linearId: "ENG-35", provider: "linear" },
      scope: "ws-a",
    });
    expect(
      ids(batchedByIds),
      "list by many ids + metadata respects maxParameters"
    ).toEqual(["a-35"]);

    await tasksA.update("a-7", { metadata: { linearId: null } });
    const remainingA7 = await database
      .select()
      .from(taskMetadata)
      .where(eq(taskMetadata.taskId, taskId("a-7")));
    expect(
      remainingA7.map((row) => row.key),
      "clearing metadata key removes its index row"
    ).toEqual(['"provider"']);

    await tasksA.delete("a-7");
    const afterDeleteA7 = await database
      .select()
      .from(taskMetadata)
      .where(eq(taskMetadata.taskId, taskId("a-7")));
    expect(
      afterDeleteA7,
      "deleting task removes all its metadata index rows"
    ).toEqual([]);
  });

  test("handles large metadata filters beyond maxParameters and SQLite expression depth", async () => {
    const database = await memory.open();
    const store = new SqliteTaskStore({
      database,
      maxParameters: 32,
      scope: "wide",
    });
    const tasks = new Tasks({ clock: steppingClock(), store });

    const wideMetadata: Record<string, string> = {};
    for (let i = 0; i < 40; i += 1) {
      wideMetadata[`k${i}`] = `v${i}`;
    }
    const created = await tasks.create([
      { id: "match", metadata: wideMetadata, title: "Match" },
      {
        id: "almost",
        metadata: { ...wideMetadata, k39: "different" },
        title: "Almost",
      },
    ]);

    expect(
      ids(await store.list({ metadata: wideMetadata })),
      "40-key metadata query under maxParameters=32"
    ).toEqual(["match"]);
    expect(
      ids(
        await store.list({
          ids: created.map((t) => t.id),
          metadata: wideMetadata,
          scope: "wide",
        })
      ),
      "40-key metadata query with ids under maxParameters=32"
    ).toEqual(["match"]);

    const deepFilter: Record<string, string> = {};
    for (let i = 0; i < 1050; i += 1) {
      deepFilter[`f${i}`] = `val${i}`;
    }
    expect(
      ids(
        (await listTaskPage(database, { metadata: deepFilter }, "wide")).items
      ),
      "1050-key metadata filter does not exceed SQLite expression depth"
    ).toEqual([]);
  });

  test("rebuilds canonical metadata index for pre-existing rows and prunes stale entries", async () => {
    const database = await memory.open();
    const store = new SqliteTaskStore({ database, scope: "legacy" });
    const tasks = new Tasks({ clock: steppingClock(), store });

    const created = await tasks.create({
      id: "removed-externally",
      metadata: { linearId: "ENG-500" },
      title: "Removed externally",
    });
    await database.delete(taskRows).where(eq(taskRows.id, created.id));
    expect(
      ids((await tasks.list({ metadata: { linearId: "ENG-500" } })).items),
      "externally deleted task is never returned by metadata query"
    ).toEqual([]);

    await database.insert(taskRows).values({
      createdAt: BASE_TIME,
      description: null,
      id: taskId("preexisting"),
      metadata: {
        external: { owner: "acme", repo: "web" },
        linearId: "ENG-999",
      },
      parentId: null,
      path: "000001",
      position: 1,
      revision: INITIAL_REVISION,
      scope: "legacy",
      settledAt: null,
      status: "open",
      tags: [],
      title: "Pre-existing row",
      updatedAt: BASE_TIME,
    });

    expect(
      ids((await tasks.list({ metadata: { linearId: "ENG-999" } })).items),
      "unindexed pre-existing row not matched before backfill"
    ).toEqual([]);

    const rebuilt = await rebuildTaskMetadataIndex(database, {
      maxParameters: 32,
      scope: "legacy",
    });
    expect(rebuilt, "rebuilt task count").toBe(1);
    expect(
      await database
        .select()
        .from(taskMetadata)
        .where(eq(taskMetadata.taskId, created.id)),
      "rebuild prunes orphaned metadata index rows"
    ).toEqual([]);

    expect(
      ids(
        (
          await tasks.list({
            metadata: {
              external: { owner: "acme", repo: "web" },
              linearId: "ENG-999",
            },
          })
        ).items
      ),
      "pre-existing row matched canonically after backfill"
    ).toEqual(["preexisting"]);
  });

  test("listTaskPage with metadata works on a read-only file connection without opening a write transaction", async () => {
    const writable = await files.open();
    const store = new SqliteTaskStore({ database: writable, scope: "ro" });
    const tasks = new Tasks({ clock: steppingClock(), store });

    const wide: Record<string, string> = {};
    for (let i = 0; i < 20; i += 1) {
      wide[`k${i}`] = `v${i}`;
    }
    await tasks.create({
      id: "ro-match",
      metadata: { ...wide, linearId: "ENG-77" },
      title: "Read-only match",
    });

    const readonlyDb = files.connect(writable);
    await readonlyDb.run(sql`PRAGMA query_only = ON`);
    const guarded = Object.assign(
      Object.create(Object.getPrototypeOf(readonlyDb)) as typeof readonlyDb,
      readonlyDb,
      {
        transaction: () => {
          throw new Error(
            "read-only connection cannot open a write transaction"
          );
        },
      }
    );

    expect(
      ids(
        (
          await listTaskPage(
            guarded,
            { metadata: { linearId: "ENG-77" } },
            "ro"
          )
        ).items
      ),
      "single-key metadata query on read-only connection"
    ).toEqual(["ro-match"]);
    expect(
      ids((await listTaskPage(guarded, { metadata: wide }, "ro")).items),
      "wide metadata query on read-only connection"
    ).toEqual(["ro-match"]);
  });
});

describe("constraint classification", () => {
  test("does not misclassify non-UNIQUE SQLite constraint errors as TaskConflictError", async () => {
    const store = new SqliteTaskStore({
      database: await memory.open(),
      scope: "s",
    });
    const bad = taskRecord("null-title", {
      title: null as unknown as string,
    });
    const error = await store.commit({ putTasks: [bad] }).catch((err) => err);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TaskConflictError);
  });
});
