import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReentrantCallError } from "@foundry/lib/turns";
import { Tasks } from "@foundry/tasks";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { DatabaseBusyError } from "~/database/busy";
import { TaskStorageError } from "~/database/tasks";
import {
  type CommandMethod,
  type CommandResult,
  DaemonCommandError,
} from "~/process/contract";
import { hostTasks } from "~/workspace/open";
import { runTaskCommand } from "~/workspace/tasks";
import { testEngine } from "./helpers/engine";
import {
  connectMcp,
  refused,
  type ToolResult,
  textOf,
} from "./helpers/mcp-client";

vi.mock("bun", () => ({ plugin: vi.fn() }));

let tick = Date.parse("2026-10-29T00:00:00.000Z");
const clock = () => {
  tick += 1;
  return tick;
};
const MAX_PAGE = 200;

const open: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const close of open.splice(0)) {
    await close();
  }
});

async function connect(tasks = new Tasks({ clock })) {
  const addressed: (string | undefined)[] = [];
  const connected = await connectMcp({
    command: async <K extends CommandMethod>(
      method: K,
      rawInput: unknown
    ): Promise<CommandResult<K>> => {
      const input = rawInput as Record<string, unknown>;
      if (method === "workspaces.resolve") {
        const id = (input.selector as string | undefined) ?? "own";
        return {
          workspace: {
            entry: {
              config: null,
              hosted: true,
              id,
              root: `/${id}`,
              state: "ready" as const,
            },
            kind: "recorded" as const,
            matchedBy: "id" as const,
          },
        } as CommandResult<K>;
      }
      const workspace = input.workspace as string | undefined;
      addressed.push(workspace ?? "own");
      if (method === "tasks.list") {
        const page = await runTaskCommand(tasks, {
          kind: "list",
          query: (input.query as never) ?? {},
        });
        return {
          items: page.items.map((task) => ({
            task,
            workspaceId: workspace ?? "own",
          })),
          ...(page.nextCursor === undefined
            ? {}
            : { nextCursor: page.nextCursor }),
          total: page.total ?? page.items.length,
        } as CommandResult<K>;
      }
      if (method === "tasks.ready") {
        const page = await runTaskCommand(tasks, {
          kind: "ready",
          query: (input.query as never) ?? {},
        });
        return {
          items: page.items.map((task) => ({
            task,
            workspaceId: workspace ?? "own",
          })),
          ...(page.nextCursor === undefined
            ? {}
            : { nextCursor: page.nextCursor }),
          total: page.total ?? page.items.length,
        } as CommandResult<K>;
      }
      if (method === "tasks.get") {
        const id = input.id as string;
        const depth = input.depth as number | undefined;
        if (input.relations) {
          const { dependents, dependsOn, ...task } = await runTaskCommand(
            tasks,
            {
              ...(depth === undefined ? {} : { depth }),
              id,
              kind: "inspect",
            }
          );
          return {
            item: {
              dependents,
              dependsOn,
              task,
              workspaceId: workspace ?? "own",
            },
          } as CommandResult<K>;
        }
        const task = await runTaskCommand(tasks, {
          ...(depth === undefined ? {} : { depth }),
          id,
          kind: "get",
        });
        return {
          item: { task, workspaceId: workspace ?? "own" },
        } as CommandResult<K>;
      }
      if (method === "tasks.create") {
        return {
          tasks: await runTaskCommand(tasks, {
            kind: "create",
            tasks: input.tasks as never,
          }),
        } as CommandResult<K>;
      }
      if (method === "tasks.update") {
        return {
          tasks: await runTaskCommand(tasks, {
            kind: "update",
            updates: input.updates as never,
          }),
        } as CommandResult<K>;
      }
      if (method === "tasks.remove") {
        const expectedRevision = input.expectedRevision as number | undefined;
        return (await runTaskCommand(tasks, {
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
          id: input.id as string,
          kind: "remove",
        })) as CommandResult<K>;
      }
      throw new DaemonCommandError("unknown_command", method);
    },
  });
  open.push(() => connected.close());
  return { addressed, client: connected.client, connected, tasks };
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {}
): Promise<ToolResult> {
  return CallToolResultSchema.parse(
    await client.callTool({ arguments: args, name })
  );
}

const tasksIn = (filter?: Record<string, unknown>, rest = {}) => ({
  resource: "tasks",
  ...(filter === undefined ? {} : { filter }),
  ...rest,
});

const taskShape = z
  .object({
    depth: z.number(),
    id: z.string(),
    path: z.string(),
    title: z.string(),
  })
  .loose();
const batchResult = z.object({
  tasks: z.array(
    taskShape.extend({ revision: z.number(), updatedAt: z.number() })
  ),
});
const page = z.object({
  items: z.array(z.object({ id: z.string(), title: z.string() }).loose()),
  nextCursor: z.number().optional(),
  total: z.number(),
});

it("serves tasks through list, get, create_tasks, update_tasks and remove_task, addressed to this server's workspace by default", async () => {
  const { addressed, client } = await connect();
  const { tools } = await client.listTools();
  const create = tools.find(({ name }) => name === "create_tasks");
  expect(create?.inputSchema.required).toEqual(["tasks"]);
  expect(create?.outputSchema?.type).toBe("object");
  expect(create?.annotations?.readOnlyHint).toBe(false);
  const update = tools.find(({ name }) => name === "update_tasks");
  expect(update?.inputSchema.required).toEqual(["updates"]);
  expect(update?.outputSchema?.type).toBe("object");
  const remove = tools.find(({ name }) => name === "remove_task");
  expect(remove?.inputSchema.required).toEqual(["id"]);
  expect(remove?.outputSchema?.type).toBe("object");
  expect(remove?.annotations?.destructiveHint).toBe(true);
  const list = tools.find(({ name }) => name === "list");
  expect(list?.annotations?.readOnlyHint).toBe(true);
  await call(client, "list", tasksIn(undefined, { workspace: "elsewhere" }));
  await call(client, "create_tasks", {
    tasks: [{ title: "Here" }],
  });
  expect(addressed).toEqual(["elsewhere", "own"]);
});

it("commits, returns, and filters tags over a workspace's own records", async () => {
  const state = await mkdtemp(join(tmpdir(), "marbles-mcp-records-"));
  const engine = testEngine({ dataDir: state });
  open.push(async () => {
    await engine.dispose();
    await rm(state, { force: true, recursive: true });
  });
  const { client, tasks } = await connect(hostTasks(engine));

  const plain = await call(client, "create_tasks", {
    tasks: [{ title: "Plain" }],
  });
  expect(plain.isError, textOf(plain)).not.toBe(true);
  expect(plain.structuredContent).toMatchObject({
    tasks: [{ depth: 0, path: "000001", tags: [], title: "Plain" }],
  });
  const [tagged] = batchResult.parse(
    (
      await call(client, "create_tasks", {
        tasks: [{ tags: ["review", "api", "review"], title: "Tagged" }],
      })
    ).structuredContent
  ).tasks;
  expect(tagged).toMatchObject({ tags: ["review", "api"] });

  const titles = async (filter: Record<string, unknown>) => {
    const result = await call(client, "list", tasksIn(filter));
    expect(result.isError, textOf(result)).not.toBe(true);
    return page.parse(result.structuredContent).items.map(({ title }) => title);
  };
  expect(await titles({ tags: { all: ["review"] } })).toEqual(["Tagged"]);
  expect(
    await titles({ ready: true, tags: { any: ["missing", "api"] } })
  ).toEqual(["Tagged"]);
  expect(await titles({ tags: {} })).toEqual(["Plain", "Tagged"]);

  const retagged = await call(client, "update_tasks", {
    updates: [
      {
        expectedRevision: tagged?.revision,
        id: tagged?.id,
        tags: [],
      },
    ],
  });
  expect(retagged.isError, textOf(retagged)).not.toBe(true);
  const read = await call(client, "get", { id: tagged?.id, resource: "task" });
  expect(read.structuredContent).toMatchObject({ item: { tags: [] } });
  expect(await titles({ tags: { all: ["review"] } })).toEqual([]);
  expect((await tasks.list()).total).toBe(2);
  const other = new Tasks({ store: engine.taskStore });
  expect((await other.get(tagged?.id ?? ""))?.tags).toEqual([]);
});

it("publishes metadata as a JSON object and refuses a __proto__ key in it", async () => {
  const { client, tasks } = await connect();
  const { tools } = await client.listTools();
  const create = tools.find(({ name }) => name === "create_tasks");
  const update = tools.find(({ name }) => name === "update_tasks");
  const typed =
    '"metadata":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"$ref":';
  expect(JSON.stringify(create?.inputSchema).split(typed)).toHaveLength(2);
  expect(JSON.stringify(update?.inputSchema).split(typed)).toHaveLength(2);

  const task = await tasks.create({ metadata: { keep: 1 }, title: "proto" });
  const metadata = JSON.parse('{"x":{"__proto__":1}}');
  const result = await call(client, "update_tasks", {
    updates: [{ id: task.id, metadata }],
  });
  expect(result.isError).toBe(true);
  expect(textOf(result)).toContain('must not define own "__proto__" property');
  expect((await tasks.get(task.id))?.metadata).toEqual({ keep: 1 });
});

it("creates, reads, updates, and removes tasks atomically", async () => {
  const { client, tasks } = await connect();
  const created = await call(client, "create_tasks", {
    tasks: [
      { key: "epic", title: "Epic" },
      { key: "design", parentId: "epic", title: "Design" },
      {
        dependsOn: ["design"],
        key: "build",
        metadata: { size: "m" },
        parentId: "epic",
        title: "Build",
      },
    ],
  });
  expect(created.isError).not.toBe(true);
  const result = batchResult.parse(created.structuredContent);
  expect(JSON.parse(textOf(created))).toEqual(created.structuredContent);
  const [epic, design, build] = result.tasks;
  if (!(epic && design && build)) {
    throw new Error("the batch reported fewer tasks");
  }
  expect(epic.path).toBe("000001");
  expect(design.path).toBe("000001000001");
  expect(build.path).toBe("000001000002");
  expect((await tasks.get(build.id))?.metadata).toEqual({ size: "m" });

  const tree = await call(client, "get", {
    depth: 1,
    id: epic.id,
    resource: "task",
  });
  expect(tree.structuredContent).toMatchObject({
    item: {
      id: epic.id,
      subtasks: [{ id: design.id }, { id: build.id }],
    },
  });
  const roots = page.parse(
    (await call(client, "list", tasksIn({ parentId: null }))).structuredContent
  );
  expect(roots.items.map(({ id }) => id)).toEqual([epic.id]);
  const ready = page.parse(
    (await call(client, "list", tasksIn({ ready: true }))).structuredContent
  );
  expect(ready.items.map(({ id }) => id)).toEqual([epic.id, design.id]);
  expect(
    (
      await call(client, "get", {
        fields: ["dependsOn", "dependents"],
        id: build.id,
        resource: "task",
      })
    ).structuredContent
  ).toEqual({
    item: {
      dependents: [],
      dependsOn: [expect.objectContaining({ id: design.id })],
      id: build.id,
    },
  });

  const done = await call(client, "update_tasks", {
    updates: [
      {
        expectedRevision: design.revision,
        id: design.id,
        status: "completed",
      },
    ],
  });
  expect(done.isError).not.toBe(true);
  const nowReady = page.parse(
    (await call(client, "list", tasksIn({ ready: true }))).structuredContent
  );
  expect(nowReady.items.map(({ id }) => id)).toEqual([epic.id, build.id]);

  const removed = await call(client, "remove_task", {
    expectedRevision: build.revision,
    id: build.id,
  });
  expect(removed.isError).not.toBe(true);
  expect(removed.structuredContent).toEqual({ id: build.id });
  expect(await tasks.get(build.id)).toBeNull();
});

it("refuses a stale token or an invalid batch and leaves the backlog unchanged", async () => {
  const { client, tasks } = await connect();
  const first = await tasks.create({ title: "First" });
  const second = await tasks.create({
    dependsOn: [first.id],
    title: "Second",
  });
  const updated = await tasks.update(first.id, { title: "First, renamed" });
  const before = await tasks.list({ depth: 1 });

  const stale = refused(
    await call(client, "update_tasks", {
      updates: [
        { id: second.id, title: "Lost update" },
        {
          expectedRevision: first.revision,
          id: first.id,
          title: "Overwrite",
        },
      ],
    })
  );
  expect(stale.code).toBe("revision_conflict");
  expect(await tasks.list({ depth: 1 })).toEqual(before);

  const cycle = refused(
    await call(client, "update_tasks", {
      updates: [
        { id: second.id, title: "Never kept" },
        { dependsOn: { add: [second.id] }, id: first.id },
      ],
    })
  );
  expect(cycle.code).toBe("cycle");
  expect(await tasks.list({ depth: 1 })).toEqual(before);

  const missing = refused(
    await call(client, "update_tasks", {
      updates: [{ id: "nope", status: "active" }],
    })
  );
  expect(missing.code).toBe("not_found");
  expect(await tasks.list({ depth: 1 })).toEqual(before);

  const current = await call(client, "update_tasks", {
    updates: [
      {
        expectedRevision: updated.revision,
        id: first.id,
        status: "active",
      },
    ],
  });
  expect(current.isError).not.toBe(true);
});

it("validates input before running anything, and answers refusals with a code", async () => {
  const { client, tasks } = await connect();
  const malformed: [string, Record<string, unknown>][] = [
    ["list", tasksIn({ tags: ["review"] })],
    ["list", tasksIn({ ready: true, tags: { all: [1] } })],
    ["list", tasksIn(undefined, { limit: 0 })],
    ["list", tasksIn(undefined, { cursor: -1 })],
    ["list", tasksIn(undefined, { depth: 1.5 })],
    ["list", { resource: "task" }],
    ["get", { id: "", resource: "task" }],
    ["create_tasks", {}],
    ["create_tasks", { tasks: [] }],
    ["create_tasks", { tasks: [{ title: "" }] }],
    ["update_tasks", {}],
    ["update_tasks", { updates: [] }],
    [
      "update_tasks",
      {
        updates: [
          {
            expectedRevision: "yesterday",
            id: "x",
            status: "open",
          },
        ],
      },
    ],
    ["remove_task", { id: "" }],
  ];
  for (const [name, args] of malformed) {
    const result = await call(client, name, args);
    expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
    expect(textOf(result)).toContain("Input validation error");
  }
  const refusedBefore: [Record<string, unknown>, string, string][] = [
    [tasksIn({ labels: ["review"] }), "invalid_filter", '"labels"'],
    [tasksIn({ tags: { none: ["review"] } }), "invalid_filter", "none"],
    [tasksIn({ status: "done" }), "invalid_filter", "status"],
    [tasksIn({ status: ["open"] }), "invalid_filter", "status"],
    [tasksIn({ ready: false }), "invalid_filter", "only true"],
    [tasksIn({ ready: true, status: "open" }), "invalid_filter", '"status"'],
    [tasksIn({ parentId: null, ready: true }), "invalid_filter", '"parentId"'],
    [tasksIn({ ready: true }, { depth: 1 }), "invalid_argument", "depth"],
    [tasksIn(undefined, { fields: ["owner"] }), "invalid_fields", '"owner"'],
  ];
  for (const [args, code, mentions] of refusedBefore) {
    const answer = refused(await call(client, "list", args));
    expect(answer.code, JSON.stringify(args)).toBe(code);
    expect(answer.message, JSON.stringify(args)).toContain(mentions);
  }
  expect(refused(await call(client, "get", { resource: "task" }))).toEqual({
    code: "invalid_argument",
    message: "get task needs an id: the task's id",
  });
  expect((await tasks.list()).total).toBe(0);

  expect(
    refused(await call(client, "get", { id: "nope", resource: "task" }))
  ).toEqual({
    code: "not_found",
    message: "[tasks] Task nope not found",
  });
  expect(
    refused(
      await call(client, "get", {
        fields: ["dependsOn"],
        id: "nope",
        resource: "task",
      })
    ).code
  ).toBe("not_found");
});

it("pages through the backlog with a bounded limit", async () => {
  const { client, tasks } = await connect();
  await tasks.create(
    Array.from({ length: 100 }, (_, index) => ({
      title: `Task ${index}`,
    }))
  );
  await tasks.create(
    Array.from({ length: 100 }, (_, index) => ({
      title: `More ${index}`,
    }))
  );
  await tasks.create(
    Array.from({ length: 5 }, (_, index) => ({
      title: `More ${index + 100}`,
    }))
  );
  const capped = page.parse(
    (await call(client, "list", tasksIn(undefined, { limit: 10_000 })))
      .structuredContent
  );
  expect(capped.items).toHaveLength(MAX_PAGE);
  expect(capped.total).toBe(205);
  expect(capped.nextCursor).toBe(MAX_PAGE);
  const rest = page.parse(
    (
      await call(
        client,
        "list",
        tasksIn(undefined, { cursor: capped.nextCursor })
      )
    ).structuredContent
  );
  expect(rest.items).toHaveLength(5);
  expect(rest.nextCursor).toBeUndefined();
  const small = page.parse(
    (
      await call(
        client,
        "list",
        tasksIn({ ready: true }, { cursor: 3, limit: 2 })
      )
    ).structuredContent
  );
  expect(small.items.map(({ title }) => title)).toEqual(["Task 3", "Task 4"]);
  expect(small.nextCursor).toBe(5);
});

it("answers a storage refusal or a re-entrant call with a coded tool error carrying its message", async () => {
  const refusals = [
    new ReentrantCallError(
      "SqliteTaskStore was called from inside its own transaction or onCommit hook; use the view passed to the transaction's work, or the transaction passed to onCommit, instead"
    ),
    new TaskStorageError(
      "this change cannot be stored in the Marbles database: SqliteTaskStore cannot store putTasks[0].title"
    ),
    new DatabaseBusyError("the Marbles database is busy"),
  ];
  for (const thrown of refusals) {
    const connected = await connectMcp({
      command: (method) => {
        if (method === "workspaces.resolve") {
          return Promise.resolve({
            workspace: {
              entry: {
                config: null,
                hosted: true,
                id: "own",
                root: "/own",
                state: "ready" as const,
              },
              kind: "recorded" as const,
              matchedBy: "id" as const,
            },
          } as never);
        }
        return Promise.reject(thrown);
      },
    });
    open.push(() => connected.close());
    for (const [name, args] of [
      ["list", tasksIn()],
      ["get", { id: "x", resource: "task" }],
      ["create_tasks", { tasks: [{ title: "x" }] }],
      ["update_tasks", { updates: [{ id: "x", title: "y" }] }],
      ["remove_task", { id: "x" }],
    ] as const) {
      expect(refused(await connected.call(name, args))).toEqual({
        code: "failed",
        message: thrown.message,
      });
    }
  }
});
