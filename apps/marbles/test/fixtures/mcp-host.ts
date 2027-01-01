import "./echo-providers";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { DaemonCommand } from "~/mcp/resources";
import { createMcpServer } from "~/mcp/server";
import type { WorkspaceSummary } from "~/model/connection";
import { RunNotFoundError } from "~/model/errors";
import { layout } from "~/paths";
import {
  type CommandMethod,
  type CommandResult,
  DaemonCommandError,
} from "~/process/contract";
import { hostWorkspace } from "~/workspace/host";

const [source] = process.argv.slice(2);
if (source === undefined || process.env.FOUNDRY_ROOT === undefined) {
  throw new Error("usage: FOUNDRY_ROOT=<dir> bun mcp-host.ts <source>");
}
const { artifacts, marblesDir } = layout();
const host = await hostWorkspace({
  artifacts,
  askable: false,
  directory: process.cwd(),
  marblesDir,
  print: (line) => process.stderr.write(`${line}\n`),
  source,
});

const summary: WorkspaceSummary = {
  config: host.config,
  id: host.id,
  root: host.root,
  state: "ready",
};

function notFoundError(error: Error): DaemonCommandError {
  return new DaemonCommandError("not_found", error.message, { cause: error });
}

type Params = Record<string, unknown>;

const handlers: Partial<
  Record<CommandMethod, (params: Params) => Promise<unknown> | unknown>
> = {
  "runs.cancel": (params) => host.cancelRun(params.runId as string),
  "runs.dispatchAgent": (params) => host.dispatchAgent(params as never),
  "runs.dispatchWorkflow": async (params) => {
    try {
      return await host.dispatchWorkflow(
        params.name as string,
        params.input,
        params.key === undefined ? undefined : { key: params.key as string }
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith("no workflow or step")
      ) {
        throw notFoundError(error);
      }
      throw error;
    }
  },
  "runs.get": async (params) => {
    try {
      const info = await host.getRun(params.id as string);
      return { item: { ...info, workspaceId: host.id } };
    } catch (error) {
      if (error instanceof RunNotFoundError) {
        throw notFoundError(error);
      }
      throw error;
    }
  },
  "runs.list": async (params) => {
    const page = await host.listRuns(params.query as never);
    return {
      items: page.items.map((item) => ({ ...item, workspaceId: host.id })),
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      total: page.total,
    };
  },
  "tasks.create": async (params) => ({
    tasks: await host.tasks({ kind: "create", tasks: params.tasks as never }),
  }),
  "tasks.get": async (params) => {
    const id = params.id as string;
    const depth = params.depth as number | undefined;
    if (params.relations) {
      const { dependents, dependsOn, ...task } = await host.tasks({
        ...(depth === undefined ? {} : { depth }),
        id,
        kind: "inspect",
      });
      return { item: { dependents, dependsOn, task, workspaceId: host.id } };
    }
    const task = await host.tasks({
      ...(depth === undefined ? {} : { depth }),
      id,
      kind: "get",
    });
    return { item: { task, workspaceId: host.id } };
  },
  "tasks.list": async (params) => {
    const page = await host.tasks({
      kind: "list",
      query: (params.query as never) ?? {},
    });
    return {
      items: page.items.map((task) => ({ task, workspaceId: host.id })),
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      total: page.total,
    };
  },
  "tasks.ready": async (params) => {
    const page = await host.tasks({
      kind: "ready",
      query: (params.query as never) ?? {},
    });
    return {
      items: page.items.map((task) => ({ task, workspaceId: host.id })),
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
      total: page.total,
    };
  },
  "tasks.remove": (params) =>
    host.tasks({
      ...(params.expectedRevision === undefined
        ? {}
        : { expectedRevision: params.expectedRevision as number }),
      id: params.id as string,
      kind: "remove",
    }),
  "tasks.update": async (params) => ({
    tasks: await host.tasks({
      kind: "update",
      updates: params.updates as never,
    }),
  }),
  "workspaces.describe": () => host.describe(),
  "workspaces.get": (params) => {
    if (params.id !== host.id) {
      throw new DaemonCommandError(
        "not_found",
        `no workspace "${String(params.id)}" is known`
      );
    }
    return { item: summary };
  },
  "workspaces.list": () => ({ items: [summary], total: 1 }),
  "workspaces.resolve": () => ({
    workspace: {
      entry: { ...summary, hosted: true },
      kind: "recorded",
      matchedBy: "id",
    },
  }),
};

const command: DaemonCommand = async <K extends CommandMethod>(
  method: K,
  input: unknown
): Promise<CommandResult<K>> => {
  const handler = handlers[method];
  if (handler === undefined) {
    throw new DaemonCommandError(
      "unknown_command",
      `unsupported fixture command "${method}"`
    );
  }
  return (await handler(input as Params)) as CommandResult<K>;
};

const server = createMcpServer({
  connect: () => Promise.resolve({ close: () => undefined, command }),
  cwd: host.root,
});
process.stdin.once("end", async () => {
  await server.close();
  await host.close();
  process.exit();
});
await server.connect(new StdioServerTransport());
