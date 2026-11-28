import { describe, expect, it } from "vitest";
import { applyCreateBatch, applyUpdateBatch } from "../change";
import { TaskError } from "../errors";
import { MAX_BATCH_SIZE } from "../operations";
import { taskPageSchema } from "../queries";
import type { TaskId } from "../schema";
import type { TaskStore, TaskStoreListQuery } from "../store/index";
import { MemoryTaskStore } from "../store/memory";
import { SqliteTaskStore } from "../store/sqlite";
import { Tasks } from "../tasks";
import { libsqlDatabases } from "./helpers/sqlite";

describe("Tasks cloud-readiness fixes", () => {
  const databases = libsqlDatabases("memory");

  it("avoids snapshot() on hot paths including create, move, subtree reads, and batches #relationsFor", async () => {
    const inner = new MemoryTaskStore();
    let snapshotCalls = 0;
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
      snapshot: () => {
        snapshotCalls += 1;
        return inner.snapshot();
      },
    };

    const setup = new Tasks({ store: inner });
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

    const tasks = new Tasks({ store: spyingStore });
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

    // Subtree reads and subtree moves use pathPrefix instead of snapshot()
    const tree = await tasks.get(center.id, { depth: 2 });
    expect(tree?.subtasks?.map((t) => t.id)).toEqual([child.id]);
    const moved = await tasks.move(center.id, solo.id);
    expect(moved.path).toBe(`${solo.path}0001`);
    expect((await tasks.get(child.id))?.path).toBe(`${moved.path}0001`);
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
    await tasks.remove(solo.id);
    expect(snapshotCalls).toBe(0);
  });

  it.each(["memory", "sqlite"] as const)(
    "enforces store.list({ ids, pathPrefix }) and expectedUpdatedAt CAS (incl. null create-if-absent) in %s store",
    async (kind) => {
      const db = kind === "sqlite" ? await databases.open() : undefined;
      const store =
        db === undefined
          ? new MemoryTaskStore()
          : new SqliteTaskStore({ database: db, scope: `tasks-cas-${kind}` });
      const tasks = new Tasks({ id: () => "dup", store });
      const root = await tasks.create({ title: "Root" });
      expect(root.id).toBe("tk-dup");

      await expect(tasks.create({ title: "Dup" })).rejects.toMatchObject({
        code: "conflict",
      });
      await expect(
        store.commit({
          expectedUpdatedAt: { [root.id]: "2020-01-01T00:00:00.000Z" },
          putTasks: [{ ...root, title: "Stale" }],
        })
      ).rejects.toMatchObject({ code: "conflict" });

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

    // Moving child under an active grandparent-less root or starting grandparent in same batch works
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

    // Moving a root task under parent whose grandparent is open fails requireReady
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
    expect(() =>
      applyCreateBatch({ dependencies: [], tasks: [] }, tooManyCreates, {
        now: () => "2026-01-01T00:00:00.000Z",
      })
    ).toThrow(TaskError);

    const tooManyUpdates = Array.from(
      { length: MAX_BATCH_SIZE + 1 },
      (_, i) => ({ id: `t${i}`, title: `T${i}` })
    );
    expect(() =>
      applyUpdateBatch({ dependencies: [], tasks: [] }, tooManyUpdates, {
        now: () => "2026-01-01T00:00:00.000Z",
      })
    ).toThrow(TaskError);

    expect(taskPageSchema.parse({ items: [] })).toEqual({ items: [] });
  });
});
