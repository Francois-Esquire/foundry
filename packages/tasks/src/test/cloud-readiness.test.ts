import { describe, expect, it } from "vitest";
import { applyCreateBatch, applyUpdateBatch } from "../change";
import {
  TaskConflictError,
  TaskError,
  TaskRevisionConflictError,
} from "../errors";
import { MAX_BATCH_SIZE } from "../operations";
import { taskPageSchema } from "../queries";
import type { TaskId } from "../schema";
import type { TaskStore, TaskStoreListQuery } from "../store/index";
import { MemoryTaskStore } from "../store/memory";
import { SqliteTaskStore } from "../store/sqlite";
import { Tasks } from "../tasks";
import { libsqlDatabases } from "./helpers/sqlite";

const BASE_TIME = Date.parse("2026-01-01T00:00:00.000Z");

describe("Tasks cloud-readiness fixes", () => {
  const databases = libsqlDatabases("memory");

  it("avoids listDependencies() full-graph loads on hot paths including create, move, subtree reads, and batches #relationsFor", async () => {
    const inner = new MemoryTaskStore();
    let listDependenciesCalls = 0;
    const getCalls: TaskId[] = [];
    const listQueries: (TaskStoreListQuery | undefined)[] = [];
    const spyingStore: TaskStore = {
      children: inner.children.bind(inner),
      commit: inner.commit.bind(inner),
      dependenciesOf: inner.dependenciesOf.bind(inner),
      get: (id) => {
        getCalls.push(id);
        return inner.get(id);
      },
      list: (query) => {
        listQueries.push(query);
        return inner.list(query);
      },
      listDependencies: () => {
        listDependenciesCalls += 1;
        return inner.listDependencies();
      },
    };

    let tick = BASE_TIME;
    const clock = () => {
      tick += 1;
      return tick;
    };

    const setup = new Tasks({ clock, store: inner });
    const pre = await setup.create({ title: "Pre" });
    const center = await setup.create({
      dependsOn: [pre.id],
      title: "Center",
    });
    const child = await setup.create({
      parentId: center.id,
      title: "Child",
    });
    const dep = await setup.create({
      dependsOn: [center.id],
      title: "Dep",
    });

    const tasks = new Tasks({ clock, store: spyingStore });
    const solo = await tasks.create({ title: "Solo" });
    await tasks.update(center.id, { title: "Center updated" });
    expect(await tasks.availability(pre.id)).toEqual({ kind: "ready" });
    expect((await tasks.ready()).items.map((t) => t.id)).toEqual([
      pre.id,
      child.id,
      solo.id,
    ]);
    await tasks.start(pre.id, { requireReady: true });
    expect(await tasks.availability(pre.id)).toEqual({ kind: "active" });

    const tree = await tasks.get(center.id, { depth: 2 });
    expect(tree?.subtasks?.map((t) => t.id)).toEqual([child.id]);
    const moved = await tasks.move(center.id, solo.id);
    expect(moved.path).toBe(`${solo.path}000001`);
    expect((await tasks.get(child.id))?.path).toBe(`${moved.path}000001`);
    await tasks.move(center.id, null);

    getCalls.length = 0;
    listQueries.length = 0;
    const relations = await tasks.dependencies(center.id);
    expect(relations.dependsOn.map((t) => t.id)).toEqual([pre.id]);
    expect(relations.dependents.map((t) => t.id)).toEqual([dep.id]);
    expect(getCalls).toEqual([center.id]);
    expect(listQueries).toHaveLength(1);
    expect(new Set(listQueries[0]?.ids)).toEqual(new Set([pre.id, dep.id]));

    await tasks.removeDependency(center.id, pre.id);
    await tasks.delete(solo.id);
    expect(listDependenciesCalls).toBe(0);
  });

  it.each(["memory", "sqlite"] as const)(
    "enforces store.list({ ids, pathPrefix }) and expectedRevisions CAS (incl. null create-if-absent) in %s store",
    async (kind) => {
      const db = kind === "sqlite" ? await databases.open() : undefined;
      const store =
        db === undefined
          ? new MemoryTaskStore()
          : new SqliteTaskStore({ database: db, scope: `tasks-cas-${kind}` });
      const tasks = new Tasks({ id: () => "dup", store });
      const root = await tasks.create({ title: "Root" });
      expect(root.id).toBe("tk-dup");

      await expect(tasks.create({ title: "Dup" })).rejects.toBeInstanceOf(
        TaskConflictError
      );
      await expect(
        store.commit({
          expectedRevisions: { [root.id]: null },
          putTasks: [{ ...root, title: "Dup via store" }],
        })
      ).rejects.toBeInstanceOf(TaskConflictError);
      await expect(
        store.commit({
          expectedRevisions: { [root.id]: 99 },
          putTasks: [{ ...root, title: "Stale" }],
        })
      ).rejects.toBeInstanceOf(TaskRevisionConflictError);
      await expect(
        store.commit({
          expectedRevisions: { [root.id]: 99 },
          putTasks: [{ ...root, title: "Stale" }],
        })
      ).rejects.toMatchObject({
        actualRevision: 1,
        code: "revision_conflict",
        details: {
          actualRevision: 1,
          expectedRevision: 99,
          taskId: root.id,
        },
        expectedRevision: 99,
        taskId: root.id,
      });

      const other = new Tasks({ store });
      const child = await other.create({
        parentId: root.id,
        status: "active",
        title: "Child",
      });
      const reader =
        db === undefined
          ? store
          : new SqliteTaskStore({
              database: db,
              maxParameters: 5,
              scope: `tasks-cas-${kind}`,
            });
      expect(await reader.list({ ids: [] })).toEqual([]);
      expect(
        (
          await reader.list({
            ids: [child.id, root.id, "tk-missing" as TaskId],
            parentId: root.id,
            status: "active",
          })
        ).map((t) => t.id)
      ).toEqual([child.id]);
      expect(
        (await reader.list({ pathPrefix: root.path })).map((t) => t.id)
      ).toEqual([root.id, child.id]);
    }
  );

  it("chunks SQLite store.list({ ids }) across maxParameters while preserving position order and filters", async () => {
    const database = await databases.open();
    const writer = new SqliteTaskStore({ database, scope: "tasks-chunked" });
    const tasks = new Tasks({ store: writer });
    const root = await tasks.create({ title: "Root" });
    const created: TaskId[] = [];
    const expectedOpenChildren: TaskId[] = [];
    for (let index = 0; index < 20; index += 1) {
      const status = index % 2 === 0 ? "open" : "active";
      const parentId = index % 3 === 0 ? undefined : root.id;
      const task = await tasks.create({
        ...(parentId === undefined ? {} : { parentId }),
        status,
        title: `Task ${index}`,
      });
      created.push(task.id);
      if (status === "open" && parentId !== undefined) {
        expectedOpenChildren.push(task.id);
      }
    }

    const narrow = new SqliteTaskStore({
      database,
      maxParameters: 5,
      scope: "tasks-chunked",
    });
    const reversed = [...created].reverse();
    const all = await narrow.list({ ids: reversed });
    expect(all.map((task) => task.id)).toEqual(created);

    const filtered = await narrow.list({
      ids: [...reversed, root.id, "bad\u0000id" as TaskId],
      parentId: root.id,
      status: "open",
    });
    expect(filtered.map((task) => task.id)).toEqual(expectedOpenChildren);
  });

  it("enforces parentGate on grandparents for batch update requireReady", async () => {
    const store = new MemoryTaskStore();
    const tasks = new Tasks({ parentGate: true, store });
    const grandparent = await tasks.create({ title: "Grandparent" });
    const parent = await tasks.create({
      parentId: grandparent.id,
      status: "active",
      title: "Parent",
    });
    const child = await tasks.create({
      parentId: parent.id,
      title: "Child",
    });

    await expect(
      tasks.start(child.id, { requireReady: true })
    ).rejects.toMatchObject({
      code: "not_ready",
      message: expect.stringContaining(grandparent.id),
    });

    const [, startedChild] = await tasks.update([
      { id: grandparent.id, status: "active" },
      { id: child.id, requireReady: true, status: "active" },
    ]);
    expect(startedChild?.status).toBe("active");
  });

  it("walks ancestor chains past pre-loaded dependency parents for parentGate checks", async () => {
    const store = new MemoryTaskStore();
    const tasks = new Tasks({ parentGate: true, store });
    const grandparent = await tasks.create({ title: "Grandparent" });
    const parent = await tasks.create({
      parentId: grandparent.id,
      status: "completed",
      title: "Parent",
    });
    const child = await tasks.create({
      dependsOn: [parent.id],
      parentId: parent.id,
      title: "Child",
    });

    expect(await tasks.availability(child.id)).toEqual({
      blockedBy: [],
      kind: "blocked",
      waitingOn: [grandparent.id],
    });
    await expect(
      tasks.start(child.id, { requireReady: true })
    ).rejects.toMatchObject({
      code: "not_ready",
      message: expect.stringContaining(grandparent.id),
    });

    const solo = await tasks.create({ title: "Solo" });
    await expect(
      tasks.update(solo.id, {
        parentId: parent.id,
        requireReady: true,
        status: "active",
      })
    ).rejects.toMatchObject({
      code: "not_ready",
      message: expect.stringContaining(grandparent.id),
    });
  });

  it("guards expand() cycles/depth, caps batch sizes, and makes taskPageSchema.total optional", async () => {
    const store = new MemoryTaskStore();
    const tasks = new Tasks({ store });
    const a = await tasks.create({ title: "A" });
    const b = await tasks.create({ parentId: a.id, title: "B" });
    await store.commit({ putTasks: [{ ...a, parentId: b.id }] });

    const node = await tasks.get(a.id, { depth: 5 });
    expect(node?.subtasks?.map((t) => t.id)).toEqual([b.id]);
    expect(node?.subtasks?.[0]?.subtasks).toEqual([]);
    await expect(tasks.get(a.id, { depth: 100 })).rejects.toThrow(RangeError);

    const tooManyCreates = Array.from(
      { length: MAX_BATCH_SIZE + 1 },
      (_, i) => ({ title: `T${i}` })
    );
    const tooManyUpdates = Array.from(
      { length: MAX_BATCH_SIZE + 1 },
      (_, i) => ({ id: `t${i}`, title: `T${i}` })
    );
    for (const run of [
      () =>
        applyCreateBatch({ dependencies: [], tasks: [] }, tooManyCreates, {
          now: () => BASE_TIME,
        }),
      () =>
        applyUpdateBatch({ dependencies: [], tasks: [] }, tooManyUpdates, {
          now: () => BASE_TIME,
        }),
    ]) {
      expect(run).toThrow(TaskError);
      expect(run).toThrow(
        expect.objectContaining({
          code: "invalid_operation",
          message: expect.stringContaining(`maximum of ${MAX_BATCH_SIZE}`),
        })
      );
    }

    expect(taskPageSchema.parse({ items: [] })).toEqual({ items: [] });
  });

  it.each(["memory", "sqlite"] as const)(
    "rejects colliding generated and explicit IDs with conflict via expectedRevisions: null on %s store",
    async (kind) => {
      const store =
        kind === "sqlite"
          ? new SqliteTaskStore({
              database: await databases.open(),
              scope: `tasks-id-collision-${kind}`,
            })
          : new MemoryTaskStore();

      const stuck = new Tasks({ id: () => "dup", store });
      const first = await stuck.create({ title: "Original" });
      expect(first.id).toBe("tk-dup");

      await expect(
        stuck.create({ title: "Generated collision" })
      ).rejects.toMatchObject({ code: "conflict" });
      expect((await stuck.get(first.id))?.title).toBe("Original");

      await expect(
        stuck.create({ id: first.id, title: "Explicit overwrite" })
      ).rejects.toMatchObject({ code: "conflict" });
      expect((await stuck.get(first.id))?.title).toBe("Original");

      const sequence = ["intra", "intra", "intra-2", "ev-batch"];
      let index = 0;
      const batched = new Tasks({
        id: () => {
          const next = sequence[index] ?? `fallback-${index}`;
          index += 1;
          return next;
        },
        store,
      });
      const created = await batched.create([
        { title: "First in batch" },
        { title: "Second in batch" },
      ]);
      expect(created.map((task) => task.id)).toEqual([
        "tk-intra",
        "tk-intra-2",
      ]);
    }
  );

  it.each(["memory", "sqlite"] as const)(
    "concurrent non-transactional task.create with same explicit ID conflicts on the second write in %s store",
    async (kind) => {
      const backing =
        kind === "sqlite"
          ? new SqliteTaskStore({
              database: await databases.open(),
              scope: `tasks-concurrent-create-${kind}`,
            })
          : new MemoryTaskStore();

      let readsAtBarrier = 0;
      const bothRead = Promise.withResolvers<void>();
      const nonTransactionalStore: TaskStore = {
        children: backing.children.bind(backing),
        commit: backing.commit.bind(backing),
        dependenciesOf: backing.dependenciesOf.bind(backing),
        get: backing.get.bind(backing),
        list: async (query?: TaskStoreListQuery) => {
          const rows = await backing.list(query);
          readsAtBarrier += 1;
          if (readsAtBarrier === 2) {
            bothRead.resolve();
          }
          await bothRead.promise;
          return rows;
        },
        listDependencies: backing.listDependencies.bind(backing),
      };

      const writerA = new Tasks({ store: nonTransactionalStore });
      const writerB = new Tasks({ store: nonTransactionalStore });

      const results = await Promise.allSettled([
        writerA.create({ id: "tk-race", title: "From A" }),
        writerB.create({ id: "tk-race", title: "From B" }),
      ]);

      const fulfilled = results.filter((item) => item.status === "fulfilled");
      const rejected = results.filter((item) => item.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toMatchObject({ code: "conflict" });
      const stored = await backing.get("tk-race" as TaskId);
      expect(stored?.title).toBe(fulfilled[0]?.value.title);
    }
  );
});
