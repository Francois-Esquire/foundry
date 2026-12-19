import { Tasks } from "@foundry/tasks";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, expect, it } from "vitest";
import type { DaemonCommand } from "~/mcp/resources";
import { createRootsTracker, type RootsCapableServer } from "~/mcp/roots";
import type {
  DispatchInfo,
  RunInfo,
  RunListQuery,
  RunPage,
  WorkspaceConfig,
  WorkspaceSummary,
} from "~/model/connection";
import { NoProcessError, ProcessMismatchError } from "~/process/client";
import {
  type CommandMethod,
  type CommandResult,
  DaemonCommandError,
} from "~/process/contract";
import { RemoteError } from "~/process/protocol";
import { runTaskCommand } from "~/workspace/tasks";
import {
  type Connected,
  connectMcp,
  refused,
  structured,
  textOf,
} from "./helpers/mcp-client";

const TOOL_NAMES = [
  "list",
  "get",
  "enqueue_workflow",
  "dispatch_agent",
  "cancel_run",
  "create_tasks",
  "update_tasks",
  "remove_task",
];

const open: Connected[] = [];

afterEach(async () => {
  for (const connected of open.splice(0)) {
    await connected.close();
  }
});

const SUMMARIES: WorkspaceSummary[] = [
  {
    config: "/own/marbles.ts",
    id: "own",
    pid: 7,
    root: "/own",
    state: "ready",
  },
  { config: null, id: "idle", root: "/idle", state: "stopped" },
  {
    config: "/boot/marbles.ts",
    error: "still loading",
    id: "boot",
    root: "/boot",
    state: "starting",
  },
];

const CONFIG: WorkspaceConfig = {
  agents: [{ id: "helper", model: "m", provider: "p" }],
  definitions: [
    {
      description: "Greets",
      input: { fields: [] },
      inputSchema: { type: "object" },
      kind: "workflow",
      name: "greeting",
      origin: "/own/marbles.ts:3",
    },
    { input: { fields: [] }, kind: "step", name: "greet" },
    { input: { fields: [] }, kind: "step", name: "tidy" },
  ],
  monitors: [
    {
      failure: {
        count: 2,
        error: "HTTP 503 from https://example.test",
        since: "2026-09-10T01:15:00.000Z",
        stage: "poll",
      },
      key: "health",
      label: "https://example.test",
      source: { kind: "http", url: "https://example.test" },
      trigger: { kind: "interval", ms: 60_000 },
    },
  ],
  observers: [{ name: "triage", source: "tasks" }],
  root: "/own",
  schedules: [],
  source: "/own/marbles.ts",
};

const RUNS: (RunPage["items"][number] & { readonly workspaceId: string })[] = [
  {
    id: "rn-3",
    kind: "agent",
    name: "helper",
    queuedAt: "2026-01-03T00:00:00.000Z",
    session: { id: "s1", instance: "i1" } as never,
    status: "running",
    workspaceId: "own",
  },
  {
    endedAt: "2026-01-02T00:00:02.000Z",
    id: "rn-2",
    kind: "workflow",
    name: "greeting",
    queuedAt: "2026-01-02T00:00:00.000Z",
    startedAt: "2026-01-02T00:00:01.000Z",
    status: "completed",
    workspaceId: "own",
  },
];

const RUN: RunInfo = {
  endedAt: "2026-01-02T00:00:02.000Z",
  kind: "workflow",
  name: "greeting",
  output: { greeting: "Hello" },
  queuedAt: "2026-01-02T00:00:00.000Z",
  runId: "rn-2",
  startedAt: "2026-01-02T00:00:01.000Z",
  status: "completed",
};

const SESSION_ITEM: CommandResult<"sessions.get">["item"] = {
  messages: 4,
  session: {
    createdAt: 1000,
    id: "sess-1",
    status: "active",
    title: "Refactor",
    updatedAt: 2000,
  } as never,
  summarized: true,
  workspaceId: "own",
};

const ARTIFACT_ITEM: CommandResult<"artifacts.get">["item"] = {
  artifact: {
    archivedAt: null,
    contentId: "cid-1",
    createdAt: 1000,
    id: "art-1",
    metadata: { author: "ada" },
    name: "report.md",
    publishedAt: 1500,
    status: "published",
    type: "document",
    updatedAt: 2000,
  } as never,
  workspaceId: "own",
};

const ARTIFACT_FILES: CommandResult<"artifacts.get">["files"] = [
  { path: "report.md" },
];

const SANDBOX_ITEM: CommandResult<"sandboxes.get">["item"] = {
  sandbox: {
    createdAt: 1000,
    holder: "rn-3",
    id: "sbx-1",
    nativeId: "docker-123",
    spec: "node:22",
    status: "running",
    updatedAt: 2000,
  },
  workspaceId: "own",
};

type PartialHandlers = {
  [K in CommandMethod]?: (
    input: unknown
  ) => Promise<CommandResult<K>> | CommandResult<K>;
};

interface Recorded {
  readonly calls: unknown[][];
  readonly connected: Connected;
  readonly tasks: Tasks;
}

async function serve(
  overrides: PartialHandlers = {},
  hostedIds: readonly string[] = ["own", "boot"]
): Promise<Recorded> {
  const calls: unknown[][] = [];
  let now = Date.parse("2026-10-29T00:00:00Z");
  const tasks = new Tasks({
    clock: () => {
      now += 1;
      return now;
    },
  });
  const queued = new Map<string, DispatchInfo>();

  const command: DaemonCommand = async <K extends CommandMethod>(
    method: K,
    rawInput: unknown
  ): Promise<CommandResult<K>> => {
    calls.push([method, rawInput]);
    const custom = overrides[method];
    if (custom !== undefined) {
      return await custom(rawInput);
    }
    const input = rawInput as Record<string, unknown>;
    switch (method) {
      case "workspaces.resolve": {
        const selector = (input.selector as string | undefined) ?? "own";
        const found = SUMMARIES.find(
          (entry) => entry.id === selector || entry.root === selector
        );
        if (found === undefined) {
          throw new DaemonCommandError(
            "not_found",
            `No workspace "${selector}".`
          );
        }
        return {
          workspace: {
            entry: {
              config: found.config,
              hosted: hostedIds.includes(found.id),
              id: found.id,
              root: found.root,
              state: found.state,
            },
            kind: "recorded",
            matchedBy: "id",
          },
        } as CommandResult<K>;
      }
      case "workspaces.list": {
        const cursor = (input.cursor as number | undefined) ?? 0;
        const limit = input.limit as number | undefined;
        const end = limit === undefined ? SUMMARIES.length : cursor + limit;
        return {
          items: SUMMARIES.slice(cursor, end),
          ...(end < SUMMARIES.length ? { nextCursor: end } : {}),
          total: SUMMARIES.length,
        } as CommandResult<K>;
      }
      case "workspaces.get": {
        const id = input.id as string;
        const found = SUMMARIES.find((entry) => entry.id === id);
        if (found === undefined) {
          throw new DaemonCommandError(
            "not_found",
            `no workspace "${id}" is known`
          );
        }
        return { item: found } as CommandResult<K>;
      }
      case "workspaces.describe": {
        const id = input.id as string;
        if (!hostedIds.includes(id)) {
          const found = SUMMARIES.find((entry) => entry.id === id);
          throw new DaemonCommandError(
            "not_hosted",
            `no workspace "${id}" is hosted`,
            { hint: `Run \`marbles start\` in ${found?.root ?? id}.` }
          );
        }
        if (id === "boot") {
          throw new DaemonCommandError(
            "not_ready",
            "workspace boot is starting; retry once ready"
          );
        }
        return CONFIG as CommandResult<K>;
      }
      case "tasks.list": {
        const workspaceId = (input.workspace as string | undefined) ?? "own";
        const page = await tasks.list(input.query as never);
        return {
          items: page.items.map((task) => ({ task, workspaceId })),
          ...(page.nextCursor === undefined
            ? {}
            : { nextCursor: page.nextCursor }),
          total: page.total ?? page.items.length,
        } as CommandResult<K>;
      }
      case "tasks.ready": {
        const workspaceId = (input.workspace as string | undefined) ?? "own";
        const page = await tasks.ready(input.query as never);
        return {
          items: page.items.map((task) => ({ task, workspaceId })),
          ...(page.nextCursor === undefined
            ? {}
            : { nextCursor: page.nextCursor }),
          total: page.total ?? page.items.length,
        } as CommandResult<K>;
      }
      case "tasks.get": {
        const id = input.id as string;
        const depth = input.depth as number | undefined;
        const workspaceId = (input.workspace as string | undefined) ?? "own";
        const depthOpts = depth === undefined ? {} : { depth };
        const found = input.relations
          ? await tasks.getWithRelations(id, depthOpts)
          : await tasks.get(id, depthOpts);
        if (found === null) {
          throw new DaemonCommandError("not_found", `Task "${id}" not found`);
        }
        const { dependents, dependsOn, ...task } = found as typeof found & {
          dependents?: unknown[];
          dependsOn?: unknown[];
        };
        return {
          item: {
            ...(dependents === undefined ? {} : { dependents }),
            ...(dependsOn === undefined ? {} : { dependsOn }),
            task,
            workspaceId,
          },
        } as CommandResult<K>;
      }
      case "tasks.create":
        return {
          tasks: await runTaskCommand(tasks, {
            kind: "create",
            tasks: input.tasks as never,
          }),
        } as CommandResult<K>;
      case "tasks.update":
        return {
          tasks: await runTaskCommand(tasks, {
            kind: "update",
            updates: input.updates as never,
          }),
        } as CommandResult<K>;
      case "tasks.remove": {
        const id = input.id as string;
        const expectedRevision = input.expectedRevision as number | undefined;
        return (await runTaskCommand(tasks, {
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
          id,
          kind: "remove",
        })) as CommandResult<K>;
      }
      case "runs.list":
        return {
          items: RUNS,
          total: RUNS.length,
        } as CommandResult<K>;
      case "runs.get": {
        const id = input.id as string;
        if (id !== RUN.runId) {
          throw new DaemonCommandError("not_found", `Run "${id}" not found`);
        }
        return {
          item: { ...RUN, workspaceId: "own" },
        } as CommandResult<K>;
      }
      case "runs.dispatchWorkflow": {
        const name = input.name as string;
        const key =
          (input.key as string | undefined) ?? `fresh-${calls.length}`;
        const known = queued.get(key) ?? {
          kind: "workflow" as const,
          name,
          runId: `rn-${key}`,
          status: "queued" as const,
        };
        queued.set(key, known);
        return known as CommandResult<K>;
      }
      case "runs.dispatchAgent":
        return {
          kind: "agent" as const,
          name: "helper",
          runId: "rn-agent",
          session: { id: "s9", instance: "i9" } as never,
          status: "queued" as const,
        } as CommandResult<K>;
      case "runs.cancel":
        return {
          ...RUN,
          runId: input.runId as string,
          status: "cancelled" as const,
        } as CommandResult<K>;
      case "sessions.list":
        return { items: [SESSION_ITEM], total: 1 } as CommandResult<K>;
      case "sessions.get": {
        const id = input.id as string;
        if (id !== SESSION_ITEM.session.id) {
          throw new DaemonCommandError(
            "not_found",
            `Session "${id}" not found`
          );
        }
        return { item: SESSION_ITEM } as CommandResult<K>;
      }
      case "artifacts.list":
        return { items: [ARTIFACT_ITEM], total: 1 } as CommandResult<K>;
      case "artifacts.get": {
        const id = input.id as string;
        if (id !== ARTIFACT_ITEM.artifact.id) {
          throw new DaemonCommandError(
            "not_found",
            `Artifact "${id}" not found`
          );
        }
        const blobs = (input.include as string[] | undefined)?.includes(
          "blobs"
        );
        return {
          files: blobs
            ? ARTIFACT_FILES.map((file) => ({ ...file, blob: "blob-1" }))
            : ARTIFACT_FILES,
          item: ARTIFACT_ITEM,
        } as CommandResult<K>;
      }
      case "sandboxes.list":
        return { items: [SANDBOX_ITEM], total: 1 } as CommandResult<K>;
      case "sandboxes.get": {
        const id = input.id as string;
        if (id !== SANDBOX_ITEM.sandbox.id) {
          throw new DaemonCommandError(
            "not_found",
            `Sandbox "${id}" not found`
          );
        }
        return { item: SANDBOX_ITEM } as CommandResult<K>;
      }
      default:
        throw new DaemonCommandError(
          "unknown_command",
          `unhandled method ${method}`
        );
    }
  };

  const connected = await connectMcp({ command, cwd: "/own" });
  open.push(connected);
  return { calls, connected, tasks };
}

it("advertises eight tools with all seven resources on list and get", async () => {
  const { connected } = await serve();
  const { tools } = await connected.client.listTools();
  expect(tools.map(({ name }) => name)).toEqual(TOOL_NAMES);
  for (const tool of tools) {
    expect(tool.inputSchema.type, tool.name).toBe("object");
    expect(
      Object.keys(tool.inputSchema.properties ?? {}).length,
      tool.name
    ).toBeGreaterThan(0);
    expect(tool.inputSchema.properties, tool.name).toHaveProperty(
      tool.name === "list" || tool.name === "get" ? "resource" : "workspace"
    );
  }
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const list = byName.get("list");
  expect(list?.annotations?.readOnlyHint).toBe(true);
  expect(byName.get("get")?.annotations?.readOnlyHint).toBe(true);
  expect(Object.keys(list?.inputSchema.properties ?? {}).sort()).toEqual([
    "cursor",
    "depth",
    "fields",
    "filter",
    "limit",
    "resource",
    "workspace",
  ]);
  expect(list?.inputSchema.required).toEqual(["resource"]);
  expect(list?.inputSchema.properties?.resource).toMatchObject({
    enum: [
      "workspaces",
      "definitions",
      "tasks",
      "runs",
      "sessions",
      "artifacts",
      "sandboxes",
    ],
  });
  const get = byName.get("get");
  expect(Object.keys(get?.inputSchema.properties ?? {}).sort()).toEqual([
    "depth",
    "fields",
    "id",
    "include",
    "resource",
    "workspace",
  ]);
  expect(get?.inputSchema.properties?.resource).toMatchObject({
    enum: [
      "workspace",
      "definition",
      "task",
      "run",
      "session",
      "artifact",
      "sandbox",
    ],
  });
  for (const name of [
    "list",
    "get",
    "create_tasks",
    "update_tasks",
    "remove_task",
  ]) {
    expect(byName.get(name)?.outputSchema?.type, name).toBe("object");
  }
});

it("lists workspaces with source for config, default fields, projection and pages", async () => {
  const { connected } = await serve();
  expect(
    structured(await connected.call("list", { resource: "workspaces" }))
  ).toEqual({
    items: [
      { id: "own", root: "/own", source: "/own/marbles.ts", state: "ready" },
      { id: "idle", root: "/idle", source: null, state: "stopped" },
      {
        error: "still loading",
        id: "boot",
        root: "/boot",
        source: "/boot/marbles.ts",
        state: "starting",
      },
    ],
    total: 3,
  });
  expect(
    structured(
      await connected.call("list", {
        fields: ["pid"],
        limit: 2,
        resource: "workspaces",
      })
    )
  ).toEqual({
    items: [{ id: "own", pid: 7 }, { id: "idle" }],
    nextCursor: 2,
    total: 3,
  });
  expect(
    structured(
      await connected.call("list", {
        cursor: 2,
        fields: ["state"],
        resource: "workspaces",
      })
    )
  ).toEqual({ items: [{ id: "boot", state: "starting" }], total: 3 });
  for (const [args, code, mentions] of [
    [{ workspace: "own" }, "invalid_argument", "takes no workspace"],
    [{ depth: 1 }, "invalid_argument", "takes no depth"],
    [{ filter: { name: "own" } }, "invalid_filter", "takes no filter"],
    [{ fields: ["config"] }, "invalid_fields", '"config"'],
  ] as const) {
    const answer = refused(
      await connected.call("list", { resource: "workspaces", ...args })
    );
    expect(answer.code, JSON.stringify(args)).toBe(code);
    expect(answer.message).toContain(mentions);
  }
  const fields = refused(
    await connected.call("list", {
      fields: ["config"],
      resource: "workspaces",
    })
  );
  expect(fields.message).toContain(
    '"id", "root", "source", "state", "error", "pid", "warnings"'
  );
});

it("surfaces workspace warnings in list and get when present and omits them when empty", async () => {
  const { connected } = await serve({
    "workspaces.get": (input) => ({
      item:
        (input as { readonly id?: string }).id === "own"
          ? {
              config: "/own/marbles.ts",
              id: "own",
              pid: 7,
              root: "/own",
              state: "ready",
              warnings: ["no_providers_configured"],
            }
          : {
              config: null,
              id: "idle",
              root: "/idle",
              state: "stopped",
              warnings: [],
            },
    }),
    "workspaces.list": () => ({
      items: [
        {
          config: "/own/marbles.ts",
          id: "own",
          pid: 7,
          root: "/own",
          state: "ready",
          warnings: ["no_providers_configured"],
        },
        {
          config: null,
          id: "idle",
          root: "/idle",
          state: "stopped",
          warnings: [],
        },
      ],
      total: 2,
    }),
  });

  expect(
    structured(await connected.call("list", { resource: "workspaces" })),
    "list includes warnings when non-empty and omits when empty"
  ).toEqual({
    items: [
      {
        id: "own",
        root: "/own",
        source: "/own/marbles.ts",
        state: "ready",
        warnings: ["no_providers_configured"],
      },
      { id: "idle", root: "/idle", source: null, state: "stopped" },
    ],
    total: 2,
  });

  expect(
    structured(
      await connected.call("get", {
        fields: ["warnings"],
        id: "own",
        resource: "workspace",
      })
    ),
    "get supports selecting warnings field"
  ).toEqual({
    item: {
      id: "own",
      warnings: ["no_providers_configured"],
    },
  });

  expect(
    structured(
      await connected.call("get", {
        id: "idle",
        resource: "workspace",
      })
    ),
    "get omits empty warnings"
  ).toEqual({
    item: {
      id: "idle",
      root: "/idle",
      source: null,
      state: "stopped",
    },
  });
});

it("lists definitions from the hosted workspace, filtered by kind and name, keeping name", async () => {
  const { connected } = await serve();
  expect(
    structured(await connected.call("list", { resource: "definitions" }))
  ).toEqual({
    items: [
      { description: "Greets", kind: "workflow", name: "greeting" },
      { kind: "step", name: "greet" },
      { kind: "step", name: "tidy" },
    ],
    total: 3,
  });
  expect(
    structured(
      await connected.call("list", {
        fields: ["inputSchema", "origin"],
        filter: { kind: "workflow" },
        resource: "definitions",
      })
    )
  ).toEqual({
    items: [
      {
        inputSchema: { type: "object" },
        name: "greeting",
        origin: "/own/marbles.ts:3",
      },
    ],
    total: 1,
  });
  expect(
    structured(
      await connected.call("list", {
        fields: ["kind"],
        filter: { kind: "step" },
        limit: 1,
        resource: "definitions",
      })
    )
  ).toEqual({
    items: [{ kind: "step", name: "greet" }],
    nextCursor: 1,
    total: 2,
  });
  const wrongKey = refused(
    await connected.call("list", {
      filter: { status: "queued" },
      resource: "definitions",
    })
  );
  expect(wrongKey).toEqual({
    code: "invalid_filter",
    message: 'list definitions takes filter keys "kind", "name"; got "status"',
  });
  expect(
    refused(
      await connected.call("list", {
        resource: "definitions",
        workspace: "boot",
      })
    ).code
  ).toBe("not_ready");
  const unhosted = refused(
    await connected.call("list", {
      resource: "definitions",
      workspace: "idle",
    })
  );
  expect(unhosted.code).toBe("not_hosted");
  expect(unhosted.hint).toContain("/idle");
});

it("lists tasks with updatedAt by default and projects nested subtasks", async () => {
  const { calls, connected, tasks } = await serve();
  const epic = await tasks.create({ tags: ["big"], title: "Epic" });
  const child = await tasks.create({
    description: "inner",
    parentId: epic.id,
    title: "Child",
  });
  const refreshedEpic = await tasks.get(epic.id);
  const listed = structured(
    await connected.call("list", { resource: "tasks" })
  );
  expect(listed).toEqual({
    items: [
      {
        id: epic.id,
        parentId: null,
        revision: refreshedEpic?.revision,
        status: "open",
        tags: ["big"],
        title: "Epic",
        updatedAt: refreshedEpic?.updatedAt,
      },
      {
        id: child.id,
        parentId: epic.id,
        revision: child.revision,
        status: "open",
        tags: [],
        title: "Child",
        updatedAt: child.updatedAt,
      },
    ],
    total: 2,
  });
  expect(
    structured(
      await connected.call("list", {
        depth: 1,
        fields: ["title", "description"],
        filter: { parentId: null },
        resource: "tasks",
      })
    )
  ).toEqual({
    items: [
      {
        description: null,
        id: epic.id,
        subtasks: [{ description: "inner", id: child.id, title: "Child" }],
        title: "Epic",
      },
    ],
    total: 1,
  });
  expect(
    structured(
      await connected.call("list", {
        fields: ["title"],
        filter: { ready: true, tags: { any: ["big"] } },
        resource: "tasks",
      })
    )
  ).toEqual({ items: [{ id: epic.id, title: "Epic" }], total: 1 });
  expect(
    calls
      .filter(([method]) => method === "tasks.list" || method === "tasks.ready")
      .map(([m]) => m)
  ).toEqual(["tasks.list", "tasks.list", "tasks.ready"]);
});

it("lists runs, sessions, artifacts, and sandboxes with projection and ID-first get", async () => {
  const { calls, connected } = await serve();
  expect(
    structured(await connected.call("list", { resource: "runs" }))
  ).toEqual({
    items: [
      {
        id: "rn-3",
        kind: "agent",
        name: "helper",
        queuedAt: "2026-01-03T00:00:00.000Z",
        status: "running",
      },
      {
        id: "rn-2",
        kind: "workflow",
        name: "greeting",
        queuedAt: "2026-01-02T00:00:00.000Z",
        status: "completed",
      },
    ],
    total: 2,
  });
  await connected.call("list", {
    cursor: 1,
    fields: ["session", "endedAt"],
    filter: { kind: "agent", name: "helper", status: "completed" },
    limit: 5,
    resource: "runs",
  });
  expect(
    calls.find(
      ([method, input]) =>
        method === "runs.list" &&
        (input as { query?: RunListQuery }).query?.cursor === 1
    )?.[1]
  ).toEqual({
    query: {
      cursor: 1,
      kind: "agent",
      limit: 5,
      name: "helper",
      status: ["completed"],
    },
    workspace: "own",
  });

  expect(
    structured(await connected.call("list", { resource: "sessions" }))
  ).toEqual({
    items: [
      {
        id: "sess-1",
        messages: 4,
        status: "active",
        title: "Refactor",
        updatedAt: 2000,
      },
    ],
    total: 1,
  });
  expect(
    structured(await connected.call("list", { resource: "artifacts" }))
  ).toEqual({
    items: [
      {
        id: "art-1",
        name: "report.md",
        status: "published",
        type: "document",
        updatedAt: 2000,
      },
    ],
    total: 1,
  });
  expect(
    structured(await connected.call("list", { resource: "sandboxes" }))
  ).toEqual({
    items: [
      {
        holder: "rn-3",
        id: "sbx-1",
        status: "running",
        updatedAt: 2000,
      },
    ],
    total: 1,
  });

  calls.length = 0;
  expect(
    structured(
      await connected.call("get", { id: "sess-1", resource: "session" })
    )
  ).toEqual({
    item: {
      createdAt: 1000,
      id: "sess-1",
      messages: 4,
      status: "active",
      summarized: true,
      title: "Refactor",
      updatedAt: 2000,
      workspaceId: "own",
    },
  });
  expect(
    structured(
      await connected.call("get", { id: "art-1", resource: "artifact" })
    )
  ).toEqual({
    item: {
      archivedAt: null,
      contentId: "cid-1",
      createdAt: 1000,
      files: ARTIFACT_FILES,
      id: "art-1",
      metadata: { author: "ada" },
      name: "report.md",
      publishedAt: 1500,
      status: "published",
      type: "document",
      updatedAt: 2000,
      workspaceId: "own",
    },
  });
  expect(
    structured(
      await connected.call("get", {
        fields: ["files"],
        id: "art-1",
        include: ["blobs"],
        resource: "artifact",
      })
    ),
    "include blobs adds each file's blob"
  ).toEqual({
    item: { files: [{ blob: "blob-1", path: "report.md" }], id: "art-1" },
  });
  expect(
    refused(
      await connected.call("get", {
        id: "rn-2",
        include: ["blobs"],
        resource: "run",
      })
    )
  ).toMatchObject({
    code: "invalid_argument",
    message: expect.stringContaining("takes no include"),
  });
  expect(
    (
      await connected.call("get", {
        id: "art-1",
        include: ["bytes"],
        resource: "artifact",
      })
    ).isError,
    "an unknown include value"
  ).toBe(true);
  expect(
    structured(
      await connected.call("get", { id: "sbx-1", resource: "sandbox" })
    )
  ).toEqual({
    item: {
      createdAt: 1000,
      holder: "rn-3",
      id: "sbx-1",
      nativeId: "docker-123",
      spec: "node:22",
      status: "running",
      updatedAt: 2000,
      workspaceId: "own",
    },
  });
  expect(
    structured(await connected.call("get", { id: "rn-2", resource: "run" }))
  ).toEqual({
    item: {
      endedAt: RUN.endedAt,
      id: "rn-2",
      kind: "workflow",
      name: "greeting",
      output: { greeting: "Hello" },
      queuedAt: RUN.queuedAt,
      startedAt: RUN.startedAt,
      status: "completed",
    },
  });
  expect(calls.filter(([method]) => method === "workspaces.resolve")).toEqual(
    []
  );
});

it("gets workspace summary and config, handling unhosted and unexpected describe errors", async () => {
  const { calls, connected } = await serve();
  expect(
    structured(await connected.call("get", { resource: "workspace" }))
  ).toEqual({
    item: {
      agents: CONFIG.agents,
      definitions: CONFIG.definitions,
      id: "own",
      monitors: CONFIG.monitors,
      observers: CONFIG.observers,
      pid: 7,
      root: "/own",
      schedules: [],
      source: "/own/marbles.ts",
      state: "ready",
    },
  });
  calls.length = 0;
  expect(
    structured(
      await connected.call("get", { id: "idle", resource: "workspace" })
    )
  ).toEqual({
    item: { id: "idle", root: "/idle", source: null, state: "stopped" },
  });
  expect(calls.filter(([method]) => method === "workspaces.resolve")).toEqual(
    []
  );
  expect(
    structured(
      await connected.call("get", { id: "/idle", resource: "workspace" })
    )
  ).toEqual({
    item: { id: "idle", root: "/idle", source: null, state: "stopped" },
  });
  expect(
    calls.filter(([method]) => method === "workspaces.resolve")
  ).toHaveLength(1);
  expect(
    refused(
      await connected.call("get", {
        fields: ["definitions"],
        id: "boot",
        resource: "workspace",
      })
    ).code
  ).toBe("not_ready");
  expect(
    refused(
      await connected.call("get", {
        fields: ["schedules"],
        id: "idle",
        resource: "workspace",
      })
    ).code
  ).toBe("not_hosted");

  const unregistered = await serve({
    "workspaces.resolve": () => ({
      workspace: {
        config: "/unregistered/.foundry/marbles",
        id: "deadbeef1234",
        kind: "discovered",
        matchedBy: "path",
        root: "/unregistered",
      },
    }),
  });
  expect(
    refused(
      await unregistered.connected.call("get", {
        id: "/unregistered",
        resource: "workspace",
      })
    )
  ).toEqual({
    code: "not_found",
    hint: "Run `marbles start` in /unregistered.",
    message: 'workspace at "/unregistered" is not registered',
  });

  const broken = await serve({
    "workspaces.describe": () =>
      Promise.reject(new Error("connection closed unexpectedly")),
  });
  expect(
    refused(await broken.connected.call("get", { resource: "workspace" }))
  ).toEqual({
    code: "failed",
    message: "connection closed unexpectedly",
  });
});

it("gets a task with opt-in dependencies and executes workflow/agent/task mutations", async () => {
  const { calls, connected, tasks } = await serve();
  const first = await tasks.create({ title: "First" });
  const second = await tasks.create({
    dependsOn: [first.id],
    parentId: first.id,
    title: "Second",
  });
  const plain = structured(
    await connected.call("get", { id: first.id, resource: "task" })
  ).item as Record<string, unknown>;
  expect(Object.keys(plain).sort()).toEqual([
    "createdAt",
    "depth",
    "description",
    "id",
    "metadata",
    "parentId",
    "path",
    "revision",
    "settledAt",
    "status",
    "tags",
    "title",
    "updatedAt",
  ]);
  const related = structured(
    await connected.call("get", {
      fields: ["dependsOn", "dependents"],
      id: second.id,
      resource: "task",
    })
  );
  expect(related).toEqual({
    item: {
      dependents: [],
      dependsOn: [expect.objectContaining({ id: first.id })],
      id: second.id,
    },
  });

  const firstRun = structured(
    await connected.call("enqueue_workflow", {
      input: { name: "Ada" },
      key: "k1",
      name: "greeting",
    })
  );
  expect(firstRun).toEqual({
    id: "rn-k1",
    kind: "workflow",
    name: "greeting",
    status: "queued",
  });
  expect(
    structured(
      await connected.call("dispatch_agent", { agent: "helper", prompt: "Hi" })
    )
  ).toEqual({
    id: "rn-agent",
    kind: "agent",
    name: "helper",
    session: { id: "s9", instance: "i9" },
    status: "queued",
  });
  expect(
    structured(await connected.call("cancel_run", { id: "rn-2" }))
  ).toMatchObject({ id: "rn-2", status: "cancelled" });
  expect(calls).toContainEqual([
    "runs.cancel",
    { runId: "rn-2", workspace: "own" },
  ]);
  expect(
    textOf(
      await connected.call("enqueue_workflow", { key: "   ", name: "greeting" })
    )
  ).toContain("Input validation error");
});

it("passes through daemon_not_running, mismatch, RemoteError, and DaemonCommandError with hint and candidates", async () => {
  const noDaemon = await connectMcp({
    connect: () =>
      Promise.reject(new NoProcessError("no Marbles process runs for /state")),
  });
  open.push(noDaemon);
  expect(
    refused(await noDaemon.call("list", { resource: "workspaces" }))
  ).toEqual({
    code: "daemon_not_running",
    hint: "Run `marbles start` in the workspace root.",
    message: "no Marbles process runs for /state",
  });

  const outdated = await connectMcp({
    connect: () =>
      Promise.reject(
        new ProcessMismatchError("daemon runs version 0.1.0", "daemon_outdated")
      ),
  });
  open.push(outdated);
  expect(
    refused(await outdated.call("list", { resource: "workspaces" }))
  ).toEqual({
    code: "daemon_outdated",
    message: "daemon runs version 0.1.0",
  });

  const storeMismatch = await connectMcp({
    connect: () =>
      Promise.reject(
        new ProcessMismatchError("different artifact store", "store_mismatch")
      ),
  });
  open.push(storeMismatch);
  expect(
    refused(await storeMismatch.call("list", { resource: "workspaces" }))
  ).toEqual({
    code: "store_mismatch",
    message: "different artifact store",
  });

  const ambiguous = await connectMcp({
    command: () =>
      Promise.reject(
        new RemoteError({
          candidates: [
            { id: "ws-a", root: "/a" },
            { id: "ws-b", root: "/b" },
          ],
          code: "ambiguous_workspace",
          hint: "Pass an explicit workspace ID.",
          message: "Multiple workspaces matched.",
        })
      ),
  });
  open.push(ambiguous);
  expect(refused(await ambiguous.call("list", { resource: "tasks" }))).toEqual({
    candidates: [
      { id: "ws-a", root: "/a" },
      { id: "ws-b", root: "/b" },
    ],
    code: "ambiguous_workspace",
    hint: "Pass an explicit workspace ID.",
    message: "Multiple workspaces matched.",
  });
});

it("tracks MCP roots generations: caches, invalidates in-flight on roots/list_changed, and keeps failures retryable", async () => {
  const tracker = createRootsTracker({ timeoutMs: 50 });

  const noCaps: RootsCapableServer = {
    getClientCapabilities: () => ({}),
    listRoots: () => Promise.reject(new Error("should not call")),
  };
  expect(await tracker.read(noCaps)).toBeUndefined();

  let listCount = 0;
  let resolveFirst: ((value: { roots: { uri: string }[] }) => void) | undefined;
  const mockServer: RootsCapableServer = {
    getClientCapabilities: () => ({ roots: { listChanged: true } }),
    listRoots: () => {
      listCount += 1;
      if (listCount === 1) {
        return new Promise((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({ roots: [{ uri: "file:///fresh" }] });
    },
  };
  const p1 = tracker.read(mockServer);
  const p2 = tracker.read(mockServer);
  expect(listCount).toBe(1);
  tracker.invalidate();
  resolveFirst?.({ roots: [{ uri: "file:///stale" }] });
  const [r1, r2] = await Promise.all([p1, p2]);
  expect(r1).toEqual(["file:///fresh"]);
  expect(r2).toEqual(["file:///fresh"]);
  expect(listCount).toBe(2);
  expect(await tracker.read(mockServer)).toEqual(["file:///fresh"]);
  expect(listCount).toBe(2);

  const retryTracker = createRootsTracker({ timeoutMs: 30 });
  let attempts = 0;
  const flakyServer: RootsCapableServer = {
    getClientCapabilities: () => ({ roots: {} }),
    listRoots: () => {
      attempts += 1;
      if (attempts === 1) {
        return new Promise(() => undefined);
      }
      return Promise.resolve({ roots: [] });
    },
  };
  await expect(retryTracker.read(flakyServer)).rejects.toMatchObject({
    code: "not_ready",
  });
  expect(await retryTracker.read(flakyServer)).toEqual([]);
  expect(attempts).toBe(2);

  const resolvedRoots: unknown[] = [];
  let currentRoots = [{ uri: "file:///ws-one" }];
  const connected = await connectMcp({
    clientCapabilities: { capabilities: { roots: { listChanged: true } } },
    command: (method, input) => {
      if (method === "workspaces.resolve") {
        resolvedRoots.push((input as { roots?: unknown }).roots);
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
            matchedBy: "roots" as const,
          },
        } as never);
      }
      if (method === "sessions.list") {
        return Promise.resolve({ items: [], total: 0 } as never);
      }
      return Promise.reject(new DaemonCommandError("failed", method));
    },
    cwd: "/fallback",
  });
  open.push(connected);
  connected.client.setRequestHandler(ListRootsRequestSchema, () => ({
    roots: currentRoots,
  }));
  await connected.call("list", { resource: "sessions" });
  currentRoots = [{ uri: "file:///ws-two" }];
  await connected.client.sendRootsListChanged();
  await connected.call("list", { resource: "sessions" });
  expect(resolvedRoots).toEqual([["file:///ws-one"], ["file:///ws-two"]]);

  const churnTracker = createRootsTracker({ timeoutMs: 50 });
  let churnCalls = 0;
  const churningServer: RootsCapableServer = {
    getClientCapabilities: () => ({ roots: { listChanged: true } }),
    listRoots: () => {
      churnCalls += 1;
      churnTracker.invalidate();
      return Promise.resolve({ roots: [{ uri: "file:///churn" }] });
    },
  };
  await expect(churnTracker.read(churningServer)).rejects.toMatchObject({
    code: "not_ready",
  });
  expect(churnCalls).toBe(4);
});
