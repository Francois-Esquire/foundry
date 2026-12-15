import { INITIAL_REVISION } from "@foundry/lib/revision";
import {
  deriveAvailability,
  TASK_STATUSES,
  type Task,
  TaskConflictError,
  type TaskDependency,
  TaskError,
  TaskRevisionConflictError,
  type TaskSnapshot,
  type TaskStatus,
  Tasks,
  taskId,
} from "@foundry/tasks";
import type { TaskStore } from "@foundry/tasks/store";
import { MemoryTaskStore } from "@foundry/tasks/store/memory";
import { SqliteTaskStore } from "@foundry/tasks/store/sqlite";
import { describe, expect, it } from "vitest";
import { steppingClock } from "../helpers/clock";
import { ids } from "../helpers/ids";
import { fixturePath } from "../helpers/paths";
import { libsqlDatabases } from "../helpers/sqlite";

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

function row(
  id: string,
  status: TaskStatus = "open",
  parentId: string | null = null,
  path: string = fixturePath(id)
): Task {
  return {
    createdAt: AT,
    depth: 0,
    description: null,
    id: taskId(id),
    metadata: {},
    parentId: parentId === null ? null : taskId(parentId),
    path,
    revision: INITIAL_REVISION,
    scope: "default",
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
    "agrees with the full derivation over 200 shuffled plans (parent gate %s)",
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

  it("holds back a member of a parent cycle only for another open member", async () => {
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

  it("walks a deep chain of open tasks once, not once per task", async () => {
    const chain = (depth: number) =>
      engineOver(
        {
          dependencies: [],
          tasks: Array.from({ length: depth }, (_, index) =>
            row(
              `t${index}`,
              "open",
              index === 0 ? null : `t${index - 1}`,
              (index + 1).toString(36).padStart(6, "0")
            )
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

  it("stops subtask expansion at a parent cycle and refuses depths past the limit", async () => {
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

  it("reads, filters, and changes rows stored before tags existed as untagged", async () => {
    const store = new MemoryTaskStore();
    const { tags: _tags, ...legacy } = row("tk-legacy");
    await store.commit({ putTasks: [legacy as Task] });
    const tasks = new Tasks({ clock: steppingClock(AT), store });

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

describe.each(stores)(
  "concurrency and limits on the %s store",
  (storeName, open) => {
    it("advances revisions across instances over one store even with a fixed clock", async () => {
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

    it("keeps creation order for tasks created in the same millisecond", async () => {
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

    it("gives twenty concurrent creates unique ids and paths, in call order", async () => {
      const tasks = new Tasks({
        clock: steppingClock(AT),
        store: await open(),
      });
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
      const tasks = new Tasks({ clock: steppingClock(AT), store });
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
      "keeps dependencies apart for ids containing %j",
      async (separator) => {
        const tasks = new Tasks({
          clock: steppingClock(AT),
          store: await open(),
        });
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
          (await tasks.dependencies(joined("x", "y"))).dependsOn.map(
            (t) => t.id
          )
        ).toEqual(["z"]);
      }
    );

    it("refuses a dependency cycle closed by two instances over one store", async () => {
      const store = await open();
      const first = new Tasks({ clock: steppingClock(AT), store });
      const second = new Tasks({ clock: steppingClock(AT), store });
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

    it("lets inUse write through another instance while a delete waits on it", async () => {
      const store = await open();
      const writer = new Tasks({ clock: steppingClock(AT), store });
      const other = await writer.create({ title: "Other" });
      const guarded = new Tasks({
        clock: steppingClock(AT),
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

    it("rechecks a task after inUse before deleting, against the store as it is then", async () => {
      const store = await open();
      const writer = new Tasks({ clock: steppingClock(AT), store });
      let during: (id: string) => Promise<unknown> = () => Promise.resolve();
      const guarded = new Tasks({
        clock: steppingClock(AT),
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
  }
);

describe.each(stores)("two engines sharing the %s store", (_, open) => {
  it("lets one of two racing creates win and serializes work queued on one engine", async () => {
    const store = await open();
    const left = new Tasks({
      clock: steppingClock(AT),
      id: () => "tk-shared",
      store,
    });
    const right = new Tasks({
      clock: steppingClock(AT),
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
