import {
  isHostingUnavailable,
  isNotFoundError,
  ToolRefusal,
} from "~/mcp/errors";
import {
  type GetInput,
  type GetRequest,
  type Item,
  type ListInput,
  type ListRequest,
  narrowGet,
  narrowList,
  type PageQuery,
  pickFields,
} from "~/mcp/resource-specs";
import type { RootsTracker } from "~/mcp/roots";
import type {
  RunInfo,
  WorkspaceConfig,
  WorkspaceSummary,
} from "~/model/connection";
import type { CommandResult } from "~/process/contract";
import type { ArtifactInclude } from "~/process/contract-schemas";
import { type DaemonCommand, resolveClientWorkspace } from "~/process/scope";

export type { DaemonCommand } from "~/process/scope";

interface DaemonSession {
  close(): void;
  command: DaemonCommand;
}

export interface McpServerOptions {
  connect(): Promise<DaemonSession>;
  readonly cwd?: string;
  readonly roots?: RootsTracker;
  readonly source?: string;
}

export interface WorkspaceContext {
  readonly cwd?: string;
  readonly readRoots?: () => Promise<readonly string[] | undefined>;
  readonly source?: string;
}

function paged(
  all: readonly object[],
  fields: readonly string[],
  { cursor = 0, limit }: PageQuery
) {
  const end = limit === undefined ? all.length : cursor + limit;
  return {
    items: all.slice(cursor, end).map((value) => pickFields(value, fields)),
    ...(end < all.length ? { nextCursor: end } : {}),
    total: all.length,
  };
}

function summaryItem({ config, warnings, ...summary }: WorkspaceSummary): Item {
  return {
    ...summary,
    source: config,
    ...(warnings && warnings.length > 0 ? { warnings } : {}),
  };
}

export function runItem({
  runId,
  ...run
}: RunInfo & { readonly workspaceId?: string }): Item {
  return { id: runId, ...run };
}

function sessionItem(entry: CommandResult<"sessions.get">["item"]): Item {
  return {
    ...entry.session,
    messages: entry.messages,
    summarized: entry.summarized,
    workspaceId: entry.workspaceId,
  };
}

function artifactItem(
  entry: CommandResult<"artifacts.list">["items"][number],
  files?: CommandResult<"artifacts.get">["files"]
): Item {
  return {
    ...entry.artifact,
    ...(files === undefined ? {} : { files }),
    workspaceId: entry.workspaceId,
  };
}

function sandboxItem(entry: CommandResult<"sandboxes.get">["item"]): Item {
  return {
    ...entry.sandbox,
    workspaceId: entry.workspaceId,
  };
}

function configOf(config: WorkspaceConfig): Item {
  return {
    agents: config.agents,
    definitions: config.definitions,
    monitors: config.monitors,
    observers: config.observers,
    schedules: config.schedules,
  };
}

export async function withDaemon<T>(
  connect: McpServerOptions["connect"],
  work: (command: DaemonCommand) => Promise<T>
): Promise<T> {
  const session = await connect();
  try {
    return await work((method, input) => session.command(method, input));
  } finally {
    session.close();
  }
}

export function resolveWorkspaceId(
  command: DaemonCommand,
  context: WorkspaceContext,
  selector: string | undefined,
  options: {
    readonly requireHosted?: boolean;
    readonly requireRecorded?: boolean;
  } = {}
): Promise<string> {
  const base = {
    ...(context.cwd === undefined ? {} : { cwd: context.cwd }),
    ...(context.readRoots === undefined
      ? {}
      : { readRoots: context.readRoots }),
    ...(selector === undefined ? {} : { selector }),
    ...(context.source === undefined ? {} : { source: context.source }),
  };
  if (options.requireHosted) {
    return resolveClientWorkspace(command, { ...base, mode: "hosted" });
  }
  return resolveClientWorkspace(command, {
    ...base,
    mode: "read",
    ...(options.requireRecorded ? { requireRecorded: true } : {}),
  });
}

export interface Resources {
  get(input: GetInput): Promise<Record<string, unknown>>;
  list(input: ListInput): Promise<Record<string, unknown>>;
}

function projectedPage<T extends object>(
  page: {
    readonly items: readonly T[];
    readonly nextCursor?: number;
    readonly total: number;
  },
  fields: readonly string[],
  transform: (item: T) => object,
  nested?: string
) {
  return {
    items: page.items.map((entry) =>
      pickFields(transform(entry), fields, nested)
    ),
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    total: page.total,
  };
}

async function optionalWorkspace(
  command: DaemonCommand,
  context: WorkspaceContext,
  selector: string | undefined
): Promise<{ readonly workspace?: string }> {
  if (selector === undefined) {
    return {};
  }
  return { workspace: await resolveWorkspaceId(command, context, selector) };
}

async function listSimpleResource(
  command: DaemonCommand,
  context: WorkspaceContext,
  request: Extract<
    ListRequest,
    { resource: "artifacts" | "sandboxes" | "sessions" }
  >
) {
  const workspace = await resolveWorkspaceId(
    command,
    context,
    request.workspace
  );
  const params = { ...request.page, workspace };
  if (request.resource === "sessions") {
    return projectedPage(
      await command("sessions.list", params),
      request.fields,
      sessionItem
    );
  }
  if (request.resource === "artifacts") {
    return projectedPage(
      await command("artifacts.list", params),
      request.fields,
      (entry) => artifactItem(entry)
    );
  }
  return projectedPage(
    await command("sandboxes.list", params),
    request.fields,
    sandboxItem
  );
}

async function listTasksResource(
  command: DaemonCommand,
  context: WorkspaceContext,
  request: Extract<ListRequest, { resource: "tasks" }>
) {
  const workspace = await resolveWorkspaceId(
    command,
    context,
    request.workspace
  );
  const page =
    request.task.kind === "ready"
      ? await command("tasks.ready", { query: request.task.query, workspace })
      : await command("tasks.list", { query: request.task.query, workspace });
  return projectedPage(
    page,
    request.fields,
    (entry) => ({ ...entry.task, workspaceId: entry.workspaceId }),
    "subtasks"
  );
}

async function fetchWorkspaceSummary(
  command: DaemonCommand,
  context: WorkspaceContext,
  selector: string | undefined
): Promise<WorkspaceSummary> {
  if (selector !== undefined) {
    try {
      return (await command("workspaces.get", { id: selector })).item;
    } catch (error) {
      if (!isNotFoundError(error)) {
        throw error;
      }
    }
  }
  const id = await resolveWorkspaceId(command, context, selector, {
    requireRecorded: true,
  });
  return (await command("workspaces.get", { id })).item;
}

async function getWorkspaceResource(
  command: DaemonCommand,
  context: WorkspaceContext,
  request: Extract<GetRequest, { resource: "workspace" }>
): Promise<Item> {
  const summary = await fetchWorkspaceSummary(command, context, request.id);
  const item = summaryItem(summary);
  const wanted = request.explicit ? request.config : summary.state === "ready";
  if (!wanted) {
    return item;
  }
  try {
    const config = await command("workspaces.describe", { id: summary.id });
    return { ...item, ...configOf(config) };
  } catch (error) {
    if (request.explicit || !isHostingUnavailable(error)) {
      throw error;
    }
    return item;
  }
}

async function getDefinitionResource(
  command: DaemonCommand,
  context: WorkspaceContext,
  request: { readonly id: string; readonly workspace?: string }
): Promise<object> {
  const workspace = await resolveWorkspaceId(
    command,
    context,
    request.workspace,
    { requireHosted: true }
  );
  const config = await command("workspaces.describe", { id: workspace });
  const found = config.definitions.find((entry) => entry.name === request.id);
  if (found === undefined) {
    throw new ToolRefusal(
      "not_found",
      `no workflow or step named "${request.id}"; list (resource: definitions) names them`
    );
  }
  return found;
}

async function getTaskResource(
  command: DaemonCommand,
  context: WorkspaceContext,
  request: Extract<GetRequest, { resource: "task" }>
): Promise<object> {
  const scoped = await optionalWorkspace(command, context, request.workspace);
  const { item } = await command("tasks.get", {
    ...(request.depth === undefined ? {} : { depth: request.depth }),
    id: request.id,
    ...(request.relations ? { relations: true } : {}),
    ...scoped,
  });
  return {
    ...item.task,
    ...(item.dependents === undefined ? {} : { dependents: item.dependents }),
    ...(item.dependsOn === undefined ? {} : { dependsOn: item.dependsOn }),
    workspaceId: item.workspaceId,
  };
}

async function getDurableResource(
  command: DaemonCommand,
  context: WorkspaceContext,
  resource: "artifact" | "run" | "sandbox" | "session",
  request: {
    readonly id: string;
    readonly include?: readonly ArtifactInclude[];
    readonly workspace?: string;
  }
): Promise<object> {
  const scoped = await optionalWorkspace(command, context, request.workspace);
  const params = { id: request.id, ...scoped };
  switch (resource) {
    case "run":
      return runItem((await command("runs.get", params)).item);
    case "session":
      return sessionItem((await command("sessions.get", params)).item);
    case "artifact": {
      const { files, item } = await command("artifacts.get", {
        ...params,
        ...(request.include === undefined
          ? {}
          : { include: [...request.include] }),
      });
      return artifactItem(item, files);
    }
    case "sandbox":
      return sandboxItem((await command("sandboxes.get", params)).item);
    default:
      return resource satisfies never;
  }
}

export function resources(
  connect: McpServerOptions["connect"],
  context: WorkspaceContext
): Resources {
  const listed = (request: ListRequest) =>
    withDaemon(connect, async (command) => {
      switch (request.resource) {
        case "workspaces":
          return projectedPage(
            await command("workspaces.list", request.page),
            request.fields,
            summaryItem
          );
        case "definitions": {
          const workspace = await resolveWorkspaceId(
            command,
            context,
            request.workspace,
            { requireHosted: true }
          );
          const { kind, name } = request.filter;
          const config = await command("workspaces.describe", {
            id: workspace,
          });
          return paged(
            config.definitions.filter(
              (entry) =>
                (kind === undefined || entry.kind === kind) &&
                (name === undefined || entry.name === name)
            ),
            request.fields,
            request.page
          );
        }
        case "tasks":
          return await listTasksResource(command, context, request);
        case "runs": {
          const workspace = await resolveWorkspaceId(
            command,
            context,
            request.workspace
          );
          return projectedPage(
            await command("runs.list", { query: request.query, workspace }),
            request.fields,
            (run) => run
          );
        }
        case "sessions":
        case "artifacts":
        case "sandboxes":
          return await listSimpleResource(command, context, request);
        default:
          return request satisfies never;
      }
    });

  const read = (request: GetRequest) =>
    withDaemon(connect, (command): Promise<object> => {
      switch (request.resource) {
        case "workspace":
          return getWorkspaceResource(command, context, request);
        case "definition":
          return getDefinitionResource(command, context, request);
        case "task":
          return getTaskResource(command, context, request);
        case "run":
        case "session":
        case "artifact":
        case "sandbox":
          return getDurableResource(
            command,
            context,
            request.resource,
            request
          );
        default:
          return request satisfies never;
      }
    });

  return {
    async get(input) {
      const request = narrowGet(input);
      const item = await read(request);
      return {
        item: pickFields(
          item,
          request.fields,
          request.resource === "task" ? "subtasks" : undefined
        ),
      };
    },
    list: (input) => listed(narrowList(input)),
  };
}
