import { describe, expect, test } from "vitest";
import {
  createTaskInputSchema,
  createTasksInputSchema,
  taskUpdateBatchSchema,
  taskUpdateEntrySchema,
  taskUpdatePatchSchema,
} from "../operations";

describe("mutation input schemas", () => {
  test("accepts create and update inputs with keys, dependencies, and tokens", () => {
    const creates = [
      { key: "a", metadata: { n: 1, tags: ["x"] }, title: "a" },
      {
        dependsOn: ["a"],
        key: "b",
        parentId: "a",
        status: "active",
        title: "b",
      },
      { parentId: null, tags: ["ops"], title: "c" },
    ];
    expect(createTasksInputSchema.parse(creates)).toEqual(creates);
    expect(createTaskInputSchema.parse(creates[0])).toEqual(creates[0]);

    const first = {
      dependsOn: { add: ["tk-2"], remove: ["tk-3"] },
      description: null,
      expectedRevision: 1,
      id: "tk-1",
      metadata: { gone: null, n: 2 },
      parentId: null,
      requireReady: true,
      status: "active",
      tags: ["next"],
      title: "Updated",
    };
    const updates = [
      first,
      {
        id: "tk-2",
        status: "completed",
      },
    ];
    expect(taskUpdateBatchSchema.parse(updates)).toEqual(updates);
    expect(taskUpdateEntrySchema.parse(first)).toEqual(first);
    const { id: _id, ...patch } = first;
    expect(taskUpdatePatchSchema.parse(patch)).toEqual(patch);
  });

  test("preserves omitted and undefined metadata patch keys while keeping null deletions", () => {
    const parsed = taskUpdatePatchSchema.parse({
      metadata: { kept: 1, removed: null, skipped: undefined },
    });
    expect(parsed.metadata).toEqual({ kept: 1, removed: null });
    expect("skipped" in (parsed.metadata ?? {})).toBe(false);
  });

  test("rejects unknown fields, invalid ids, non-JSON metadata, and empty batches", () => {
    const rejectedCreates = [
      [],
      [{ title: "" }],
      [{ extra: 1, title: "a" }],
      [{ key: "", title: "a" }],
      [{ parentId: "", title: "a" }],
      [{ dependsOn: [""], title: "a" }],
      [{ metadata: { f: () => 1 }, title: "a" }],
    ];
    for (const batch of rejectedCreates) {
      expect(createTasksInputSchema.safeParse(batch).success).toBe(false);
    }

    const rejectedUpdates = [
      [],
      [{ id: "" }],
      [{ id: "x", status: "done" }],
      [{ id: "x", parentId: "" }],
      [{ expectedRevision: 0, id: "x" }],
      [{ expectedRevision: 1.5, id: "x" }],
      [{ expectedRevision: "1", id: "x" }],
      [{ expectedUpdatedAt: "2026-10-29T00:00:00.000Z", id: "x" }],
      [{ extra: true, id: "x" }],
      [{ dependsOn: { add: [""] }, id: "x" }],
      [{ id: "x", title: "" }],
    ];
    for (const batch of rejectedUpdates) {
      expect(taskUpdateBatchSchema.safeParse(batch).success).toBe(false);
    }
  });

  test("refuses metadata that would not survive as plain JSON", () => {
    const proto = JSON.parse('{"__proto__":{"owner":"alice"}}');
    const nested = JSON.parse('{"nested":{"list":[{"__proto__":1}]}}');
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
      [proto, 'must not define own "__proto__" property'],
      [nested, 'must not define own "__proto__" property'],
      [getter, "must be a plain data property"],
      [cyclic, "contains itself"],
      [{ list: new Array(2) }, "is a hole in an array"],
      [{ n: Number.NaN }, "must be a finite number other than -0"],
      [[], "expected record"],
    ];
    for (const [metadata, message] of refusals) {
      const parsed = taskUpdateBatchSchema.safeParse([{ id: "t", metadata }]);
      expect(parsed.success).toBe(false);
      expect(parsed.error?.issues[0]?.message).toContain(message);
    }
    expect(
      createTaskInputSchema.safeParse({ metadata: cyclic, title: "cyclic" })
        .success
    ).toBe(false);
  });

  test("reads metadata into a copy, so the input can change afterwards", () => {
    const metadata = { nested: { list: [1] } };
    const parsed = taskUpdateBatchSchema.parse([{ id: "t", metadata }]);
    const copy = parsed[0]?.metadata;
    metadata.nested.list.push(2);
    expect(copy).toEqual({ nested: { list: [1] } });
  });
});
