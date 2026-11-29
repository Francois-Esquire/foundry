import { INITIAL_REVISION } from "@foundry/lib/revision";
import {
  createTaskInputSchema,
  createTasksInputSchema,
  deriveAvailability,
  MAX_BATCH_SIZE,
  readyQuerySchema,
  TASK_STATUSES,
  type Task,
  type TaskDependency,
  TaskError,
  TaskRevisionConflictError,
  type TaskSnapshot,
  type TaskStatus,
  Tasks,
  taskId,
  taskPageSchema,
  taskQuerySchema,
  taskRelationsSchema,
  taskSchema,
  taskUpdateBatchSchema,
  taskUpdateEntrySchema,
  taskUpdatePatchSchema,
} from "@foundry/tasks";
import type { TaskStore } from "@foundry/tasks/store";
import { MemoryTaskStore } from "@foundry/tasks/store/memory";
import { SqliteTaskStore } from "@foundry/tasks/store/sqlite";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { RecordingStore } from "./helpers/recording-store";
import { libsqlDatabases } from "./helpers/sqlite";

const sqlite = libsqlDatabases("memory");

const stores: readonly (readonly [string, () => Promise<TaskStore>])[] = [
  ["memory", () => Promise.resolve(new MemoryTaskStore())],
  [
    "sqlite",
    async () =>
      new SqliteTaskStore({ database: await sqlite.open(), scope: "tasks" }),
  ],
];

const AT = Date.parse("2026-10-29T00:00:00.000Z");

function steppingClock(): () => number {
  let now = AT;
  return () => {
    now += 1;
    return now;
  };
}

function row(
  id: string,
  status: TaskStatus = "open",
  parentId: string | null = null
): Task {
  return {
    createdAt: AT,
    depth: 0,
    description: null,
    id: taskId(id),
    metadata: {},
    parentId: parentId === null ? null : taskId(parentId),
    path: "000001",
    revision: INITIAL_REVISION,
    settledAt: null,
    status,
    tags: [],
    title: id,
    updatedAt: AT,
  };
}

function edge(from: string, to: string): TaskDependency {
  return { dependsOnId: taskId(to), taskId: taskId(from) };
}

async function engineOver(snapshot: TaskSnapshot, parentGate: boolean) {
  const store = new MemoryTaskStore();
  await store.commit({
    putDependencies: snapshot.dependencies,
    putTasks: snapshot.tasks,
  });
  return new Tasks({ parentGate, store });
}

function sequence(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

function shuffledSnapshot(seed: number, size: number): TaskSnapshot {
  const next = sequence(seed);
  const pick = (count: number) => Math.floor(next() * count);
  const tasks = Array.from({ length: size }, (_, index) => {
    const roll = next();
    let parent: string | null = null;
    if (roll < 0.7) {
      parent = `t${pick(size)}`;
    } else if (roll < 0.75) {
      parent = "missing";
    }
    return row(`t${index}`, TASK_STATUSES[pick(TASK_STATUSES.length)], parent);
  });
  const edges = new Map<string, TaskDependency>();
  for (let index = 0; index < size; index += 1) {
    const from = `t${pick(size)}`;
    const to = `t${pick(size)}`;
    edges.set(`${from}>${to}`, edge(from, to));
  }
  return { dependencies: [...edges.values()], tasks };
}

describe("availability of data written outside the engine", () => {
  it.each([false, true])(
    "the engine's reads agree with the full derivation over 200 shuffled plans (parent gate %s)",
    async (parentGate) => {
      for (let seed = 1; seed <= 200; seed += 1) {
        const snapshot = shuffledSnapshot(seed, 1 + (seed % 12));
        const full = deriveAvailability(snapshot, { parentGate });
        const tasks = await engineOver(snapshot, parentGate);
        const ready = [...full]
          .filter(([, availability]) => availability.kind === "ready")
          .map(([id]) => id)
          .sort();

        expect(
          (await tasks.ready({ limit: 100 })).items.map((t) => t.id).sort(),
          `ready, seed ${seed}`
        ).toEqual(ready);
        for (const { id } of snapshot.tasks) {
          expect(
            await tasks.availability(id),
            `availability of ${id}, seed ${seed}`
          ).toEqual(full.get(id));
        }
      }
    }
  );

  it("a parent cycle holds back a member only for another open member", async () => {
    const tasks = await engineOver(
      {
        dependencies: [],
        tasks: [
          row("a", "open", "c"),
          row("b", "active", "a"),
          row("c", "active", "b"),
          row("below", "open", "c"),
        ],
      },
      true
    );
    expect((await tasks.ready()).items.map((t) => t.id)).toEqual(["a"]);
    expect(await tasks.availability("below")).toEqual({
      blockedBy: [],
      kind: "blocked",
      waitingOn: ["a"],
    });
  });

  it("a deep chain of open tasks is walked once, not once per task", async () => {
    const chain = (depth: number) =>
      engineOver(
        {
          dependencies: [],
          tasks: Array.from({ length: depth }, (_, index) =>
            row(`t${index}`, "open", index === 0 ? null : `t${index - 1}`)
          ),
        },
        true
      );
    const deep = await chain(20_000);
    expect(
      (await deep.ready()).items.map((t) => t.id),
      "ready"
    ).toEqual(["t0"]);
    const shallow = await chain(2000);
    const leaf = await shallow.availability("t1999");
    expect(leaf?.kind === "blocked" && leaf.waitingOn.length, "leaf").toBe(
      1999
    );
  });

  it("subtask expansion stops at a parent cycle and refuses depths past the limit", async () => {
    const store = new MemoryTaskStore();
    const tasks = new Tasks({ store });
    const a = await tasks.create({ title: "A" });
    const b = await tasks.create({ parentId: a.id, title: "B" });
    await store.commit({ putTasks: [{ ...a, parentId: b.id }] });

    const node = await tasks.get(a.id, { depth: 5 });
    expect(node?.subtasks?.map((t) => t.id)).toEqual([b.id]);
    expect(node?.subtasks?.[0]?.subtasks).toEqual([]);
    await expect(tasks.get(a.id, { depth: 100 })).rejects.toThrow(RangeError);
  });

  it("rows stored before tags existed read, filter, and change as untagged", async () => {
    const store = new MemoryTaskStore();
    const { tags: _tags, ...legacy } = row("tk-legacy");
    await store.commit({ putTasks: [legacy as Task] });
    const tasks = new Tasks({ clock: steppingClock(), store });

    expect((await tasks.get("tk-legacy"))?.tags).toEqual([]);
    expect((await tasks.list()).items[0]?.tags).toEqual([]);
    expect((await tasks.ready({ tags: { any: ["x"] } })).items).toEqual([]);
    const updated = await tasks.update("tk-legacy", { title: "Kept" });
    expect(updated).toMatchObject({
      revision: INITIAL_REVISION + 1,
      tags: [],
    });
  });
});

describe("the parent gate", () => {
  it("holds a child back for an open grandparent, even within a batch", async () => {
    const tasks = new Tasks({ parentGate: true });
    const grandparent = await tasks.create({ title: "Grandparent" });
    const parent = await tasks.create({
      parentId: grandparent.id,
      status: "active",
      title: "Parent",
    });
    const child = await tasks.create({ parentId: parent.id, title: "Child" });

    await expect(
      tasks.start(child.id, { requireReady: true })
    ).rejects.toMatchObject({
      code: "not_ready",
      message: expect.stringContaining(grandparent.id),
    });
    const [, started] = await tasks.update([
      { id: grandparent.id, status: "active" },
      { id: child.id, requireReady: true, status: "active" },
    ]);
    expect(started?.status).toBe("active");
  });

  it("walks the ancestor chain past a parent already loaded as a dependency", async () => {
    const tasks = new Tasks({ parentGate: true });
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
});

describe.each(stores)("tasks on the %s store", (storeName, open) => {
  it("a shorthand acts on its own arguments, whatever else the token carries", async () => {
    const tasks = new Tasks({ clock: steppingClock(), store: await open() });
    const task = await tasks.create({ title: "named" });
    const other = await tasks.create({ title: "other" });
    const token = {
      expectedRevision: task.revision,
      id: other.id,
      status: "cancelled",
    } as never;

    expect(await tasks.start(task.id, token)).toMatchObject({
      id: task.id,
      revision: 2,
      status: "active",
    });
    expect((await tasks.get(other.id))?.status).toBe("open");
  });

  it("metadata that would not survive as plain JSON is refused, and what is stored is a copy", async () => {
    const tasks = new Tasks({ clock: steppingClock(), store: await open() });
    const proto = JSON.parse('{"nested":{"__proto__":{"ok":1}}}');
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    await expect(
      tasks.create({ metadata: proto, title: "proto" })
    ).rejects.toThrow('must not define own "__proto__" property');
    await expect(
      tasks.create({ metadata: cyclic as never, title: "cyclic" })
    ).rejects.toMatchObject({
      code: "invalid_operation",
      message: expect.stringContaining("contains itself"),
    });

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

  it("the store hands out detached records", async () => {
    const store = await open();
    const tasks = new Tasks({ clock: steppingClock(), store });
    const task = await tasks.create({ metadata: { tags: ["a"] }, title: "x" });
    const read = await store.get(task.id);
    const tags = read?.metadata.tags;
    if (Array.isArray(tags)) {
      tags.push("b");
    }
    expect((await tasks.get(task.id))?.metadata).toEqual({ tags: ["a"] });
  });

  it("revisions advance across instances over one store even with a fixed clock", async () => {
    const fixedClock = () => AT;
    const store = await open();
    const task = await new Tasks({ clock: fixedClock, store }).create({
      title: "shared",
    });
    const later = new Tasks({ clock: fixedClock, store });

    const renamed = await later.update(task.id, { title: "renamed" });
    expect(renamed).toMatchObject({
      revision: task.revision + 1,
      updatedAt: task.updatedAt,
    });
    await expect(
      later.start(task.id, { expectedRevision: task.revision })
    ).rejects.toBeInstanceOf(TaskRevisionConflictError);
  });

  it("several updates to one task in a batch bump its revision once", async () => {
    const tasks = new Tasks({ clock: steppingClock(), store: await open() });
    const task = await tasks.create({ title: "Initial" });
    const [first, second] = await tasks.update([
      { expectedRevision: task.revision, id: task.id, title: "Renamed" },
      { id: task.id, status: "active" },
    ]);
    expect([first?.revision, second?.revision]).toEqual([
      task.revision + 1,
      task.revision + 1,
    ]);
    expect((await tasks.get(task.id))?.revision).toBe(task.revision + 1);
  });

  it("tasks created in the same millisecond keep their creation order", async () => {
    const tasks = new Tasks({ clock: () => AT, store: await open() });
    await tasks.create([
      { id: "tk-parent", title: "Parent" },
      { id: "tk-z", parentId: "tk-parent", title: "First" },
      { id: "tk-m", parentId: "tk-parent", title: "Second" },
      { id: "tk-a", parentId: "tk-parent", title: "Third" },
    ]);
    await tasks.addDependency("tk-parent", "tk-a");
    await tasks.addDependency("tk-parent", "tk-z");
    await tasks.addDependency("tk-parent", "tk-m");
    const order = ["tk-z", "tk-m", "tk-a"];

    expect(
      (await tasks.list()).items.map((t) => t.id),
      "list"
    ).toEqual(["tk-parent", ...order]);
    expect(
      (await tasks.ready()).items.map((t) => t.id),
      "ready"
    ).toEqual(order);
    expect(
      (await tasks.children("tk-parent")).map((t) => t.id),
      "children"
    ).toEqual(order);
    expect(
      (await tasks.dependencies("tk-parent")).dependsOn.map((t) => t.id),
      "dependencies"
    ).toEqual(order);
  });

  it("twenty concurrent creates get unique ids and paths, in call order", async () => {
    const tasks = new Tasks({ clock: steppingClock(), store: await open() });
    const created = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        tasks.create({ title: `t${index}` })
      )
    );
    expect(new Set(created.map((t) => t.id)).size).toBe(20);
    expect(new Set(created.map((t) => t.path)).size).toBe(20);
    expect((await tasks.list()).items.map((t) => t.title)).toEqual(
      created.map((t) => t.title)
    );
  });

  it("allocates paths after the largest sibling and refuses past zzzzzz", async () => {
    const store = await open();
    const tasks = new Tasks({ clock: steppingClock(), store });
    const first = await tasks.create({ title: "first" });
    expect((await tasks.create({ title: "second" })).path).toBe("000002");
    await tasks.delete(first.id);
    const third = await tasks.create({ title: "third" });
    expect(third.path, "a deleted path is not reused").toBe("000003");

    await store.commit({ putTasks: [{ ...third, path: "00000z" }] });
    const next = await tasks.create({ title: "next" });
    expect(next.path, "base 36 carry").toBe("000010");

    await store.commit({ putTasks: [{ ...next, path: "zzzzzz" }] });
    await expect(tasks.create({ title: "overflow" })).rejects.toMatchObject({
      code: "invalid_operation",
    });
  });

  const separators = ["\u0001", "\u001f", '"', ",", "\u{1F600}"];
  it.each(storeName === "sqlite" ? separators : ["\u0000", ...separators])(
    "ids may contain %j without their dependencies colliding",
    async (separator) => {
      const tasks = new Tasks({ clock: steppingClock(), store: await open() });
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

  it("two instances over one store cannot close a dependency cycle", async () => {
    const store = await open();
    const first = new Tasks({ clock: steppingClock(), store });
    const second = new Tasks({ clock: steppingClock(), store });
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

  it("inUse may write through another instance while a delete waits on it", async () => {
    const store = await open();
    const writer = new Tasks({ clock: steppingClock(), store });
    const other = await writer.create({ title: "Other" });
    const guarded = new Tasks({
      clock: steppingClock(),
      inUse: async () => {
        await writer.update(other.id, { title: "Checked" });
        return false;
      },
      store,
    });
    const target = await guarded.create({ title: "Target" });

    await expect(guarded.delete(target.id)).resolves.toBeUndefined();
    await writer.update(other.id, { title: "After" });
    expect((await store.list()).map((task) => task.title)).toEqual(["After"]);
  });

  it("delete checks the task again after inUse, against the store as it is then", async () => {
    const store = await open();
    const writer = new Tasks({ clock: steppingClock(), store });
    let during: (id: string) => Promise<unknown> = () => Promise.resolve();
    const guarded = new Tasks({
      clock: steppingClock(),
      inUse: async (id) => {
        await during(id);
        return false;
      },
      store,
    });
    const outcome = (work: Promise<unknown>) =>
      work.then(
        () => "deleted",
        (error: unknown) =>
          error instanceof TaskError ? error.code : String(error)
      );

    const parent = await guarded.create({ title: "Parent" });
    during = (id) => writer.create({ parentId: id, title: "Child" });
    expect(
      await outcome(guarded.delete(parent.id)),
      "child added meanwhile"
    ).toBe("invalid_operation");

    const tokened = await guarded.create({ title: "Tokened" });
    during = (id) => writer.update(id, { title: "Moved on" });
    expect(
      await outcome(
        guarded.delete(tokened.id, { expectedRevision: tokened.revision })
      ),
      "changed meanwhile"
    ).toBe("revision_conflict");

    const gone = await guarded.create({ title: "Gone" });
    during = (id) => writer.delete(id);
    expect(await outcome(guarded.delete(gone.id)), "deleted meanwhile").toBe(
      "not_found"
    );

    const target = await guarded.create({ title: "Target" });
    const anchor = await guarded.create({ title: "Anchor" });
    during = async (id) => {
      await writer.update(id, { tags: ["late"] });
      await writer.addDependency(id, anchor.id);
    };
    await expect(guarded.delete(target.id)).resolves.toBeUndefined();
    expect(
      (await store.list()).map((task) => task.id),
      "edge added meanwhile"
    ).not.toContain(target.id);
    expect(await store.listDependencies()).toEqual([]);
  });
});

describe("the events a store receives", () => {
  function recorded() {
    const store = new RecordingStore();
    return { store, tasks: new Tasks({ clock: steppingClock(), store }) };
  }

  it("a delete carries the removed record and every edge it dropped", async () => {
    const { store, tasks } = recorded();
    const a = await tasks.create({ title: "A" });
    const b = await tasks.create({ dependsOn: [a.id], title: "B" });
    const c = await tasks.create({ dependsOn: [b.id], title: "C" });
    await tasks.delete(b.id);

    expect(store.events().at(-1)).toMatchObject({
      dependencies: {
        added: [],
        removed: [
          { dependsOnId: a.id, taskId: b.id },
          { dependsOnId: b.id, taskId: c.id },
        ],
      },
      tasks: [{ after: null, before: b, id: b.id }],
    });
  });

  it("a subtree move carries every re-pathed descendant", async () => {
    const { store, tasks } = recorded();
    const [rootA, childA, grandA, rootB] = await tasks.create([
      { key: "rootA", title: "Root A" },
      { key: "childA", parentId: "rootA", title: "Child A" },
      { key: "grandA", parentId: "childA", title: "Grand A" },
      { key: "rootB", title: "Root B" },
    ]);
    await tasks.move(rootA?.id ?? "", rootB?.id ?? null);

    expect(
      store
        .events()
        .at(-1)
        ?.tasks.map((d) => [d.id, d.after?.path]),
      "re-pathed"
    ).toEqual([
      [rootA?.id, "000002000001"],
      [childA?.id, "000002000001000001"],
      [grandA?.id, "000002000001000001000001"],
    ]);
    expect(
      Object.keys(store.writes.at(-1)?.expectedRevisions ?? {}).sort(),
      "guarded"
    ).toEqual([rootA?.id, childA?.id, grandA?.id, rootB?.id].sort());
  });

  it("changes that net to nothing commit no event", async () => {
    const { store, tasks } = recorded();
    const parent = await tasks.create({ title: "Parent" });
    const task = await tasks.create({
      metadata: { k: 1 },
      parentId: parent.id,
      tags: ["x"],
      title: "T",
    });
    const b = await tasks.create({ title: "B" });
    const c = await tasks.create({ title: "C" });
    const events = store.events().length;

    expect(
      await tasks.update(task.id, {
        metadata: { k: 1 },
        parentId: parent.id,
        status: "open",
        tags: ["x"],
        title: "T",
      }),
      "same values"
    ).toEqual(task);
    expect(
      await tasks.update([
        { id: task.id, title: "B" },
        { id: task.id, title: "T" },
      ]),
      "field round trip"
    ).toEqual([task, task]);
    await tasks.update([
      { dependsOn: { add: [b.id, c.id] }, id: task.id },
      { dependsOn: { remove: [b.id, c.id] }, id: task.id },
    ]);
    expect(store.events(), "no events").toHaveLength(events);
    expect(await tasks.get(task.id), "unchanged").toEqual(task);
  });

  it("a refused batch commits nothing", async () => {
    const { store, tasks } = recorded();
    const task = await tasks.create({ title: "T" });
    const writes = store.writes.length;
    await expect(
      tasks.update([
        { id: task.id, title: "U" },
        { id: "tk-missing", title: "X" },
      ])
    ).rejects.toThrow();
    expect(store.writes).toHaveLength(writes);
  });
});

describe("input schemas", () => {
  it("keep null metadata deletions, drop undefined keys, and read a copy", () => {
    const parsed = taskUpdatePatchSchema.parse({
      metadata: { kept: 1, removed: null, skipped: undefined },
    });
    expect(parsed.metadata).toEqual({ kept: 1, removed: null });
    expect("skipped" in (parsed.metadata ?? {})).toBe(false);

    const metadata = { nested: { list: [1] } };
    const [entry] = taskUpdateBatchSchema.parse([{ id: "t", metadata }]);
    metadata.nested.list.push(2);
    expect(entry?.metadata).toEqual({ nested: { list: [1] } });
  });

  it("refuse metadata that would not survive as plain JSON", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    let reads = 0;
    const getter = {
      get late() {
        reads += 1;
        return reads === 1 ? 1 : Number.NaN;
      },
    };
    const refusals: [unknown, string][] = [
      [JSON.parse('{"__proto__":{"owner":"alice"}}'), '"__proto__"'],
      [JSON.parse('{"nested":{"list":[{"__proto__":1}]}}'), '"__proto__"'],
      [getter, "must be a plain data property"],
      [cyclic, "contains itself"],
      [{ list: new Array(2) }, "is a hole in an array"],
      [{ n: Number.NaN }, "must be a finite number other than -0"],
    ];
    for (const [metadata, message] of refusals) {
      const parsed = taskUpdateBatchSchema.safeParse([{ id: "t", metadata }]);
      expect(parsed.error?.issues[0]?.message, message).toContain(message);
    }
  });

  it("every schema converts to JSON Schema for tool descriptions", () => {
    for (const schema of [
      taskQuerySchema,
      readyQuerySchema,
      createTaskInputSchema,
      createTasksInputSchema,
      taskUpdatePatchSchema,
      taskUpdateEntrySchema,
      taskUpdateBatchSchema,
    ]) {
      expect(() => z.toJSONSchema(schema, { io: "input" })).not.toThrow();
    }
    for (const schema of [taskSchema, taskPageSchema, taskRelationsSchema]) {
      expect(() => z.toJSONSchema(schema, { io: "output" })).not.toThrow();
    }
    expect(taskPageSchema.parse({ items: [] }), "total is optional").toEqual({
      items: [],
    });
    expect(MAX_BATCH_SIZE).toBe(100);
  });
});
