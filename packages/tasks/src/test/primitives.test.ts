import type { Client, InArgs, InStatement } from "@libsql/client";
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
import { Tasks } from "../tasks";
import { libsqlDatabases } from "./helpers/sqlite";

const SELECT_FROM_TASKS = /^select\b[\s\S]*\bfrom\s+"?tasks"?\b/i;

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
        return instant;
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

    expect(allocatePath(graph.tasks, null)).toBe("000003");
    expect(allocatePath(graph.tasks, root.id)).toBe("000001000002");

    ({ graph } = patchTaskFields(graph, ctx, child.id, {
      description: "updated",
      metadata: { a: 1 },
      tags: ["x", "x"],
    }));

    ({ graph } = addDependency(graph, child.id, other.id));
    ({ graph } = moveTask(graph, ctx, root.id, other.id));
    expect(graph.tasks.get(root.id)?.path).toBe("000002000001");
    expect(graph.tasks.get(child.id)?.path).toBe("000002000001000001");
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
    expect(write.expectedRevisions).toEqual({
      [root.id]: null,
      [child.id]: null,
      [other.id]: null,
    });

    const committed = createTaskGraph({
      dependencies: [],
      tasks: [...graph.tasks.values()],
    });
    const beforeRevision = committed.tasks.get(child.id)?.revision ?? 0;
    const patched = applyTaskUpdate(committed, ctx, child.id, {
      expectedRevision: beforeRevision,
      parentId: null,
      status: "completed",
      title: "Done",
    });
    expect(patched.value.parentId).toBeNull();
    expect(patched.value.path).toBe("000003");
    expect(patched.value.depth).toBe(0);
    expect(patched.value.status).toBe("completed");
    expect(patched.value.settledAt).toBe(patched.value.updatedAt);
    expect(patched.value.revision).toBe(beforeRevision + 1);

    const removed = removeTask(patched.graph, child.id, patched.value.revision);
    expect(removed.graph.tasks.has(child.id)).toBe(false);
    expect(buildCommitWrite(removed.graph, ctx).deleteTasks).toEqual([
      child.id,
    ]);
  });
});

describe("SQLite path index", () => {
  const memory = libsqlDatabases("memory");

  test("range query emitted by SqliteTaskStore.list({ pathPrefix }) uses tasks_scope_path index", async () => {
    const database = await memory.open();
    const store = new SqliteTaskStore({ database, scope: "idx" });
    const tasks = new Tasks({ store });
    const [root] = await tasks.create([
      { key: "root", title: "Root" },
      { key: "child", parentId: "root", title: "Child" },
      { parentId: "child", title: "Grand" },
    ]);

    const { $client: client } = database as unknown as {
      readonly $client: Client;
    };
    const captured: { readonly args: InArgs; readonly sql: string }[] = [];
    const record = (stmt: InStatement) => {
      const sql = typeof stmt === "string" ? stmt : stmt.sql;
      const args = typeof stmt === "string" ? [] : (stmt.args ?? []);
      if (SELECT_FROM_TASKS.test(sql)) {
        captured.push({ args, sql });
      }
    };
    const originalExecute = client.execute.bind(client);
    const originalTransaction = client.transaction.bind(client);
    client.execute = ((stmt: InStatement) => {
      record(stmt);
      return originalExecute(stmt);
    }) as Client["execute"];
    client.transaction = (async (
      ...txArgs: Parameters<Client["transaction"]>
    ) => {
      const tx = await originalTransaction(...txArgs);
      const txExecute = tx.execute.bind(tx);
      tx.execute = ((stmt: InStatement) => {
        record(stmt);
        return txExecute(stmt);
      }) as typeof tx.execute;
      return tx;
    }) as Client["transaction"];

    try {
      const rows = await store.list({ pathPrefix: root?.path ?? "000001" });
      expect(rows).toHaveLength(3);
    } finally {
      client.execute = originalExecute;
      client.transaction = originalTransaction;
    }

    expect(captured).toHaveLength(1);
    const [query] = captured;
    expect(query).toBeDefined();
    const plan = await client.execute({
      args: query?.args ?? [],
      sql: `EXPLAIN QUERY PLAN ${query?.sql ?? ""}`,
    });
    const details = plan.rows.map((row) => String(row.detail));
    expect(
      details.some((detail) => detail.includes("USING INDEX tasks_scope_path"))
    ).toBe(true);
  });
});
