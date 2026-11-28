import { INITIAL_REVISION } from "@foundry/lib/revision";
import { describe, expect, test } from "vitest";
import { createTasksInputSchema, taskUpdateBatchSchema } from "../operations";
import type { Task } from "../schema";
import { taskId } from "../schema";
import { MemoryTaskStore } from "../store/memory";
import { Tasks } from "../tasks";

const BASE_TIME = Date.parse("2026-10-29T00:00:00.000Z");

function makeClock(start = BASE_TIME): () => number {
  let now = start;
  return () => {
    now += 1;
    return now;
  };
}

describe("task tags", () => {
  test("create stores exact strings once, in first order; omission is none", async () => {
    const tasks = new Tasks({ clock: makeClock() });
    const tagged = await tasks.create({
      tags: ["review", "", "Review", "review", "api"],
      title: "Tagged",
    });
    const plain = await tasks.create({ title: "Plain" });

    expect(tagged.tags).toEqual(["review", "", "Review", "api"]);
    expect(plain.tags).toEqual([]);
    expect((await tasks.get(tagged.id))?.tags).toEqual(tagged.tags);
  });

  test("update replaces tags, [] clears them, and omission keeps them", async () => {
    const tasks = new Tasks({ clock: makeClock() });
    const task = await tasks.create({ tags: ["a", "b"], title: "T" });

    const kept = await tasks.update(task.id, { title: "Renamed" });
    expect(kept.tags).toEqual(["a", "b"]);
    const replaced = await tasks.update(task.id, { tags: ["c", "c", "a"] });
    expect(replaced.tags).toEqual(["c", "a"]);
    const cleared = await tasks.update(task.id, { tags: [] });
    expect(cleared.tags).toEqual([]);
  });

  test("create and update schemas validate tags", async () => {
    const creates = [{ tags: ["x", "y"], title: "a" }];
    expect(createTasksInputSchema.parse(creates)).toEqual(creates);
    const updates = [{ id: "tk-1", tags: [] }];
    expect(taskUpdateBatchSchema.parse(updates)).toEqual(updates);
    for (const tags of [[42], "x", [null]]) {
      expect(
        createTasksInputSchema.safeParse([{ tags, title: "a" }]).success
      ).toBe(false);
      expect(
        taskUpdateBatchSchema.safeParse([{ id: "tk-1", tags }]).success
      ).toBe(false);
    }

    const tasks = new Tasks({ clock: makeClock() });
    const [created] = await tasks.create(createTasksInputSchema.parse(creates));
    const [cleared] = await tasks.update(
      taskUpdateBatchSchema.parse([{ id: created?.id ?? "", tags: [] }])
    );
    expect(cleared?.tags).toEqual([]);
  });

  test("list and ready filter by all and any, before paging", async () => {
    const tasks = new Tasks({ clock: makeClock() });
    const both = await tasks.create({ tags: ["review", "api"], title: "1" });
    const urgent = await tasks.create({
      tags: ["review", "urgent"],
      title: "2",
    });
    const api = await tasks.create({ tags: ["api"], title: "3" });
    const none = await tasks.create({ title: "4" });
    await tasks.create({
      dependsOn: [none.id],
      tags: ["review", "api"],
      title: "blocked",
    });

    const ids = (items: readonly Task[]) => items.map((task) => task.id);
    const listed = async (query: Parameters<Tasks["list"]>[0]) =>
      ids((await tasks.list(query)).items);
    const ready = async (query: Parameters<Tasks["ready"]>[0]) =>
      ids((await tasks.ready(query)).items);

    expect(await listed({ tags: { all: ["review"] } })).toHaveLength(3);
    expect(
      await listed({ tags: { all: ["review"], any: ["api", "urgent"] } })
    ).toHaveLength(3);
    expect(
      await ready({ tags: { all: ["review"], any: ["api", "urgent"] } })
    ).toEqual([both.id, urgent.id]);
    expect(await ready({ tags: { any: ["api"] } })).toEqual([both.id, api.id]);
    expect(await ready({ tags: { all: ["review", "api"] } })).toEqual([
      both.id,
    ]);
    expect(await ready({ tags: { all: [], any: [] } })).toHaveLength(4);
    expect(await ready({ tags: { any: ["Review"] } })).toEqual([]);
    const page = await tasks.ready({ limit: 1, tags: { any: ["api"] } });
    expect(ids(page.items)).toEqual([both.id]);
    expect(page.nextCursor).toBe(1);
  });

  test("records stored before tags read, filter, and change as untagged", async () => {
    const store = new MemoryTaskStore();
    const at = Date.parse("2026-10-28T00:00:00.000Z");
    const legacy = {
      createdAt: at,
      depth: 0,
      description: null,
      id: taskId("tk-legacy"),
      metadata: {},
      parentId: null,
      path: "000001",
      revision: INITIAL_REVISION,
      settledAt: null,
      status: "open",
      title: "Old",
      updatedAt: at,
    } as unknown as Task;
    await store.commit({ putTasks: [legacy] });
    const tasks = new Tasks({ clock: makeClock(), store });

    const loaded = await tasks.get("tk-legacy");
    expect(loaded?.tags).toEqual([]);
    expect(loaded?.revision).toBe(INITIAL_REVISION);
    expect((await tasks.list()).items[0]?.tags).toEqual([]);
    expect((await tasks.ready({ tags: { any: ["x"] } })).items).toEqual([]);
    const updated = await tasks.update("tk-legacy", { title: "Kept" });
    expect(updated.tags).toEqual([]);
    expect(updated.revision).toBe(INITIAL_REVISION + 1);
  });
});
