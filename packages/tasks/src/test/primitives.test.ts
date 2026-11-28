import type { Client, InArgs } from "@libsql/client";
import { and, eq, gte, lt } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import {
  addDependency,
  allocatePath,
  applyTaskUpdate,
  buildCommitWrite,
  createTask,
  createTaskGraph,
  moveTask,
  patchTaskFields,
  removeDependency,
  removeTask,
  transitionStatus,
} from "../change";
import { SqliteTaskStore } from "../store/sqlite";
import { tasks as tasksTable } from "../store/tables";
import { Tasks } from "../tasks";
import { libsqlDatabases } from "./helpers/sqlite";

describe("composable domain primitives", () => {
  test("compose createTask, patchTaskFields, moveTask, addDependency, removeDependency, transitionStatus, and removeTask", () => {
    let instant = Date.parse("2026-11-01T00:00:00.000Z");
    let seq = 0;
    const ctx = {
      availability: { parentGate: true },
      id: () => {
        seq += 1;
        return `id-${seq}`;
      },
      now: () => {
        instant += 1000;
        return new Date(instant).toISOString();
      },
    };

    let graph = createTaskGraph({ dependencies: [], tasks: [] });
    const { graph: afterRoot, value: root } = createTask(
      graph,
      ctx,
      { title: "Root" },
      null
    );
    graph = afterRoot;
    const { graph: afterChild, value: child } = createTask(
      graph,
      ctx,
      { title: "Child" },
      root.id
    );
    graph = afterChild;
    const { graph: afterOther, value: other } = createTask(
      graph,
      ctx,
      { title: "Other" },
      null
    );
    graph = afterOther;

    expect(allocatePath(graph.tasks, null)).toBe("0003");
    expect(allocatePath(graph.tasks, root.id)).toBe("00010002");

    ({ graph } = patchTaskFields(graph, ctx, child.id, {
      description: "updated",
      metadata: { a: 1 },
      tags: ["x", "x"],
    }));

    ({ graph } = addDependency(graph, child.id, other.id));
    ({ graph } = moveTask(graph, ctx, root.id, other.id));
    expect(graph.tasks.get(root.id)?.path).toBe("00020001");
    expect(graph.tasks.get(child.id)?.path).toBe("000200010001");
    expect(graph.tasks.get(child.id)?.depth).toBe(2);

    ({ graph } = transitionStatus(graph, ctx, other.id, "completed"));
    ({ graph } = transitionStatus(graph, ctx, root.id, "active"));
    ({ graph } = transitionStatus(graph, ctx, child.id, "active", {
      requireReady: true,
    }));
    ({ graph } = removeDependency(graph, child.id, other.id));

    const write = buildCommitWrite(graph, ctx);
    expect(write.putTasks).toHaveLength(3);
    expect(write.putDependencies).toBeUndefined();
    expect(write.events).toHaveLength(1);

    const committed = createTaskGraph({
      dependencies: [],
      tasks: [...graph.tasks.values()],
    });
    const patched = applyTaskUpdate(committed, ctx, child.id, {
      expectedUpdatedAt: committed.tasks.get(child.id)?.updatedAt,
      parentId: null,
      status: "completed",
      title: "Done",
    });
    expect(patched.value.parentId).toBeNull();
    expect(patched.value.path).toBe("0003");
    expect(patched.value.depth).toBe(0);
    expect(patched.value.status).toBe("completed");
    expect(patched.value.settledAt).toBe(patched.value.updatedAt);

    const removed = removeTask(
      patched.graph,
      child.id,
      patched.value.updatedAt
    );
    expect(removed.graph.deleted.has(child.id)).toBe(true);
  });
});

describe("SQLite path index", () => {
  const memory = libsqlDatabases("memory");

  test("range query for pathPrefix uses tasks_scope_path index", async () => {
    const database = await memory.open();
    const store = new SqliteTaskStore({ database, scope: "idx" });
    const tasks = new Tasks({ store });
    const [root] = await tasks.create([
      { key: "root", title: "Root" },
      { key: "child", parentId: "root", title: "Child" },
      { parentId: "child", title: "Grand" },
    ]);

    const { sql: querySql, params } = database
      .select({ id: tasksTable.id })
      .from(tasksTable)
      .where(
        and(
          eq(tasksTable.scope, "idx"),
          gte(tasksTable.path, root?.path ?? "0001"),
          lt(tasksTable.path, "0002")
        )
      )
      .toSQL();

    const { $client: client } = database as unknown as {
      readonly $client: Client;
    };
    const plan = await client.execute({
      args: params as InArgs,
      sql: `EXPLAIN QUERY PLAN ${querySql}`,
    });
    const details = plan.rows.map((row) => String(row.detail));
    expect(
      details.some((detail) => detail.includes("USING INDEX tasks_scope_path"))
    ).toBe(true);
  });
});
