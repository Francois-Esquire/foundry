import { Events, observe, subscribe } from "@foundry/events";
import { SqliteEventStore } from "@foundry/events/store/sqlite";
import { eventTables, marblesEvents } from "@foundry/events/store/tables";
import { libsqlDatabases } from "@foundry/lib/testing";
import { Tasks } from "@foundry/tasks";
import { MemoryTaskStore, scopedTaskStore } from "@foundry/tasks/store/memory";
import { SqliteTaskStore } from "@foundry/tasks/store/sqlite";
import { taskTables } from "@foundry/tasks/store/tables";
import { describe, expect, it, vi } from "vitest";

const scope = "default";
const files = libsqlDatabases("file", {
  name: "task-events",
  tables: [...eventTables, ...taskTables],
});
describe.each(["memory", "sqlite"] as const)("%s task events", (backend) => {
  it("delivers a compact task batch only after its outer transaction commits", async () => {
    const store =
      backend === "memory"
        ? new MemoryTaskStore()
        : await (async () => {
            const database = await files.open();
            const events = new Events({
              store: new SqliteEventStore({ database, scope }),
            });
            return new SqliteTaskStore({ database, events, scope });
          })();
    const tasks = new Tasks({ store });
    const calls: unknown[] = [];
    const off = subscribe(
      tasks,
      (event) => {
        calls.push(event.data.tasks);
      },
      { tags: ["review"] }
    );
    const work = await observe(
      tasks,
      (event) => {
        calls.push(event.data.tasks);
      },
      { name: "review", tags: ["review"] }
    );
    try {
      await expect(
        store.transaction(async (view) => {
          await new Tasks({ store: view }).create({
            tags: ["review"],
            title: "rollback",
          });
          expect(calls).toEqual([]);
          throw new Error("rollback");
        })
      ).rejects.toThrow("rollback");
      expect((await tasks.list()).items).toEqual([]);
      const [task] = await tasks.create([
        { id: "a", metadata: { secret: "omit" }, tags: ["review"], title: "A" },
        { id: "b", title: "B" },
      ]);
      await tasks.update("a", { title: "still tagged" });
      const expected = [
        {
          id: task?.id,
          kind: "created",
          revision: 1,
          status: "open",
          tagsAdded: ["review"],
        },
      ];
      await vi.waitFor(() => expect(calls).toEqual([expected, expected]));
    } finally {
      off();
      await work.remove();
    }
  });
  it("rolls back a transaction with a duplicate event identity across writes", async () => {
    const database = backend === "sqlite" ? await files.open() : undefined;
    const store = database
      ? new SqliteTaskStore({
          database,
          events: new Events({
            store: new SqliteEventStore({ database, scope }),
          }),
          scope,
        })
      : new MemoryTaskStore();
    const tasks = new Tasks({ store });
    const listener = vi.fn();
    const off = subscribe(tasks, listener);
    const handle = await observe(tasks, listener, { name: "collisions" });
    const fact = {
      at: new Date().toISOString(),
      dependencies: { added: [], removed: [] },
      id: "duplicate",
      tasks: [],
      type: "tasks.changed",
    } as const;
    try {
      await expect(
        store.transaction(async (view) => {
          await new Tasks({ store: view }).create({ title: "rollback" });
          await view.commit({ events: [fact] });
          await view.commit({ events: [fact] });
        })
      ).rejects.toThrow();
      expect((await tasks.list()).items).toEqual([]);
      expect(listener).not.toHaveBeenCalled();
      if (database) {
        expect(await database.select().from(marblesEvents)).toEqual([]);
      }
    } finally {
      off();
      await handle.remove();
    }
  });
});
it("rejects mismatched stores and implicit SQLite durability", async () => {
  const database = await files.open();
  const events = new Events({
    maxBytes: 256,
    store: new SqliteEventStore({ database, scope }),
  });
  const other = await files.open();
  expect(() => new SqliteTaskStore({ database: other, events, scope })).toThrow(
    "same database"
  );
  const tasks = new Tasks({ store: new SqliteTaskStore({ database, scope }) });
  await expect(
    observe(tasks, () => undefined, { name: "unbound" })
  ).rejects.toThrow("binding");
  const live: string[] = [];
  const off = subscribe(tasks, (event) => {
    live.push(event.type);
  });
  await tasks.create({ title: "live only" });
  await vi.waitFor(() => expect(live).toEqual(["tasks.changed"]));
  off();
  expect(await database.select().from(marblesEvents)).toEqual([]);
});

it("keeps a second writer atomic and rejects a competing consumer", async () => {
  const database = await files.open();
  const other = files.connect(database);
  const events = new Events({
    store: new SqliteEventStore({ database, scope }),
  });
  const writer = new Events({
    store: new SqliteEventStore({ database: other, scope }),
  });
  const first = new Tasks({
    store: new SqliteTaskStore({ database, events, scope }),
  });
  const second = new Tasks({
    store: new SqliteTaskStore({ database: other, events: writer, scope }),
  });
  const seen: string[] = [];
  const off = subscribe(first, (event) => {
    seen.push(`live:${event.id}`);
  });
  const handle = await observe(
    first,
    (event) => {
      seen.push(event.type);
    },
    { name: "sync" }
  );
  try {
    await expect(
      observe(second, () => undefined, { name: "competitor" })
    ).rejects.toThrow("owns");
    await second.create({ title: "cross-process" });
    await vi.waitFor(() => expect(seen).toEqual(["tasks.changed"]), {
      timeout: 4000,
    });
  } finally {
    off();
    await handle.remove();
  }
});

it("routes scoped task edits to their owner across views of the same store", async () => {
  const backing = new MemoryTaskStore();
  const a = new Tasks({ store: scopedTaskStore(backing, "a") });
  const b = new Tasks({ store: scopedTaskStore(backing, "b") });
  const writer = new Tasks({ store: scopedTaskStore(backing, "a") });
  const scopes: string[] = [];
  const off = subscribe(b, () => {
    scopes.push("wrong scope");
  });
  const handle = await observe(a, (event) => {
    scopes.push(event.scope);
  });
  try {
    await writer.create({ id: "shared", title: "A" });
    await b.update("shared", { title: "B" });
    await vi.waitFor(() => expect(scopes).toEqual(["a", "a"]));
  } finally {
    off();
    await handle.remove();
  }
});

it("rejects an oversized domain fact before the state or a local listener can change", async () => {
  const database = await files.open();
  const store = new SqliteEventStore({ database, scope });
  const events = new Events({ maxBytes: 64, store });
  const tasks = new Tasks({
    store: new SqliteTaskStore({ database, events, scope }),
  });
  const listener = vi.fn();
  const off = subscribe(tasks, listener);
  const handle = await observe(tasks, listener, { name: "review" });
  try {
    await expect(tasks.create({ title: "Oversized" })).rejects.toThrow(
      "maxBytes"
    );
    expect((await tasks.list()).items).toEqual([]);
    expect(await database.select().from(marblesEvents)).toEqual([]);
    expect(listener).not.toHaveBeenCalled();
  } finally {
    off();
    await handle.remove();
  }
});
