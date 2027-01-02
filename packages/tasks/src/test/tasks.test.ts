import { INITIAL_REVISION } from "@foundry/lib/revision";
import {
  createTaskInputSchema,
  createTasksInputSchema,
  deriveAvailability,
  isSettled,
  readyQuerySchema,
  type Task,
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
  taskUpdateEntrySchema,
  taskUpdatePatchSchema,
} from "@foundry/tasks";
import type { TaskStore } from "@foundry/tasks/store";
import { MemoryTaskStore, scopedTaskStore } from "@foundry/tasks/store/memory";
import { SqliteTaskStore } from "@foundry/tasks/store/sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { steppingClock } from "./helpers/clock";
import { ids } from "./helpers/ids";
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

describe.each(stores)("Tasks on the %s store", (_, open) => {
  describe("task lifecycle", () => {
    let tasks: Tasks;
    let plan: readonly Task[];

    beforeEach(async () => {
      tasks = new Tasks({ clock: steppingClock(), store: await open() });
      plan = await tasks.create([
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
        {
          dependsOn: ["build", "docs"],
          id: "ship",
          tags: ["q4"],
          title: "Ship",
        },
      ]);
    });

    it("creates a plan and reads it back by tree, readiness, tag, and page", async () => {
      const [release, design] = plan;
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
      expect(
        [...firstPage.items, ...secondPage.items].length,
        "paged list"
      ).toBe(4);
      const deep = await tasks.list({
        depth: 1,
        parentId: null,
        status: "open",
      });
      expect(
        deep.items.map((t) => [t.id, ids(t.subtasks ?? [])]),
        "deep list"
      ).toEqual([
        ["release", ["build", "design", "docs"]],
        ["ship", []],
      ]);
    });

    it("indexes and queries tasks by metadata across list, ready, updates, and deletes", async () => {
      const store = await open();
      const tracker = new Tasks({ clock: steppingClock(), store });
      await tracker.create([
        {
          id: "epic",
          metadata: {
            linearId: "ENG-100",
            provider: "linear",
            synced: true,
          },
          tags: ["sync"],
          title: "Epic",
        },
        {
          id: "gh-bug",
          metadata: {
            external: { owner: "acme", repo: "web" },
            issueNumber: 42,
            labels: ["bug", "p1"],
            provider: "github",
          },
          parentId: "epic",
          tags: ["sync", "bug"],
          title: "GitHub bug",
        },
        {
          dependsOn: ["gh-bug"],
          id: "gh-followup",
          metadata: {
            issueNumber: 43,
            provider: "github",
            synced: false,
          },
          parentId: "epic",
          title: "GitHub follow-up",
        },
        {
          id: "jira-item",
          metadata: {
            externalId: null,
            issueNumber: "42",
            provider: "jira",
            synced: 1,
          },
          title: "Jira item",
        },
        {
          id: "plain",
          title: "Plain task",
        },
      ]);

      expect(
        ids((await tracker.list({ metadata: { linearId: "ENG-100" } })).items),
        "single key lookup"
      ).toEqual(["epic"]);
      expect(
        ids(
          (
            await tracker.list({
              metadata: { issueNumber: 42, provider: "github" },
            })
          ).items
        ),
        "multi-key AND lookup"
      ).toEqual(["gh-bug"]);
      expect(
        ids((await tracker.list({ metadata: { issueNumber: "42" } })).items),
        "string vs number strictness"
      ).toEqual(["jira-item"]);
      expect(
        ids((await tracker.list({ metadata: { synced: true } })).items),
        "boolean vs number strictness"
      ).toEqual(["epic"]);
      expect(
        ids((await tracker.list({ metadata: { externalId: null } })).items),
        "explicit null vs missing key"
      ).toEqual(["jira-item"]);
      expect(
        ids(
          (
            await tracker.list({
              metadata: {
                external: { owner: "acme", repo: "web" },
                labels: ["bug", "p1"],
              },
            })
          ).items
        ),
        "nested object canonical key order and array equality"
      ).toEqual(["gh-bug"]);
      expect(
        ids((await tracker.list({ metadata: {} })).items),
        "empty metadata filter matches all"
      ).toEqual(["epic", "gh-bug", "gh-followup", "jira-item", "plain"]);
      expect(
        ids(
          (
            await tracker.list({
              metadata: { n: Number.NaN as unknown as number },
            })
          ).items
        ),
        "non-JSON query value matches nothing"
      ).toEqual([]);

      const deepMatch = await tracker.list({
        depth: 1,
        metadata: { linearId: "ENG-100" },
      });
      expect(
        deepMatch.items.map((t) => [t.id, ids(t.subtasks ?? [])]),
        "metadata query with depth expansion"
      ).toEqual([["epic", ["gh-bug", "gh-followup"]]]);

      expect(
        ids((await tracker.ready({ metadata: { provider: "github" } })).items),
        "ready with metadata excludes blocked tasks"
      ).toEqual(["gh-bug"]);

      await tracker.complete("gh-bug");
      expect(
        ids((await tracker.ready({ metadata: { provider: "github" } })).items),
        "ready with metadata after dependency completes"
      ).toEqual(["gh-followup"]);

      await tracker.update("epic", {
        metadata: { linearId: "ENG-101", synced: null },
      });
      expect(
        ids((await tracker.list({ metadata: { linearId: "ENG-100" } })).items),
        "old metadata value no longer matches after update"
      ).toEqual([]);
      expect(
        ids((await tracker.list({ metadata: { linearId: "ENG-101" } })).items),
        "new metadata value matches after update"
      ).toEqual(["epic"]);
      expect(
        ids((await tracker.list({ metadata: { synced: true } })).items),
        "cleared metadata key no longer matches"
      ).toEqual([]);
      expect(
        ids((await tracker.list({ metadata: { synced: null } })).items),
        "cleared metadata key does not match explicit null"
      ).toEqual([]);

      await tracker.delete("jira-item");
      expect(
        ids((await tracker.list({ metadata: { provider: "jira" } })).items),
        "deleted task no longer matches metadata query"
      ).toEqual([]);

      expect(
        taskQuerySchema.safeParse({
          metadata: { issueNumber: 42, provider: "github" },
        }).success,
        "taskQuerySchema accepts metadata"
      ).toBe(true);
      expect(
        readyQuerySchema.safeParse({
          metadata: { provider: "linear" },
        }).success,
        "readyQuerySchema accepts metadata"
      ).toBe(true);
      expect(
        taskQuerySchema.safeParse({
          metadata: { bad: Number.NaN },
        }).success,
        "taskQuerySchema rejects non-JSON metadata"
      ).toBe(false);
    });

    it("starts and completes tasks until blocked ones are ready, then cancels and reopens one", async () => {
      await tasks.start("design", { requireReady: true });
      expect(await tasks.availability("design"), "design active").toEqual({
        kind: "active",
      });
      await tasks.complete("design");
      await tasks.complete("docs");
      expect(ids((await tasks.ready()).items), "build unblocked").toContain(
        "build"
      );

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
          (await tasks.getWithRelations("release", { depth: 1 }))?.subtasks ??
            []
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
    });

    it("updates a task and refuses a stale revision", async () => {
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
    });

    it("moves tasks and subtrees and rewires dependencies", async () => {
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
    });

    it("deletes a task and refuses a duplicate id and a missing task", async () => {
      await expect(
        tasks.create({ id: "design", title: "again" }),
        "duplicate id"
      ).rejects.toBeInstanceOf(TaskConflictError);
      await expect(
        tasks.start("missing"),
        "missing task"
      ).rejects.toBeInstanceOf(TaskNotFoundError);

      await tasks.delete("docs");
      expect(await tasks.get("docs"), "docs deleted").toBeNull();
      expect(
        ids(await tasks.children("release")),
        "children after delete"
      ).toEqual(["build", "design"]);
    });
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

describe("parent gate", () => {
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

  it("holds a child back for an open grandparent when its parent is also a dependency", async () => {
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

describe.each(stores)("task updates on the %s store", (_, open) => {
  it("applies a shorthand to its own arguments, whatever else the token carries", async () => {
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

  it("refuses metadata that would not survive as plain JSON, and stores a copy", async () => {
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

  it("returns records detached from the store", async () => {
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

  it("bumps a task's revision once for several updates in one batch", async () => {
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
});

describe("store commits", () => {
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
    expect(events.flatMap((event) => event.tasks)).toEqual([
      { id: "t", kind: "created", revision: 1, status: "open" },
      { changed: ["title"], id: "t", kind: "updated", revision: 2 },
      { id: "t", kind: "deleted" },
    ]);
    expect(new Set(events.map((e) => e.id)).size, "unique ids").toBe(3);
    expect(events[0]?.at, "timestamp").toBe(
      new Date(task.createdAt).toISOString()
    );
  });
});

describe("store events", () => {
  function recorded() {
    const store = new RecordingStore();
    return { store, tasks: new Tasks({ clock: steppingClock(), store }) };
  }

  it("sends the removed ID and every dropped edge with a delete", async () => {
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
      tasks: [
        {
          changed: ["dependencies"],
          id: c.id,
          kind: "updated",
          revision: c.revision + 1,
        },
        { id: b.id, kind: "deleted" },
      ],
    });
  });

  it("sends every re-pathed descendant with a subtree move", async () => {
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
        ?.tasks.map((d) => [d.id, d.kind === "updated" && d.changed]),
      "re-pathed"
    ).toEqual([
      [rootA?.id, ["parentId", "path", "depth"]],
      [rootB?.id, ["children"]],
      [childA?.id, ["path", "depth"]],
      [grandA?.id, ["path", "depth"]],
    ]);
    expect(
      Object.keys(store.writes.at(-1)?.expectedRevisions ?? {}).sort(),
      "guarded"
    ).toEqual([rootA?.id, childA?.id, grandA?.id, rootB?.id].sort());
  });

  it("commits no event for changes that net to nothing", async () => {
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

  it("commits nothing for a refused batch", async () => {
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
      scope: "default",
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

describe("published schemas", () => {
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

describe("input schemas", () => {
  it("keeps null metadata deletions, drops undefined keys, and reads a copy", () => {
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

  it("refuses metadata that would not survive as plain JSON at the schema", () => {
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

  it("converts every schema to JSON Schema for tool descriptions", () => {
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
  });
});

const sharedStores: readonly (readonly [
  string,
  () => Promise<(scope: string) => TaskStore>,
])[] = [
  [
    "memory",
    () => {
      const store = new MemoryTaskStore();
      return Promise.resolve((scope: string) => scopedTaskStore(store, scope));
    },
  ],
  [
    "sqlite",
    async () => {
      const database = await sqlite.open();
      return (scope: string) => new SqliteTaskStore({ database, scope });
    },
  ],
];

describe.each(sharedStores)(
  "cross-scope tasks on one shared %s store",
  (_, open) => {
    it("reads and mutates tasks across scopes while enforcing global ids and scoped lists and relations", async () => {
      const clock = steppingClock();
      const forScope = await open();
      const wsB = new Tasks({ clock, store: forScope("ws-b") });
      const wsC = new Tasks({ clock, store: forScope("ws-c") });

      const rootC = await wsC.create({ id: "c-root", title: "Root C" });
      const childC = await wsC.create({
        id: "c-child",
        parentId: rootC.id,
        title: "Child C",
      });
      const leafC = await wsC.create({
        dependsOn: [childC.id],
        id: "c-leaf",
        parentId: childC.id,
        title: "Leaf C",
      });
      const rootB = await wsB.create({ id: "b-root", title: "Root B" });

      expect(rootC.scope, "created in C carries scope").toBe("ws-c");
      expect(rootB.scope, "created in B carries scope").toBe("ws-b");

      expect(await wsB.get(rootC.id), "get across scopes").toMatchObject({
        ...rootC,
        revision: rootC.revision + 1,
        updatedAt: expect.any(Number),
      });
      const treeFromB = await wsB.get(rootC.id, { depth: 2 });
      expect(
        treeFromB?.subtasks?.map((t) => [t.id, t.subtasks?.map((c) => c.id)]),
        "deep get across scopes isolates subtree to target scope"
      ).toEqual([["c-child", ["c-leaf"]]]);
      expect(
        (await wsB.children(rootC.id)).map((t) => t.id),
        "children across scopes"
      ).toEqual(["c-child"]);
      expect(
        await wsB.availability(leafC.id),
        "availability across scopes"
      ).toEqual({
        blockedBy: ["c-child"],
        kind: "blocked",
        waitingOn: [],
      });
      expect(
        (await wsB.getWithRelations(leafC.id))?.dependsOn.map((t) => t.id),
        "getWithRelations across scopes"
      ).toEqual(["c-child"]);

      expect(
        ids((await wsB.list()).items),
        "list in B stays filtered to B"
      ).toEqual(["b-root"]);
      expect(
        ids((await wsB.ready()).items),
        "ready in B stays filtered to B"
      ).toEqual(["b-root"]);
      expect(
        ids((await wsC.list()).items),
        "list in C stays filtered to C"
      ).toEqual(["c-child", "c-leaf", "c-root"]);

      await expect(
        wsB.create({ id: rootC.id, title: "Duplicate across scopes" }),
        "rejects duplicate id across scopes"
      ).rejects.toBeInstanceOf(TaskConflictError);
      const generatedInC = await new Tasks({
        clock,
        id: () => "tk-gen-collide",
        store: forScope("ws-c"),
      }).create({ title: "Generated in C" });
      const collidingGen = new Tasks({
        clock,
        id: () => generatedInC.id,
        store: forScope("ws-b"),
      });
      await expect(
        collidingGen.create({ title: "Generated collision" }),
        "rejects generated id collision across scopes"
      ).rejects.toBeInstanceOf(TaskConflictError);
      await wsC.delete(generatedInC.id);

      await expect(
        wsB.create({ parentId: rootC.id, title: "Cross-scope child" }),
        "refuses create with parent in another scope"
      ).rejects.toMatchObject({ code: "invalid_placement" });
      await expect(
        wsB.create({ dependsOn: [rootC.id], title: "Cross-scope dep" }),
        "refuses create with dependency in another scope"
      ).rejects.toMatchObject({ code: "invalid_operation" });
      await expect(
        wsB.move(childC.id, rootB.id),
        "refuses move under parent in another scope"
      ).rejects.toMatchObject({ code: "invalid_placement" });
      await expect(
        wsB.addDependency(rootB.id, rootC.id),
        "refuses cross-scope dependency"
      ).rejects.toMatchObject({ code: "invalid_operation" });
      await expect(
        wsB.update([
          { id: rootB.id, title: "B in mixed batch" },
          { id: rootC.id, title: "C in mixed batch" },
        ]),
        "refuses multi-scope update batch"
      ).rejects.toMatchObject({ code: "invalid_operation" });
      const batchC = await wsB.update([
        { id: rootC.id, title: "Root C batched" },
        { id: childC.id, title: "Child C batched" },
      ]);
      expect(
        batchC.map((t) => [t.id, t.scope, t.title]),
        "allows same-scope batch in foreign scope"
      ).toEqual([
        ["c-root", "ws-c", "Root C batched"],
        ["c-child", "ws-c", "Child C batched"],
      ]);

      const updatedC = await wsB.update(childC.id, {
        tags: ["triaged"],
        title: "Child C updated by B",
      });
      expect(updatedC, "update across scopes preserves scope").toMatchObject({
        id: childC.id,
        scope: "ws-c",
        tags: ["triaged"],
        title: "Child C updated by B",
      });
      const startedC = await wsB.start(childC.id, { requireReady: true });
      expect(startedC, "start across scopes").toMatchObject({
        scope: "ws-c",
        status: "active",
      });
      const completedC = await wsB.complete(childC.id);
      expect(completedC, "complete across scopes").toMatchObject({
        scope: "ws-c",
        status: "completed",
      });
      expect(
        await wsB.availability(leafC.id),
        "leaf C unblocked after B completes child C"
      ).toEqual({ kind: "ready" });

      const movedChildC = await wsB.move(childC.id, null);
      expect(movedChildC, "move to root within target scope").toMatchObject({
        depth: 0,
        parentId: null,
        scope: "ws-c",
      });
      expect(
        (await wsB.get(leafC.id))?.path,
        "descendant path rewritten in target scope"
      ).toBe(`${movedChildC.path}000001`);
      expect(
        (await wsB.get(rootB.id))?.path,
        "caller scope task with same original path untouched"
      ).toBe(rootB.path);

      await wsB.addDependency(rootC.id, childC.id);
      expect(
        (await wsC.dependencies(rootC.id)).dependsOn.map((t) => t.id),
        "dependency added across scopes lives in target scope"
      ).toEqual(["c-child"]);
      await wsB.removeDependency(rootC.id, childC.id);
      expect(
        (await wsC.dependencies(rootC.id)).dependsOn,
        "dependency removed across scopes"
      ).toEqual([]);

      await expect(
        wsB.delete(childC.id),
        "delete across scopes still checks target scope children"
      ).rejects.toMatchObject({ code: "invalid_operation" });
      await wsB.delete(leafC.id);
      await wsB.delete(childC.id);
      expect(await wsC.get(leafC.id), "deleted leaf gone").toBeNull();
      expect(await wsC.get(childC.id), "deleted child gone").toBeNull();
      expect(ids((await wsC.list()).items), "remaining in C").toEqual([
        "c-root",
      ]);
      expect(ids((await wsB.list()).items), "B list still untouched").toEqual([
        "b-root",
      ]);
    });

    it("ignores foreign orphan dependency edges and rejects mixed-scope updates before mutating", async () => {
      const clock = steppingClock();
      const forScope = await open();
      const storeA = forScope("ws-a");
      const storeB = forScope("ws-b");
      const wsA = new Tasks({ clock, store: storeA });
      const wsB = new Tasks({ clock, store: storeB });

      await storeA.commit({
        putDependencies: [{ dependsOnId: taskId("y"), taskId: taskId("x") }],
      });
      await wsB.create([
        { id: "x", title: "X in B" },
        { id: "y", title: "Y in B" },
      ]);
      expect(
        await wsB.availability("x"),
        "foreign orphan edge does not block B"
      ).toEqual({ kind: "ready" });
      expect(
        (await wsB.dependencies("x")).dependsOn,
        "foreign orphan edge not listed for B"
      ).toEqual([]);
      await wsB.addDependency("x", "y");
      expect(
        await wsB.availability("x"),
        "B's own dependency blocks x"
      ).toEqual({ blockedBy: ["y"], kind: "blocked", waitingOn: [] });
      await wsB.removeDependency("x", "y");
      expect(
        await wsB.availability("x"),
        "removing B's dependency leaves x unblocked despite A's orphan edge"
      ).toEqual({ kind: "ready" });

      const a1 = await wsA.create({ id: "a-1", title: "A1" });
      const a2 = await wsA.create({
        dependsOn: [a1.id],
        id: "a-2",
        title: "A2",
      });
      const b1 = await wsB.create({ id: "b-1", title: "B1" });
      await expect(
        wsA.update([
          { dependsOn: { add: [b1.id], remove: [a1.id] }, id: a2.id },
          { id: b1.id, title: "B1 touched" },
        ]),
        "mixed-scope batch with dependency remove+add fails with invalid_operation"
      ).rejects.toMatchObject({
        code: "invalid_operation",
        message: expect.stringContaining("multiple scopes"),
      });
      await expect(
        wsA.update(a2.id, { dependsOn: { add: [b1.id], remove: [a1.id] } }),
        "single-scope remove + cross-scope add reports cross-scope add refusal"
      ).rejects.toMatchObject({
        code: "invalid_operation",
        message: expect.stringContaining("another scope"),
      });
    });
  }
);
