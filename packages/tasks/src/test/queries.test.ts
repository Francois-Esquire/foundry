import { describe, expect, test } from "vitest";
import { z } from "zod";
import {
  createTaskInputSchema,
  createTasksInputSchema,
  taskUpdateBatchSchema,
  taskUpdateEntrySchema,
  taskUpdatePatchSchema,
} from "../operations";
import {
  readyQuerySchema,
  taskNodeSchema,
  taskPageSchema,
  taskQuerySchema,
  taskRelationsSchema,
} from "../queries";
import { taskSchema } from "../schema";
import { Tasks } from "../tasks";

const clock = () => Date.parse("2026-10-29T00:00:00.000Z");

async function backlog() {
  const tasks = new Tasks({ clock });
  const created = await tasks.create([
    {
      description: "the epic",
      key: "epic",
      tags: ["api", "api"],
      title: "Epic",
    },
    {
      dependsOn: ["design"],
      key: "build",
      metadata: { size: "m" },
      parentId: "epic",
      title: "Build",
    },
    {
      key: "design",
      parentId: "epic",
      status: "completed",
      title: "Design",
    },
  ]);
  return { created, tasks };
}

describe("schemas", () => {
  test("every record a read or create returns parses strictly, unchanged", async () => {
    const { created, tasks } = await backlog();
    expect(created.map((task) => task.tags)).toEqual([["api"], [], []]);
    for (const task of created) {
      expect(taskSchema.parse(task)).toEqual(task);
    }
    const [epic, build] = created;
    const tree = await tasks.get(epic?.id ?? "", { depth: 2 });
    expect(taskNodeSchema.parse(tree)).toEqual(tree);
    const list = await tasks.list({ depth: 1, limit: 1 });
    expect(taskPageSchema.parse(list)).toEqual(list);
    const ready = await tasks.ready();
    expect(taskPageSchema.parse(ready)).toEqual(ready);
    const relations = await tasks.dependencies(build?.id ?? "");
    expect(taskRelationsSchema.parse(relations)).toEqual(relations);
    const tagged = await tasks.list({ tags: { all: ["api"] } });
    expect(taskPageSchema.parse(tagged).items.map((task) => task.id)).toEqual([
      epic?.id,
    ]);
  });

  test("rejects mismatched depth/path, invalid path segments, missing tags, or unknown fields", async () => {
    const { created } = await backlog();
    const [sample] = created;
    if (sample === undefined) {
      throw new Error("expected sample task");
    }
    const { tags: _, ...untagged } = sample;
    expect(taskSchema.safeParse(untagged).success).toBe(false);
    expect(taskSchema.safeParse({ ...sample, extra: true }).success).toBe(
      false
    );
    expect(taskSchema.safeParse({ ...sample, depth: 1 }).success).toBe(false);
    expect(taskSchema.safeParse({ ...sample, path: "000000" }).success).toBe(
      false
    );
    expect(taskSchema.safeParse({ ...sample, path: "00001" }).success).toBe(
      false
    );
    expect(taskSchema.safeParse({ ...sample, path: "00000A" }).success).toBe(
      false
    );
    expect(
      taskNodeSchema.safeParse({ ...sample, depth: 2, path: "000001000001" })
        .success
    ).toBe(false);
  });

  test("queries take exactly what the package applies", () => {
    expect(
      taskQuerySchema.parse({ depth: 1, limit: 5, parentId: null })
    ).toEqual({ depth: 1, limit: 5, parentId: null });
    expect(taskQuerySchema.parse({ parentId: "tk-1", status: "open" })).toEqual(
      { parentId: "tk-1", status: "open" }
    );
    expect(
      taskQuerySchema.parse({ tags: { all: ["a"], any: ["b", ""] } })
    ).toEqual({ tags: { all: ["a"], any: ["b", ""] } });
    expect(readyQuerySchema.parse({ tags: { any: ["b"] } })).toEqual({
      tags: { any: ["b"] },
    });
    for (const query of [
      { labels: ["x"] },
      { tags: ["x"] },
      { tags: { none: ["x"] } },
      { tags: { all: [1] } },
      { status: "done" },
      { limit: 0 },
      { limit: 1.5 },
      { cursor: -1 },
      { depth: -1 },
      { parentId: "" },
    ]) {
      expect(taskQuerySchema.safeParse(query).success, String(query)).toBe(
        false
      );
    }
    expect(readyQuerySchema.safeParse({ status: "open" }).success).toBe(false);
    expect(readyQuerySchema.safeParse({ tags: { none: [] } }).success).toBe(
      false
    );
    expect(readyQuerySchema.parse({ cursor: 2, limit: 3 })).toEqual({
      cursor: 2,
      limit: 3,
    });
  });

  test("every schema converts to JSON Schema for tool descriptions", () => {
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
  });
});
