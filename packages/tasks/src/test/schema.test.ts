import { describe, expect, test } from "vitest";
import { loadSnapshot } from "../load";
import {
  taskDependencySchema,
  taskEventSchema,
  taskSnapshotSchema,
  taskStoreWriteSchema,
} from "../schema";
import { Tasks } from "../tasks";
import { RecordingStore } from "./helpers/recording-store";

const clock = () => Date.parse("2026-10-29T00:00:00.000Z");

async function history(): Promise<RecordingStore> {
  const store = new RecordingStore();
  const tasks = new Tasks({ clock, store });
  const epic = await tasks.create({ tags: ["api"], title: "Epic" });
  const design = await tasks.create({
    description: "first",
    parentId: epic.id,
    title: "Design",
  });
  const build = await tasks.create({
    dependsOn: [design.id],
    metadata: { size: "m" },
    parentId: epic.id,
    title: "Build",
  });
  await tasks.complete(design.id);
  await tasks.update(build.id, { metadata: { size: null } });
  await tasks.delete(build.id);
  return store;
}

describe("record schemas", () => {
  test("every write a store receives parses strictly, unchanged", async () => {
    const store = await history();
    expect(store.writes.some((write) => write.deleteTasks)).toBe(true);
    expect(store.writes.some((write) => write.deleteDependencies)).toBe(true);
    for (const write of store.writes) {
      expect(taskStoreWriteSchema.parse(write)).toEqual(write);
      expect(write.events).toHaveLength(1);
      for (const event of write.events ?? []) {
        expect(taskEventSchema.parse(event)).toEqual(event);
      }
    }
  });

  test("a write leaves a key out; it never sets one to undefined", () => {
    expect(taskStoreWriteSchema.parse({})).toEqual({});
    for (const key of [
      "deleteDependencies",
      "deleteTasks",
      "events",
      "expectedRevisions",
      "putDependencies",
      "putTasks",
    ]) {
      expect(
        taskStoreWriteSchema.safeParse({ [key]: undefined }).success,
        key
      ).toBe(false);
    }
  });

  test("a snapshot parses strictly, unchanged", async () => {
    const store = await history();
    const snapshot = await loadSnapshot(store);
    expect(snapshot.tasks).toHaveLength(2);
    expect(taskSnapshotSchema.parse(snapshot)).toEqual(snapshot);
  });

  test("a shape the store does not hold is refused", async () => {
    const store = await history();
    const [epic] = (await loadSnapshot(store)).tasks;
    for (const tasks of [
      [{ ...epic, status: "done" }],
      [{ ...epic, createdAt: "yesterday" }],
      [{ ...epic, createdAt: -1 }],
      [{ ...epic, revision: 0 }],
      [{ ...epic, revision: 1.5 }],
      [{ ...epic, id: "" }],
      [{ ...epic, path: "bad" }],
      [{ ...epic, depth: 99 }],
      [{ ...epic, extra: true }],
    ]) {
      expect(
        taskSnapshotSchema.safeParse({ dependencies: [], tasks }).success
      ).toBe(false);
    }
    expect(
      taskDependencySchema.safeParse({ dependsOnId: "tk-1", taskId: "" })
        .success
    ).toBe(false);
    expect(taskStoreWriteSchema.safeParse({ putEdges: [] }).success).toBe(
      false
    );
  });
});
