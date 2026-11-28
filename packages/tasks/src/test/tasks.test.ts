import { describe, expect, test } from "vitest";
import { TaskError } from "../errors";
import type { TaskToken } from "../operations";
import type { TaskStore } from "../store/index";
import { MemoryTaskStore } from "../store/memory";
import { SqliteTaskStore } from "../store/sqlite";
import { Tasks } from "../tasks";
import { libsqlDatabases } from "./helpers/sqlite";

const clock = () => new Date("2026-10-29T00:00:00.000Z");

async function failure(work: Promise<unknown>): Promise<TaskError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof TaskError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a TaskError");
}

const sqlite = libsqlDatabases("memory");

const stores: readonly (readonly [string, () => Promise<TaskStore>])[] = [
  ["memory", () => Promise.resolve(new MemoryTaskStore())],
  [
    "SQLite",
    async () =>
      new SqliteTaskStore({ database: await sqlite.open(), scope: "tasks" }),
  ],
];

describe.each(stores)("Tasks over the %s store", (storeName, open) => {
  test("batch create builds a tree with local keys, paths, depths, and dependency edges", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const [epic, design, build] = await tasks.create([
      { key: "epic", title: "Ship tasks" },
      { key: "design", parentId: "epic", title: " Design " },
      {
        dependsOn: ["design"],
        key: "build",
        metadata: { size: "m" },
        parentId: "epic",
        title: "Build",
      },
    ]);

    expect(epic?.path).toBe("000001");
    expect(epic?.depth).toBe(0);
    expect(design?.title).toBe("Design");
    expect(design?.parentId).toBe(epic?.id);
    expect(design?.path).toBe("000001000001");
    expect(design?.depth).toBe(1);
    expect(build?.parentId).toBe(epic?.id);
    expect(build?.path).toBe("000001000002");
    expect(build?.depth).toBe(1);
    expect(build?.metadata).toEqual({ size: "m" });
    expect(build?.status).toBe("open");
    expect(build?.settledAt).toBeNull();
    expect(JSON.parse(JSON.stringify(build))).toEqual(build);
    expect((await tasks.children(epic?.id ?? "")).map((t) => t.id)).toEqual([
      design?.id,
      build?.id,
    ]);
    expect(
      (await tasks.dependencies(build?.id ?? "")).dependsOn.map((t) => t.id)
    ).toEqual([design?.id]);
    expect(
      (await tasks.dependencies(design?.id ?? "")).dependents.map((t) => t.id)
    ).toEqual([build?.id]);
  });

  test("reads a task tree and both dependency directions together", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const prerequisite = await tasks.create({ title: "Prerequisite" });
    const root = await tasks.create({
      dependsOn: [prerequisite.id],
      title: "Root",
    });
    const child = await tasks.create({
      parentId: root.id,
      title: "Child",
    });
    const dependent = await tasks.create({
      dependsOn: [root.id],
      title: "Dependent",
    });
    expect(await tasks.getWithRelations(root.id)).toMatchObject({
      dependents: [{ id: dependent.id }],
      dependsOn: [{ id: prerequisite.id }],
      id: root.id,
    });
    expect(await tasks.getWithRelations(root.id)).not.toHaveProperty(
      "subtasks"
    );
    expect(await tasks.getWithRelations(root.id, { depth: 1 })).toMatchObject({
      dependents: [{ id: dependent.id }],
      dependsOn: [{ id: prerequisite.id }],
      subtasks: [{ id: child.id }],
    });
    expect(await tasks.getWithRelations("missing")).toBeNull();
  });

  test("ready offers open unblocked work oldest first and tracks settlement", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const first = await tasks.create({ title: "first" });
    const second = await tasks.create({
      dependsOn: [first.id],
      title: "second",
    });
    const third = await tasks.create({ title: "third" });

    expect((await tasks.ready()).items.map((t) => t.id)).toEqual([
      first.id,
      third.id,
    ]);
    expect(await tasks.availability(second.id)).toEqual({
      blockedBy: [first.id],
      kind: "blocked",
      waitingOn: [],
    });

    await tasks.start(first.id);
    expect(await tasks.availability(first.id)).toEqual({ kind: "active" });
    expect((await tasks.ready()).items.map((t) => t.id)).toEqual([third.id]);

    const done = await tasks.complete(first.id);
    expect(done.status).toBe("completed");
    expect(done.settledAt).toBe(done.updatedAt);
    expect((await tasks.ready()).items.map((t) => t.id)).toEqual([
      second.id,
      third.id,
    ]);

    await tasks.cancel(third.id);
    expect(await tasks.availability(third.id)).toEqual({
      kind: "settled",
      status: "cancelled",
    });
    expect((await tasks.list({ status: "cancelled" })).items).toHaveLength(1);
  });

  test("status moves are explicit: reopen is allowed, settled to settled is not", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const task = await tasks.create({ title: "flip" });
    await tasks.complete(task.id);

    const refused = await failure(tasks.cancel(task.id));
    expect(refused.code).toBe("invalid_status");

    const reopened = await tasks.reopen(task.id);
    expect(reopened.status).toBe("open");
    expect(reopened.settledAt).toBeNull();
    expect((await tasks.complete(task.id)).status).toBe("completed");
  });

  test("update combines fields, parentId, dependsOn, status, and checks expectedUpdatedAt once", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const parent = await tasks.create({ title: "Parent" });
    const oldDep = await tasks.create({ status: "completed", title: "Old" });
    const newDep = await tasks.create({ status: "completed", title: "New" });
    const work = await tasks.create({
      dependsOn: [oldDep.id],
      metadata: { keep: 1, remove: "x" },
      title: "Work",
    });

    const updated = await tasks.update(work.id, {
      dependsOn: { add: [newDep.id], remove: [oldDep.id] },
      description: "Combined",
      expectedUpdatedAt: work.updatedAt,
      metadata: { added: true, remove: null },
      parentId: parent.id,
      requireReady: true,
      status: "active",
      tags: ["core", "core"],
      title: "Work v2",
    });

    expect(updated).toMatchObject({
      depth: 1,
      description: "Combined",
      id: work.id,
      metadata: { added: true, keep: 1 },
      parentId: parent.id,
      path: `${parent.path}000001`,
      status: "active",
      tags: ["core"],
      title: "Work v2",
    });
    expect(
      (await tasks.dependencies(work.id)).dependsOn.map((t) => t.id)
    ).toEqual([newDep.id]);
  });

  test("batch update is atomic, sequential entries see prior writes, and results match caller order", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const blocker = await tasks.create({ title: "Blocker" });
    const dependent = await tasks.create({
      dependsOn: [blocker.id],
      title: "Dependent",
    });

    const [doneBlocker, activeDependent] = await tasks.update([
      {
        expectedUpdatedAt: blocker.updatedAt,
        id: blocker.id,
        status: "completed",
      },
      {
        expectedUpdatedAt: dependent.updatedAt,
        id: dependent.id,
        requireReady: true,
        status: "active",
      },
    ]);

    expect(doneBlocker?.id).toBe(blocker.id);
    expect(doneBlocker?.status).toBe("completed");
    expect(activeDependent?.id).toBe(dependent.id);
    expect(activeDependent?.status).toBe("active");
    expect(
      (activeDependent?.updatedAt ?? "") > (doneBlocker?.updatedAt ?? "")
    ).toBe(true);
  });

  test("update merges metadata keys and treats true no-ops consistently without bumping updatedAt", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const task = await tasks.create({
      metadata: { kept: 1, nested: { a: 1, b: 2 }, removed: "x", stored: null },
      tags: ["a", "b"],
      title: "metadata",
    });

    const updated = await tasks.update(task.id, {
      metadata: { added: true, missing: null, nested: { c: 3 }, removed: null },
    });
    expect(updated.metadata).toEqual({
      added: true,
      kept: 1,
      nested: { c: 3 },
      stored: null,
    });

    const noOpMetadata = await tasks.update(task.id, { metadata: {} });
    expect(noOpMetadata).toEqual(updated);

    const noOpAll = await tasks.update(task.id, {
      description: null,
      expectedUpdatedAt: updated.updatedAt,
      metadata: { kept: 1 },
      parentId: null,
      status: "open",
      tags: ["a", "b", "a"],
      title: "  metadata  ",
    });
    expect(noOpAll).toEqual(updated);

    const staleNoOp = await failure(
      tasks.update(task.id, {
        expectedUpdatedAt: task.updatedAt,
        status: "open",
      })
    );
    expect(staleNoOp.code).toBe("conflict");
  });

  test("create and update refuse a __proto__ metadata key and store a copy", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const proto = JSON.parse('{"nested":{"__proto__":{"ok":1}}}');
    await expect(
      tasks.create({ metadata: proto, title: "proto" })
    ).rejects.toThrow('"__proto__" is not allowed as a metadata key');
    const metadata = { keep: { n: 1 } };
    const task = await tasks.create({ metadata, title: "kept" });
    await expect(
      tasks.update(task.id, { metadata: proto })
    ).rejects.toMatchObject({ code: "invalid_operation" });
    await expect(
      tasks.update(task.id, { metadata: { n: Number.NaN } })
    ).rejects.toThrow("metadata:");

    metadata.keep.n = 2;
    expect((await tasks.get(task.id))?.metadata).toEqual({ keep: { n: 1 } });
  });

  test("a stale token refuses the write", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const task = await tasks.create({ title: "token" });
    const fresh = await tasks.update(task.id, { title: "renamed" });

    const stale = await failure(
      tasks.start(task.id, { expectedUpdatedAt: task.updatedAt })
    );
    expect(stale.code).toBe("conflict");
    expect(
      (await tasks.start(task.id, { expectedUpdatedAt: fresh.updatedAt }))
        .status
    ).toBe("active");
  });

  test("a shorthand acts on its own arguments, whatever else the token carries", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const task = await tasks.create({ title: "named" });
    const other = await tasks.create({ title: "other" });
    const token = {
      expectedUpdatedAt: task.updatedAt,
      id: other.id,
      status: "cancelled",
    } as TaskToken;

    const started = await tasks.start(task.id, token);
    expect(started.id).toBe(task.id);
    expect(started.status).toBe("active");
    expect((await tasks.get(other.id))?.status).toBe("open");

    const renamed = await tasks.update(task.id, {
      expectedUpdatedAt: started.updatedAt,
      title: "renamed",
    });
    expect(renamed.title).toBe("renamed");
    expect(renamed.status).toBe("active");
  });

  test("a refused batch leaves the store untouched", async () => {
    const store = await open();
    const tasks = new Tasks({ clock, store });
    const a = await tasks.create({ title: "a" });
    const b = await tasks.create({ dependsOn: [a.id], title: "b" });

    const cycle = await failure(
      tasks.update([
        { id: b.id, title: "b renamed" },
        { dependsOn: { add: [b.id] }, id: a.id },
      ])
    );
    expect(cycle.code).toBe("cycle");

    const snapshot = await store.snapshot();
    expect(snapshot.tasks.map((t) => t.title)).toEqual(["a", "b"]);
    expect(snapshot.dependencies).toEqual([
      { dependsOnId: a.id, taskId: b.id },
    ]);
  });

  test("subtree move rewrites path and depth on all descendants atomically", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const [rootA, childA, grandA, rootB, childB] = await tasks.create([
      { key: "rootA", title: "Root A" },
      { key: "childA", parentId: "rootA", title: "Child A" },
      { key: "grandA", parentId: "childA", title: "Grand A" },
      { key: "rootB", title: "Root B" },
      { key: "childB", parentId: "rootB", title: "Child B" },
    ]);

    expect([
      rootA?.path,
      childA?.path,
      grandA?.path,
      rootB?.path,
      childB?.path,
    ]).toEqual([
      "000001",
      "000001000001",
      "000001000001000001",
      "000002",
      "000002000001",
    ]);
    expect([
      rootA?.depth,
      childA?.depth,
      grandA?.depth,
      rootB?.depth,
      childB?.depth,
    ]).toEqual([0, 1, 2, 0, 1]);

    const movedRootA = await tasks.move(rootA?.id ?? "", rootB?.id ?? null);
    expect(movedRootA.parentId).toBe(rootB?.id);
    expect(movedRootA.path).toBe("000002000002");
    expect(movedRootA.depth).toBe(1);

    const afterChildA = await tasks.get(childA?.id ?? "");
    const afterGrandA = await tasks.get(grandA?.id ?? "");
    expect(afterChildA?.path).toBe("000002000002000001");
    expect(afterChildA?.depth).toBe(2);
    expect(afterChildA?.updatedAt).toBe(movedRootA.updatedAt);
    expect(afterGrandA?.path).toBe("000002000002000001000001");
    expect(afterGrandA?.depth).toBe(3);
    expect(afterGrandA?.updatedAt).toBe(movedRootA.updatedAt);

    const detached = await tasks.move(childA?.id ?? "", null);
    expect(detached.parentId).toBeNull();
    expect(detached.path).toBe("000003");
    expect(detached.depth).toBe(0);
    const grandAfterDetach = await tasks.get(grandA?.id ?? "");
    expect(grandAfterDetach?.path).toBe("000003000001");
    expect(grandAfterDetach?.depth).toBe(1);

    const all = (await tasks.list()).items;
    const preOrder = [...all]
      .sort((x, y) => x.path.localeCompare(y.path))
      .map((t) => `${t.path}:${t.title}`);
    expect(preOrder).toEqual([
      "000002:Root B",
      "000002000001:Child B",
      "000002000002:Root A",
      "000003:Child A",
      "000003000001:Grand A",
    ]);
  });

  test("path allocation increments max existing base-36 sibling segment and rejects overflow past zzzzzz", async () => {
    const store = await open();
    const tasks = new Tasks({ clock, store });
    const first = await tasks.create({ title: "first" });
    const second = await tasks.create({ title: "second" });
    expect(first.path).toBe("000001");
    expect(second.path).toBe("000002");

    await tasks.remove(first.id);
    const third = await tasks.create({ title: "third" });
    expect(third.path).toBe("000003");

    await store.commit({
      putTasks: [{ ...third, path: "000009" }],
    });
    const tenth = await tasks.create({ title: "tenth" });
    expect(tenth.path).toBe("00000a");

    await store.commit({
      putTasks: [{ ...tenth, path: "00000z" }],
    });
    const thirtySixth = await tasks.create({ title: "thirty-sixth" });
    expect(thirtySixth.path).toBe("000010");

    await store.commit({
      putTasks: [{ ...thirtySixth, path: "zzzzzz" }],
    });
    const overflow = await failure(tasks.create({ title: "overflow" }));
    expect(overflow.code).toBe("invalid_operation");
  });

  test("granular addDependency and removeDependency manage edges cleanly", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const a = await tasks.create({ title: "a" });
    const b = await tasks.create({ title: "b" });

    await tasks.addDependency(b.id, a.id);
    expect((await tasks.dependencies(b.id)).dependsOn.map((t) => t.id)).toEqual(
      [a.id]
    );

    await tasks.removeDependency(b.id, a.id);
    expect((await tasks.dependencies(b.id)).dependsOn).toEqual([]);
  });

  test("refusals carry stable codes", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const parent = await tasks.create({ title: "parent" });
    const child = await tasks.create({ parentId: parent.id, title: "child" });

    const cases: readonly [string, Promise<unknown>][] = [
      ["not_found", tasks.start("tk-missing")],
      [
        "invalid_operation",
        tasks.create([
          { key: "dup", title: "one" },
          { key: "dup", title: "two" },
        ]),
      ],
      [
        "invalid_operation",
        tasks.create([
          { parentId: "later", title: "child" },
          { key: "later", title: "parent" },
        ]),
      ],
      ["invalid_operation", tasks.update(child.id, { title: "  " })],
      ["invalid_placement", tasks.move(parent.id, child.id)],
      ["invalid_placement", tasks.move(parent.id, parent.id)],
      ["cycle", tasks.addDependency(child.id, child.id)],
      ["conflict", tasks.create({ id: child.id, title: "dup" })],
      ["not_found", tasks.removeDependency(child.id, parent.id)],
    ];
    for (const [code, work] of cases) {
      expect((await failure(work)).code).toBe(code);
    }
  });

  test("remove is guarded by children and host references, then drops edges", async () => {
    let held = true;
    const store = await open();
    const tasks = new Tasks({
      clock,
      inUse: () => Promise.resolve(held),
      store,
    });
    const parent = await tasks.create({ title: "parent" });
    const child = await tasks.create({ parentId: parent.id, title: "child" });
    const other = await tasks.create({ dependsOn: [child.id], title: "other" });

    expect((await failure(tasks.remove(parent.id))).code).toBe(
      "invalid_operation"
    );
    expect((await failure(tasks.remove(child.id))).code).toBe("task_in_use");

    held = false;
    await tasks.remove(child.id);
    expect(await tasks.get(child.id)).toBeNull();
    expect((await store.snapshot()).dependencies).toEqual([]);
    expect(await tasks.availability(other.id)).toEqual({ kind: "ready" });
    await tasks.remove(parent.id);
    expect((await tasks.list()).total).toBe(1);
  });

  test("list filters by parent and pages by offset", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const root = await tasks.create({ title: "root" });
    for (const title of ["a", "b", "c"]) {
      await tasks.create({ parentId: root.id, title });
    }

    expect(
      (await tasks.list({ parentId: null })).items.map((t) => t.title)
    ).toEqual(["root"]);
    const page = await tasks.list({ limit: 2, parentId: root.id });
    expect(page.items.map((t) => t.title)).toEqual(["a", "b"]);
    expect(page.total).toBe(3);
    const rest = await tasks.list({
      cursor: page.nextCursor,
      limit: 2,
      parentId: root.id,
    });
    expect(rest.items.map((t) => t.title)).toEqual(["c"]);
    expect(rest.nextCursor).toBeUndefined();
  });

  test("the parent gate holds children until the parent is started", async () => {
    const tasks = new Tasks({ clock, parentGate: true, store: await open() });
    const parent = await tasks.create({ title: "parent" });
    const child = await tasks.create({ parentId: parent.id, title: "child" });

    expect(await tasks.availability(child.id)).toEqual({
      blockedBy: [],
      kind: "blocked",
      waitingOn: [parent.id],
    });
    await tasks.start(parent.id);
    expect(await tasks.availability(child.id)).toEqual({ kind: "ready" });
  });

  test("requireReady starts a task only if it is ready when the write commits", async () => {
    const tasks = new Tasks({ clock, parentGate: true, store: await open() });
    const blocker = await tasks.create({ title: "blocker" });
    const work = await tasks.create({ title: "work" });

    await tasks.addDependency(work.id, blocker.id);
    const refused = await failure(tasks.start(work.id, { requireReady: true }));
    expect(refused.code).toBe("not_ready");
    expect(refused.message).toContain(`depends on open ${blocker.id}`);
    expect((await tasks.get(work.id))?.status).toBe("open");

    const fresh = await tasks.create({ title: "fresh" });
    expect(
      (
        await failure(
          tasks.update(fresh.id, {
            dependsOn: { add: [blocker.id] },
            requireReady: true,
            status: "active",
          })
        )
      ).code
    ).toBe("not_ready");
    expect(await tasks.dependencies(fresh.id)).toEqual({
      dependents: [],
      dependsOn: [],
    });

    const child = await tasks.create({ parentId: fresh.id, title: "child" });
    expect(
      (await failure(tasks.start(child.id, { requireReady: true }))).message
    ).toContain(`waits on open parent ${fresh.id}`);

    const detachedAndStarted = await tasks.update(child.id, {
      parentId: null,
      requireReady: true,
      status: "active",
    });
    expect(detachedAndStarted.parentId).toBeNull();
    expect(detachedAndStarted.status).toBe("active");

    await tasks.complete(blocker.id);
    const started = await tasks.start(work.id, { requireReady: true });
    expect(started.status).toBe("active");
    expect(
      (await failure(tasks.start(work.id, { requireReady: true }))).code
    ).toBe("not_ready");
  });

  test("concurrent mutations serialize and keep ids and instants unique", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const count = 20;
    const created = await Promise.all(
      Array.from({ length: count }, (_, index) =>
        tasks.create({ title: `t${index}` })
      )
    );
    expect(new Set(created.map((t) => t.id)).size).toBe(count);
    expect(new Set(created.map((t) => t.updatedAt)).size).toBe(count);
    expect(new Set(created.map((t) => t.path)).size).toBe(count);
    expect((await tasks.list()).items.map((t) => t.title)).toEqual(
      created.map((t) => t.title)
    );
  });

  test("the store hands out detached records", async () => {
    const store = await open();
    const tasks = new Tasks({ clock, store });
    const task = await tasks.create({ metadata: { tags: ["a"] }, title: "x" });
    const read = await store.get(task.id);
    const tags = read?.metadata.tags;
    if (Array.isArray(tags)) {
      (tags as string[]).push("b");
    }
    expect((await tasks.get(task.id))?.metadata).toEqual({ tags: ["a"] });
  });

  test("tokens stay unique across instances over one store with a fixed clock", async () => {
    const store = await open();
    const task = await new Tasks({ clock, store }).create({ title: "shared" });

    const later = new Tasks({ clock, store });
    const renamed = await later.update(task.id, { title: "renamed" });
    expect(renamed.updatedAt).not.toBe(task.updatedAt);

    const stale = await failure(
      later.start(task.id, { expectedUpdatedAt: task.updatedAt })
    );
    expect(stale.code).toBe("conflict");
  });

  const separators = ["\u0001", "\u001f", '"', ",", "\u{1F600}"];
  test.each(storeName === "SQLite" ? separators : ["\u0000", ...separators])(
    "ids may contain any character without edges colliding (%j)",
    async (separator) => {
      const tasks = new Tasks({ clock, store: await open() });
      const joined = (a: string, b: string) => `${a}${separator}${b}`;
      for (const id of ["x", joined("y", "z"), joined("x", "y"), "z"]) {
        await tasks.create({ id, title: id });
      }
      await tasks.update([
        { dependsOn: { add: [joined("y", "z")] }, id: "x" },
        { dependsOn: { add: ["z"] }, id: joined("x", "y") },
      ]);
      expect(
        (await tasks.dependencies("x")).dependsOn.map((t) => t.id)
      ).toEqual([joined("y", "z")]);
      expect(
        (await tasks.dependencies(joined("x", "y"))).dependsOn.map((t) => t.id)
      ).toEqual(["z"]);
    }
  );

  test("depth expands subtasks on get, list, and children", async () => {
    const tasks = new Tasks({ clock, store: await open() });
    const root = await tasks.create({ title: "root" });
    const mid = await tasks.create({ parentId: root.id, title: "mid" });
    const leaf = await tasks.create({ parentId: mid.id, title: "leaf" });
    await tasks.create({ title: "solo" });

    expect(await tasks.get(root.id)).toEqual(root);
    expect(await tasks.get(root.id, { depth: 1 })).toEqual({
      ...root,
      subtasks: [mid],
    });
    expect(await tasks.get(root.id, { depth: 2 })).toEqual({
      ...root,
      subtasks: [{ ...mid, subtasks: [leaf] }],
    });
    expect(await tasks.get(leaf.id, { depth: 3 })).toEqual({
      ...leaf,
      subtasks: [],
    });

    const roots = await tasks.list({ depth: 2, parentId: null });
    expect(roots.items.map((t) => t.subtasks?.length)).toEqual([1, 0]);
    expect(roots.items[0]?.subtasks?.[0]?.subtasks).toEqual([leaf]);
    expect((await tasks.list()).items[0]).not.toHaveProperty("subtasks");

    expect(await tasks.children(root.id, { depth: 1 })).toEqual([
      { ...mid, subtasks: [leaf] },
    ]);
    await expect(tasks.get(root.id, { depth: -1 })).rejects.toThrow(RangeError);
  });
});
