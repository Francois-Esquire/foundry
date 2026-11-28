import { toIsoString } from "@foundry/lib/time";
import { describe, expect, test } from "vitest";
import { TaskError } from "../errors";
import { loadSnapshot } from "../load";
import type { TaskStore, TaskStoreWrite } from "../store/index";
import { MemoryTaskStore } from "../store/memory";
import { Tasks } from "../tasks";
import { RecordingStore } from "./helpers/recording-store";

const BASE_TIME = Date.parse("2026-10-29T00:00:00.000Z");

function makeClock(start = BASE_TIME): () => number {
  let now = start;
  return () => {
    now += 1;
    return now;
  };
}

function recorded(): { store: RecordingStore; tasks: Tasks } {
  const store = new RecordingStore();
  return { store, tasks: new Tasks({ clock: makeClock(), store }) };
}

describe("task change events", () => {
  test("each fact has an id of its own and the time the change was made", async () => {
    const { store, tasks } = recorded();
    const a = await tasks.create({ title: "A" });
    const updated = await tasks.update(a.id, { title: "B" });
    await tasks.delete(a.id);

    const events = store.events();
    expect(events.map((event) => event.type)).toEqual([
      "tasks.changed",
      "tasks.changed",
      "tasks.changed",
    ]);
    expect(new Set(events.map((event) => event.id)).size).toBe(3);
    expect(events[0]?.at).toBe(toIsoString(a.createdAt));
    expect(events[1]?.at).toBe(toIsoString(updated.updatedAt));
    expect(
      store.writes.every((write) => (write.events?.length ?? 0) <= 1)
    ).toBe(true);
  });

  test("a create carries the new record and its edges, not the tasks it named", async () => {
    const { store, tasks } = recorded();
    const parent = await tasks.create({ title: "Parent" });
    const target = await tasks.create({ title: "Target" });
    const child = await tasks.create({
      dependsOn: [target.id],
      parentId: parent.id,
      tags: ["review"],
      title: "Child",
    });

    const event = store.events().at(-1);
    expect(event).toEqual({
      at: expect.any(String),
      dependencies: {
        added: [{ dependsOnId: target.id, taskId: child.id }],
        removed: [],
      },
      id: expect.any(String),
      tasks: [{ after: child, before: null, id: child.id }],
      type: "tasks.changed",
    });
  });

  test("before and after span the whole batch, once per task", async () => {
    const { store, tasks } = recorded();
    const task = await tasks.create({ tags: ["review"], title: "T" });
    await tasks.update([
      { id: task.id, tags: [] },
      { id: task.id, status: "active" },
      { id: task.id, title: "U" },
    ]);

    const event = store.events().at(-1);
    expect(event?.tasks).toHaveLength(1);
    expect(event?.tasks[0]?.before).toEqual(task);
    expect(event?.tasks[0]?.after).toMatchObject({
      status: "active",
      tags: [],
      title: "U",
    });
    await tasks.update(task.id, { tags: ["other"] });
    expect(event?.tasks[0]?.before?.tags).toEqual(["review"]);
  });

  test("subtree moves include re-pathed descendants in putTasks, expectedRevisions, and TaskEvent.tasks", async () => {
    const { store, tasks } = recorded();
    const [rootA, childA, grandA, rootB] = await tasks.create([
      { key: "rootA", title: "Root A" },
      { key: "childA", parentId: "rootA", title: "Child A" },
      { key: "grandA", parentId: "childA", title: "Grand A" },
      { key: "rootB", title: "Root B" },
    ]);

    const moved = await tasks.move(rootA?.id ?? "", rootB?.id ?? null);
    const write = store.writes.at(-1);
    const event = store.events().at(-1);

    expect(write?.putTasks?.map((t) => t.id)).toEqual([
      rootA?.id,
      childA?.id,
      grandA?.id,
    ]);
    expect(write?.expectedRevisions).toEqual({
      [rootA?.id ?? ""]: rootA?.revision,
      [childA?.id ?? ""]: childA?.revision,
      [grandA?.id ?? ""]: grandA?.revision,
      [rootB?.id ?? ""]: rootB?.revision,
    });
    expect(event?.tasks).toEqual([
      {
        after: moved,
        before: rootA,
        id: rootA?.id,
      },
      {
        after: {
          ...childA,
          depth: 2,
          path: "000002000001000001",
          revision: 2,
          updatedAt: moved.updatedAt,
        },
        before: childA,
        id: childA?.id,
      },
      {
        after: {
          ...grandA,
          depth: 3,
          path: "000002000001000001000001",
          revision: 2,
          updatedAt: moved.updatedAt,
        },
        before: grandA,
        id: grandA?.id,
      },
    ]);
  });

  test("edge-only batches carry edges and no tasks; a round trip nets to nothing", async () => {
    const { store, tasks } = recorded();
    const a = await tasks.create({ title: "A" });
    const b = await tasks.create({ title: "B" });
    const c = await tasks.create({ title: "C" });
    await tasks.addDependency(a.id, b.id);
    expect(store.events().at(-1)).toEqual({
      at: expect.any(String),
      dependencies: {
        added: [{ dependsOnId: b.id, taskId: a.id }],
        removed: [],
      },
      id: expect.any(String),
      tasks: [],
      type: "tasks.changed",
    });

    const before = store.events().length;
    await tasks.update([
      { dependsOn: { remove: [b.id] }, id: a.id },
      { dependsOn: { add: [b.id, c.id] }, id: a.id },
      { dependsOn: { remove: [c.id] }, id: a.id },
    ]);
    expect(store.events()).toHaveLength(before);
  });

  test("a no-op update commits no event and leaves updatedAt and revision unchanged", async () => {
    const { store, tasks } = recorded();
    const parent = await tasks.create({ title: "Parent" });
    const task = await tasks.create({
      metadata: { k: 1 },
      parentId: parent.id,
      tags: ["x"],
      title: "T",
    });
    const before = store.events().length;
    const result = await tasks.update(task.id, {
      metadata: { k: 1 },
      parentId: parent.id,
      status: "open",
      tags: ["x"],
      title: "T",
    });
    expect(result).toEqual(task);
    expect(store.events()).toHaveLength(before);
  });

  test("a batch field round trip nets to nothing and preserves updatedAt and revision", async () => {
    const { store, tasks } = recorded();
    const task = await tasks.create({ title: "A" });
    const beforeEvents = store.events().length;

    const [first, second] = await tasks.update([
      { id: task.id, title: "B" },
      { id: task.id, title: "A" },
    ]);

    expect(first).toEqual(task);
    expect(second).toEqual(task);
    expect(store.writes.at(-1)?.putTasks).toBeUndefined();
    expect(store.events()).toHaveLength(beforeEvents);
    expect(await tasks.get(task.id)).toEqual(task);
  });

  test("a refused batch commits nothing", async () => {
    const { store, tasks } = recorded();
    const task = await tasks.create({ title: "T" });
    const before = store.writes.length;
    await expect(
      tasks.update([
        { id: task.id, title: "U" },
        { id: "tk-missing", title: "X" },
      ])
    ).rejects.toThrow();
    expect(store.writes).toHaveLength(before);
  });

  test("delete carries the removed record and every edge it dropped", async () => {
    const { store, tasks } = recorded();
    const a = await tasks.create({ title: "A" });
    const b = await tasks.create({ dependsOn: [a.id], title: "B" });
    const c = await tasks.create({ dependsOn: [b.id], title: "C" });
    await tasks.delete(b.id);

    expect(store.events().at(-1)).toEqual({
      at: expect.any(String),
      dependencies: {
        added: [],
        removed: [
          { dependsOnId: a.id, taskId: b.id },
          { dependsOnId: b.id, taskId: c.id },
        ],
      },
      id: expect.any(String),
      tasks: [{ after: null, before: b, id: b.id }],
      type: "tasks.changed",
    });
  });
});

class TransactionalStore implements TaskStore {
  readonly #inner = new MemoryTaskStore();
  #turn: Promise<unknown> = Promise.resolve();

  children(parentId: Parameters<TaskStore["children"]>[0]) {
    return this.#inner.children(parentId);
  }

  commit(write: TaskStoreWrite): Promise<void> {
    return this.#inner.commit(write);
  }

  dependenciesOf(ids: Parameters<TaskStore["dependenciesOf"]>[0]) {
    return this.#inner.dependenciesOf(ids);
  }

  get(id: Parameters<TaskStore["get"]>[0]) {
    return this.#inner.get(id);
  }

  list(query?: Parameters<TaskStore["list"]>[0]) {
    return this.#inner.list(query);
  }

  async listDependencies() {
    const dependencies = await this.#inner.listDependencies();
    await new Promise((resolve) => setTimeout(resolve, 5));
    return dependencies;
  }

  transaction<T>(work: (view: TaskStore) => Promise<T>): Promise<T> {
    const run = this.#turn.then(() => work(this));
    this.#turn = run.catch(() => undefined);
    return run;
  }
}

describe("store transactions", () => {
  test("two instances over a transactional store cannot close a cycle", async () => {
    const store = new TransactionalStore();
    const clock = makeClock();
    const first = new Tasks({ clock, store });
    const second = new Tasks({ clock, store });
    const a = await first.create({ title: "A" });
    const b = await first.create({ title: "B" });

    const results = await Promise.allSettled([
      first.addDependency(a.id, b.id),
      second.addDependency(b.id, a.id),
    ]);

    expect(results.map((result) => result.status).sort()).toEqual([
      "fulfilled",
      "rejected",
    ]);
    expect(await store.listDependencies()).toHaveLength(1);
  });

  test("inUse may write through another instance over the store while delete waits on it", async () => {
    const store = new TransactionalStore();
    const clock = makeClock();
    const writer = new Tasks({ clock, store });
    const other = await writer.create({ title: "Other" });
    const guarded = new Tasks({
      clock,
      inUse: async () => {
        await writer.update(other.id, { title: "Checked" });
        return false;
      },
      store,
    });
    const target = await guarded.create({ title: "Target" });

    await expect(guarded.delete(target.id)).resolves.toBeUndefined();
    await writer.update(other.id, { title: "After" });
    const titles = (await store.list()).map((task) => task.title);
    expect(titles).toEqual(["After"]);
  });

  test("delete checks the task again after inUse, against the store as it is then", async () => {
    const store = new TransactionalStore();
    const clock = makeClock();
    const writer = new Tasks({ clock, store });
    let during: (id: string) => Promise<unknown> = () => Promise.resolve();
    const guarded = new Tasks({
      clock,
      inUse: async (id) => {
        await during(id);
        return false;
      },
      store,
    });
    const code = async (work: Promise<unknown>) => {
      try {
        await work;
      } catch (error) {
        return error instanceof TaskError ? error.code : String(error);
      }
      return "deleted";
    };

    const parent = await guarded.create({ title: "Parent" });
    during = (id) => writer.create({ parentId: id, title: "Child" });
    expect(await code(guarded.delete(parent.id))).toBe("invalid_operation");

    const tokened = await guarded.create({ title: "Tokened" });
    during = (id) => writer.update(id, { title: "Moved on" });
    expect(
      await code(
        guarded.delete(tokened.id, { expectedRevision: tokened.revision })
      )
    ).toBe("revision_conflict");

    const gone = await guarded.create({ title: "Gone" });
    during = (id) => writer.delete(id);
    expect(await code(guarded.delete(gone.id))).toBe("not_found");

    const target = await guarded.create({ title: "Target" });
    const anchor = await guarded.create({ title: "Anchor" });
    during = async (id) => {
      await writer.update(id, { tags: ["late"] });
      await writer.addDependency(id, anchor.id);
    };
    await expect(guarded.delete(target.id)).resolves.toBeUndefined();
    const { dependencies, tasks } = await loadSnapshot(store);
    expect(tasks.map((task) => task.id)).not.toContain(target.id);
    expect(dependencies).toEqual([]);
  });
});
