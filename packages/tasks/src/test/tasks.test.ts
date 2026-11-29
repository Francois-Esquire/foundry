import { INITIAL_REVISION } from "@foundry/lib/revision";
import {
  createTaskInputSchema,
  createTasksInputSchema,
  deriveAvailability,
  isSettled,
  readyQuerySchema,
  TaskConflictError,
  TaskNotFoundError,
  TaskRevisionConflictError,
  Tasks,
  taskId,
  taskNodeSchema,
  taskPageSchema,
  taskQuerySchema,
  taskRelationsSchema,
  taskSchema,
  taskUpdateBatchSchema,
  taskUpdatePatchSchema,
} from "@foundry/tasks";
import type { TaskStore } from "@foundry/tasks/store";
import { MemoryTaskStore } from "@foundry/tasks/store/memory";
import { SqliteTaskStore } from "@foundry/tasks/store/sqlite";
import { describeTaskStore } from "@foundry/tasks/testing/store";
import { describe, expect, it } from "vitest";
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

const GENERATED_ID = /^tk-/;

const ids = (items: readonly { id: string }[]) => items.map((t) => t.id).sort();

function steppingClock(): () => number {
  let now = 0;
  return () => {
    now += 1;
    return now;
  };
}

describe.each(stores)("a project plan on the %s store", (_, open) => {
  it("is planned, worked through, reshaped, and cleaned up", async () => {
    const tasks = new Tasks({ clock: steppingClock(), store: await open() });

    const [release, design] = await tasks.create([
      { id: "release", tags: ["q4"], title: "Release" },
      {
        id: "design",
        metadata: { owner: "ana" },
        parentId: "release",
        tags: ["q4", "ux"],
        title: "Design",
      },
      {
        dependsOn: ["design"],
        id: "build",
        parentId: "release",
        title: "Build",
      },
      {
        description: "user guide",
        id: "docs",
        parentId: "release",
        title: "Docs",
      },
      { dependsOn: ["build", "docs"], id: "ship", tags: ["q4"], title: "Ship" },
    ]);
    expect(release, "release created").toMatchObject({
      depth: 0,
      status: "open",
    });
    expect(design, "design nested").toMatchObject({
      depth: 1,
      parentId: "release",
    });

    const tree = await tasks.get("release", { depth: 1 });
    expect(ids(tree?.subtasks ?? []), "tree").toEqual([
      "build",
      "design",
      "docs",
    ]);
    expect(await tasks.get("nowhere"), "unknown get").toBeNull();
    expect(ids((await tasks.ready()).items), "ready at start").toEqual([
      "design",
      "docs",
      "release",
    ]);
    expect(await tasks.availability("ship"), "ship blocked").toEqual({
      blockedBy: ["build", "docs"],
      kind: "blocked",
      waitingOn: [],
    });
    expect(
      await tasks.availability("nowhere"),
      "unknown availability"
    ).toBeNull();
    expect(
      ids((await tasks.list({ tags: { all: ["q4", "ux"] } })).items),
      "tag query, all"
    ).toEqual(["design"]);
    expect(
      ids((await tasks.list({ tags: { any: ["ux", "launch"] } })).items),
      "tag query, any"
    ).toEqual(["design"]);
    expect(
      ids(
        (await tasks.list({ parentId: taskId("release"), status: "open" }))
          .items
      ),
      "list by parent and status"
    ).toEqual(["build", "design", "docs"]);
    const firstPage = await tasks.list({ limit: 2 });
    const secondPage = await tasks.list({
      cursor: firstPage.nextCursor,
      limit: 2,
    });
    expect([...firstPage.items, ...secondPage.items].length, "paged list").toBe(
      4
    );
    const deep = await tasks.list({ depth: 1, parentId: null, status: "open" });
    expect(
      deep.items.map((t) => [t.id, ids(t.subtasks ?? [])]),
      "deep list"
    ).toEqual([
      ["release", ["build", "design", "docs"]],
      ["ship", []],
    ]);

    await tasks.start("design", { requireReady: true });
    expect(await tasks.availability("design"), "design active").toEqual({
      kind: "active",
    });
    await tasks.complete("design");
    await tasks.complete("docs");
    expect(ids((await tasks.ready()).items), "build unblocked").toContain(
      "build"
    );

    const renamed = await tasks.update("build", {
      metadata: { attempt: 1 },
      title: "Build and test",
    });
    expect(
      await tasks.update("build", { title: "Build and test" }),
      "unchanged update"
    ).toEqual(renamed);
    await expect(
      tasks.update("build", {
        expectedRevision: INITIAL_REVISION,
        title: "stale",
      }),
      "stale revision"
    ).rejects.toBeInstanceOf(TaskRevisionConflictError);
    expect(renamed.revision, "revision bumped").toBeGreaterThan(
      INITIAL_REVISION
    );
    const cleared = await tasks.update("build", {
      description: "ci",
      metadata: { attempt: null },
      tags: ["ci"],
    });
    expect(cleared, "metadata key removed").toMatchObject({
      description: "ci",
      metadata: {},
      tags: ["ci"],
    });

    await tasks.update([
      { id: "build", status: "completed" },
      { id: "ship", tags: ["q4", "launch"] },
    ]);
    expect(await tasks.availability("ship"), "ship ready").toEqual({
      kind: "ready",
    });
    const shipWithRelations = await tasks.getWithRelations("ship");
    expect(ids(shipWithRelations?.dependsOn ?? []), "ship deps").toEqual([
      "build",
      "docs",
    ]);
    expect(
      ids((await tasks.dependencies("design")).dependents),
      "design dependents"
    ).toEqual(["build"]);
    expect(
      ids(
        (await tasks.getWithRelations("release", { depth: 1 }))?.subtasks ?? []
      ),
      "release with relations"
    ).toEqual(["build", "design", "docs"]);
    expect(
      await tasks.getWithRelations("nowhere"),
      "unknown relations"
    ).toBeNull();

    await tasks.cancel("ship");
    expect(await tasks.availability("ship"), "ship cancelled").toEqual({
      kind: "settled",
      status: "cancelled",
    });
    const reopened = await tasks.reopen("ship");
    expect(await tasks.reopen("ship"), "reopen twice").toEqual(reopened);
    await tasks.move("ship", "release");
    await tasks.removeDependency("ship", "docs");
    await tasks.addDependency("ship", "design");
    await tasks.update("ship", {
      dependsOn: { add: ["docs"], remove: ["design"] },
    });
    expect(await tasks.get("ship"), "ship moved").toMatchObject({
      depth: 1,
      parentId: "release",
    });
    expect(
      ids((await tasks.dependencies("ship")).dependsOn),
      "ship deps rewired"
    ).toEqual(["build", "docs"]);

    const [phase] = await tasks.create([
      { key: "phase", title: "Phase two" },
      { key: "step", parentId: "phase", title: "Step" },
      { dependsOn: ["step"], parentId: "step", title: "Substep" },
    ]);
    const phaseId = phase?.id ?? "";
    expect(phaseId, "generated id").toMatch(GENERATED_ID);
    await tasks.move(phaseId, "release");
    const moved = await tasks.children("release", { depth: 2 });
    const phaseNode = moved.find((t) => t.id === phaseId);
    expect(phaseNode?.depth, "subtree moved").toBe(1);
    expect(phaseNode?.subtasks?.[0]?.subtasks?.[0]?.depth, "grandchild").toBe(
      3
    );
    await tasks.move(phaseId, null);
    const unmoved = await tasks.move(phaseId, null);
    expect(unmoved.depth, "move to the same parent").toBe(0);
    const retagged = await tasks.update(phaseId, { tags: ["b", "a", "b"] });
    expect(retagged.tags, "tags deduplicated").toEqual(["b", "a"]);
    expect(
      (await tasks.update(phaseId, { tags: ["a", "b"] })).tags,
      "tags reordered"
    ).toEqual(["a", "b"]);
    expect((await tasks.get(phaseId))?.depth, "back at root").toBe(0);

    await expect(
      tasks.create({ id: "design", title: "again" }),
      "duplicate id"
    ).rejects.toBeInstanceOf(TaskConflictError);
    await expect(tasks.start("missing"), "missing task").rejects.toBeInstanceOf(
      TaskNotFoundError
    );

    await tasks.delete("docs");
    expect(await tasks.get("docs"), "docs deleted").toBeNull();
    expect(
      ids(await tasks.children("release")),
      "children after delete"
    ).toEqual(["build", "design", "ship"]);
  });

  it("refuses every change that would break the plan", async () => {
    const tasks = new Tasks({ clock: steppingClock(), store: await open() });
    await tasks.create([
      { id: "a", title: "A" },
      { dependsOn: ["a"], id: "b", parentId: "a", title: "B" },
      { id: "c", status: "completed", title: "C" },
    ]);
    const refusals: [string, () => Promise<unknown>, string][] = [
      ["self dependency", () => tasks.addDependency("a", "a"), "cycle"],
      ["dependency cycle", () => tasks.addDependency("a", "b"), "cycle"],
      ["duplicate dependency", () => tasks.addDependency("b", "a"), "conflict"],
      [
        "missing dependency",
        () => tasks.removeDependency("a", "b"),
        "not_found",
      ],
      ["delete with children", () => tasks.delete("a"), "invalid_operation"],
      ["move under self", () => tasks.move("a", "a"), "invalid_placement"],
      ["move under child", () => tasks.move("a", "b"), "invalid_placement"],
      ["settled to settled", () => tasks.cancel("c"), "invalid_status"],
      [
        "start while blocked",
        () => tasks.start("b", { requireReady: true }),
        "not_ready",
      ],
      [
        "ready check while settled",
        () => tasks.update("c", { requireReady: true }),
        "not_ready",
      ],
      ["empty create", () => tasks.create([]), "invalid_operation"],
      ["empty update", () => tasks.update([]), "invalid_operation"],
      [
        "oversized create",
        () =>
          tasks.create(
            Array.from({ length: 101 }, (_unused, i) => ({ title: `t${i}` }))
          ),
        "invalid_operation",
      ],
      [
        "oversized update",
        () =>
          tasks.update(
            Array.from({ length: 101 }, () => ({ id: "a", title: "x" }))
          ),
        "invalid_operation",
      ],
      [
        "duplicate key",
        () =>
          tasks.create([
            { key: "k", title: "1" },
            { key: "k", title: "2" },
          ]),
        "invalid_operation",
      ],
      [
        "own parent key",
        () => tasks.create([{ key: "k", parentId: "k", title: "1" }]),
        "invalid_placement",
      ],
      [
        "child before parent key",
        () =>
          tasks.create([
            { parentId: "later", title: "child" },
            { key: "later", title: "parent" },
          ]),
        "invalid_operation",
      ],
      [
        "missing parent",
        () => tasks.create({ parentId: "ghost", title: "orphan" }),
        "not_found",
      ],
      [
        "missing update",
        () => tasks.update("ghost", { title: "x" }),
        "not_found",
      ],
      ["missing relations", () => tasks.dependencies("ghost"), "not_found"],
      ["missing children", () => tasks.children("ghost"), "not_found"],
      ["empty title", () => tasks.create({ title: "" }), "invalid_operation"],
      [
        "metadata patch that is not JSON",
        () => tasks.update("a", { metadata: { when: new Date() } as never }),
        "invalid_operation",
      ],
      [
        "metadata that is not JSON",
        () =>
          tasks.create({
            metadata: { when: new Date() } as never,
            title: "dated",
          }),
        "invalid_operation",
      ],
    ];
    for (const [stage, attempt, code] of refusals) {
      await expect(attempt(), stage).rejects.toMatchObject({ code });
    }
    await expect(
      tasks.get("a", { depth: -1 }),
      "negative depth"
    ).rejects.toThrow(RangeError);
    expect(ids((await tasks.list()).items), "nothing changed").toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("holds children back until their parent starts, and keeps tasks in use", async () => {
    const inUse = new Set(["held"]);
    const tasks = new Tasks({
      clock: steppingClock(),
      id: () => "8f14e45f-ceea-467a-9a3b-6c1d2e3f4a5b",
      inUse: (id) => Promise.resolve(inUse.has(id)),
      parentGate: true,
      store: await open(),
    });
    const epic = await tasks.create({ title: "Epic" });
    expect(epic.id, "uuid id shortened").toBe("tk-8f14e45f");
    await tasks.create([
      { id: "story", parentId: epic.id, title: "Story" },
      { id: "subtask", parentId: "story", title: "Subtask" },
      { id: "held", title: "Held" },
    ]);
    expect(await tasks.availability("subtask"), "gated").toEqual({
      blockedBy: [],
      kind: "blocked",
      waitingOn: ["story", epic.id],
    });
    expect(ids((await tasks.ready()).items), "only roots ready").toEqual(
      ["held", epic.id].sort()
    );
    await expect(
      tasks.create({ title: "Clash" }),
      "generator keeps colliding"
    ).rejects.toBeInstanceOf(TaskConflictError);

    await tasks.start(epic.id);
    await tasks.update("story", { requireReady: true, status: "active" });
    expect(await tasks.availability("subtask"), "parent started").toEqual({
      kind: "ready",
    });
    await tasks.move("subtask", "held");
    expect(await tasks.availability("subtask"), "moved under open").toEqual({
      blockedBy: [],
      kind: "blocked",
      waitingOn: ["held"],
    });

    await tasks.create({ id: "deep", parentId: "subtask", title: "Deep" });
    await expect(
      tasks.start("deep", { requireReady: true }),
      "start under an open parent"
    ).rejects.toMatchObject({ code: "not_ready" });
    await expect(
      tasks.update("deep", { parentId: "story", requireReady: true }),
      "move under an active parent"
    ).resolves.toMatchObject({ parentId: "story" });

    await tasks.move("subtask", null);
    await expect(tasks.delete("gone"), "delete missing").rejects.toMatchObject({
      code: "not_found",
    });
    await expect(tasks.delete("held"), "in use").rejects.toMatchObject({
      code: "task_in_use",
    });
    inUse.clear();
    await tasks.delete("held");
    expect(await tasks.get("held"), "released and deleted").toBeNull();
  });
});

describe.each(stores)("two engines sharing the %s store", (_, open) => {
  it("lets one of two racing creates win and serializes work queued on one engine", async () => {
    const store = await open();
    const left = new Tasks({
      clock: steppingClock(),
      id: () => "tk-shared",
      store,
    });
    const right = new Tasks({
      clock: steppingClock(),
      id: () => "plain",
      store,
    });

    const raced = await Promise.allSettled([
      left.create({ title: "Left" }),
      left.create({ title: "Left again" }),
      right.create({ title: "Right" }),
    ]);
    expect(
      raced.map((r) => r.status),
      "one engine's second create loses"
    ).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(ids((await right.list()).items), "both ids kept").toEqual([
      "tk-plain",
      "tk-shared",
    ]);

    const sameId = await Promise.allSettled([
      left.create({ id: "same", title: "Left" }),
      right.create({ id: "same", title: "Right" }),
    ]);
    expect(
      sameId.filter((r) => r.status === "rejected").length,
      "one of two engines creating one id"
    ).toBe(1);

    const stale = await left.get("tk-shared");
    await right.update("tk-shared", { title: "Right wins" });
    await expect(
      left.update("tk-shared", {
        expectedRevision: stale?.revision,
        title: "Left loses",
      }),
      "stale writer"
    ).rejects.toBeInstanceOf(TaskRevisionConflictError);

    const current = await right.get("tk-shared");
    const guarded = await left.move("tk-shared", "same", {
      expectedRevision: current?.revision,
    });
    expect(guarded, "guarded move").toMatchObject({ parentId: "same" });

    const ghostly = taskId("\uD800");
    expect(await store.list({ ids: [] }), "store lists no ids").toEqual([]);
    expect(
      await store.list({ ids: [ghostly] }),
      "store lists unstorable ids"
    ).toEqual([]);
    expect(
      ids(
        await store.list({
          ids: [taskId("tk-shared"), taskId("tk-plain")],
          parentId: taskId("same"),
          status: "open",
        })
      ),
      "store lists ids with filters"
    ).toEqual(["tk-shared"]);
    await expect(
      store.commit({
        expectedRevisions: { [guarded.id]: null },
        putTasks: [{ ...guarded, title: "Created twice" }],
      }),
      "store create-if-absent"
    ).rejects.toBeInstanceOf(TaskConflictError);

    const queued = await Promise.allSettled([
      left.start("ghost"),
      left.start("tk-shared"),
    ]);
    expect(
      queued.map((r) => r.status),
      "queue survives a failure"
    ).toEqual(["rejected", "fulfilled"]);
  });
});

describe("the changes a store receives", () => {
  it("records one event per commit, even from a store without transactions", async () => {
    const recording = new RecordingStore();
    const store: TaskStore = {
      children: (parentId) => recording.children(parentId),
      commit: (write) => recording.commit(write),
      dependenciesOf: (taskIds) => recording.dependenciesOf(taskIds),
      get: (id) => recording.get(id),
      list: (query) => recording.list(query),
      listDependencies: () => recording.listDependencies(),
    };
    const tasks = new Tasks({ clock: steppingClock(), store });
    const task = await tasks.create({ id: "t", title: "T" });
    await tasks.update("t", { title: "U" });
    await tasks.update("t", { title: "U" });
    await tasks.delete("t");

    const events = recording.events();
    expect(
      events.map((e) => e.tasks.map((d) => [d.before?.title, d.after?.title])),
      "deltas"
    ).toEqual([[[undefined, "T"]], [["T", "U"]], [["U", undefined]]]);
    expect(new Set(events.map((e) => e.id)).size, "unique ids").toBe(3);
    expect(events[0]?.at, "timestamp").toBe(
      new Date(task.createdAt).toISOString()
    );
  });
});

describe("availability over a snapshot", () => {
  it("derives every task's state, gated by open ancestors", () => {
    const task = (
      id: string,
      path: string,
      parentId: string | null,
      status: "open" | "active" | "completed"
    ) => ({
      createdAt: 1,
      depth: path.length / 6 - 1,
      description: null,
      id,
      metadata: {},
      parentId,
      path,
      revision: INITIAL_REVISION,
      settledAt: null,
      status,
      tags: [],
      title: id,
      updatedAt: 1,
    });
    const snapshot = {
      dependencies: [{ dependsOnId: "done", taskId: "child" }],
      tasks: [
        task("root", "000001", null, "open"),
        task("child", "000001000001", "root", "open"),
        task("busy", "000002", null, "active"),
        task("done", "000003", null, "completed"),
      ],
    } as never;
    expect(
      Object.fromEntries(deriveAvailability(snapshot, { parentGate: true })),
      "states"
    ).toEqual({
      busy: { kind: "active" },
      child: { blockedBy: [], kind: "blocked", waitingOn: ["root"] },
      done: { kind: "settled", status: "completed" },
      root: { kind: "ready" },
    });
    expect(
      (["open", "active", "completed", "cancelled"] as const).map(isSettled),
      "settled statuses"
    ).toEqual([false, false, true, true]);
  });
});

describe("a caller validating what crosses its boundary", () => {
  it("checks input before the engine sees it and output after", async () => {
    const tasks = new Tasks();
    const input = createTaskInputSchema.parse({
      metadata: { owner: "ana" },
      tags: ["q4"],
      title: "Checked",
    });
    const batch = createTasksInputSchema.parse([
      { key: "p", title: "Parent" },
      { parentId: "p", title: "Child" },
    ]);
    const [created] = await tasks.create([input, ...batch]);
    const id = created?.id ?? "";
    expect(taskSchema.parse(created), "task out").toEqual(created);

    const patch = taskUpdatePatchSchema.parse({
      dependsOn: { add: [] },
      metadata: { owner: null },
    });
    const updated = await tasks.update(id, patch);
    expect(updated.metadata, "patched").toEqual({});
    expect(
      taskUpdateBatchSchema.parse([{ id, title: "Renamed" }]),
      "batch in"
    ).toEqual([{ id, title: "Renamed" }]);

    const query = taskQuerySchema.parse({ depth: 1, tags: { any: ["q4"] } });
    const page = await tasks.list(query);
    expect(taskPageSchema.parse(page), "page out").toEqual(page);
    expect(readyQuerySchema.parse({ limit: 5 }), "ready query").toEqual({
      limit: 5,
    });
    expect(
      taskRelationsSchema.parse(await tasks.dependencies(id)),
      "relations out"
    ).toEqual({ dependents: [], dependsOn: [] });

    const rejected: [string, () => unknown][] = [
      ["empty title", () => createTaskInputSchema.parse({ title: "" })],
      [
        "metadata that is not JSON",
        () =>
          createTaskInputSchema.parse({
            metadata: { when: new Date() },
            title: "x",
          }),
      ],
      [
        "patch that is not JSON",
        () => taskUpdatePatchSchema.parse({ metadata: { when: new Date() } }),
      ],
      [
        "depth that does not match path",
        () => taskNodeSchema.parse({ ...updated, depth: 3 }),
      ],
      ["unknown field", () => taskQuerySchema.parse({ owner: "ana" })],
      [
        "metadata that is not an object",
        () => createTaskInputSchema.parse({ metadata: "ana", title: "x" }),
      ],
      [
        "patch that is not an object",
        () => taskUpdatePatchSchema.parse({ metadata: ["ana"] }),
      ],
    ];
    for (const [stage, parse] of rejected) {
      expect(parse, stage).toThrow();
    }
  });
});

describe("a large plan in SQLite", () => {
  it("pages its queries under a small parameter budget and refuses text SQLite cannot keep", async () => {
    const committed: number[] = [];
    const store = new SqliteTaskStore({
      database: await sqlite.open(),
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
    expect(committed, "commit hook").toEqual([1, 40]);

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
});

describeTaskStore("MemoryTaskStore", () => {
  const scoped = new Map<string, TaskStore>();
  return (scope) => {
    const store = scoped.get(scope) ?? new MemoryTaskStore();
    scoped.set(scope, store);
    return store;
  };
});

for (const location of ["memory", "file"] as const) {
  const databases = libsqlDatabases(location);
  describeTaskStore(`SqliteTaskStore on libSQL (${location})`, async () => {
    const database = await databases.open();
    return (scope) => new SqliteTaskStore({ database, scope });
  });
}
