import {
  createTasksInputSchema,
  taskSchema,
  taskUpdateBatchSchema,
} from "@foundry/tasks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { RootsListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { answered } from "~/mcp/errors";
import { getInput, listInput, WORKSPACE_INPUT } from "~/mcp/resource-specs";
import {
  type DaemonCommand,
  type McpServerOptions,
  resolveWorkspaceId,
  resources,
  runItem,
  type WorkspaceContext,
  withDaemon,
} from "~/mcp/resources";
import { createRootsTracker } from "~/mcp/roots";
import type { DispatchInfo } from "~/model/connection";
import { dispatchSchema } from "~/model/dispatch";
import { version } from "../../package.json";

const NEEDS_HOST =
  "Needs a running Marbles process that hosts the workspace (`marbles start`); this server starts none.";

const DAEMON_READS =
  "Reads require a running Marbles daemon (`marbles start`); durable resources (workspaces, tasks, runs, sessions, artifacts, sandboxes) can be read even when a workspace is stopped, while definitions require a hosted workspace.";

const listOutput = z.looseObject({
  items: z.array(z.record(z.string(), z.unknown())),
  nextCursor: z.int().min(0).optional(),
  total: z.int().min(0).optional(),
});

const getOutput = z.looseObject({
  item: z.record(z.string(), z.unknown()),
});

const tasksBatchOutput = z.strictObject({
  tasks: z.array(taskSchema),
});

const removedTaskOutput = z.strictObject({
  id: z.string().min(1),
});

function launched({ runId, ...run }: DispatchInfo): Record<string, unknown> {
  return { id: runId, ...run };
}

export function createMcpServer(options: McpServerOptions): McpServer {
  const server = new McpServer({ name: "marbles", version });
  const roots = options.roots ?? createRootsTracker();
  server.server.setNotificationHandler(
    RootsListChangedNotificationSchema,
    () => {
      roots.invalidate();
    }
  );
  const context: WorkspaceContext = {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    readRoots: () => roots.read(server.server),
    ...(options.source === undefined ? {} : { source: options.source }),
  };
  const onHosted = <T>(
    selector: string | undefined,
    work: (command: DaemonCommand, workspace: string) => Promise<T>
  ): Promise<T> =>
    withDaemon(options.connect, async (command) => {
      const workspace = await resolveWorkspaceId(command, context, selector, {
        requireHosted: true,
      });
      return await work(command, workspace);
    });
  const read = resources(options.connect, context);

  server.registerTool(
    "list",
    {
      annotations: { readOnlyHint: true },
      description: `List one resource of a Marbles workspace: workspaces (every workspace known to the Marbles daemon), definitions (launchable workflows and steps), tasks (oldest first; filter.ready true lists what is next), runs (agent and workflow runs, newest first), sessions (agent sessions), artifacts (stored artifacts), or sandboxes (container records). filter takes only the keys its resource names; fields picks top-level fields and always keeps the identity field. Paginated: pass the returned nextCursor as cursor. A task's revision is the expectedRevision token for update_tasks and remove_task. ${DAEMON_READS} Refusals return {error: {code, message, hint?, candidates?}}.`,
      inputSchema: listInput,
      outputSchema: listOutput,
    },
    (input) => answered(() => read.list(input))
  );
  server.registerTool(
    "get",
    {
      annotations: { readOnlyHint: true },
      description: `Read one resource by id: workspace (its summary, and when hosted and ready its definitions, agents, schedules, monitors and observers; id defaults to the active workspace), definition (by name, with its input schema), task (with depth levels of subtasks; ask for dependsOn or dependents in fields to read its dependencies), run (status, session, final text or output, error), session (message count and metadata), artifact (metadata and files), or sandbox (container state). task, run, session, artifact, and sandbox support ID-first lookup without requiring workspace. fields picks top-level fields and always keeps the identity field. ${DAEMON_READS} Refusals return {error: {code, message, hint?, candidates?}}.`,
      inputSchema: getInput,
      outputSchema: getOutput,
    },
    (input) => answered(() => read.get(input))
  );
  server.registerTool(
    "enqueue_workflow",
    {
      description: `Start a named Marbles workflow or step in the background and return its run id and status; schedule and monitor keys are not addressable. Passing the same name and key again in this workspace returns the run already queued under it instead of starting another. Read status and final output with get (resource: run), or follow it live with marbles watch <id>. list (resource: definitions) names what can start; read input schemas with get (resource: definition) or list (resource: definitions, fields: ["inputSchema"]). This can perform the actions defined by the source. ${NEEDS_HOST}`,
      inputSchema: {
        input: z.unknown().optional(),
        key: z
          .string()
          .min(1)
          .refine((value) => value.trim().length > 0, "key must not be blank")
          .optional(),
        name: z.string().min(1),
        workspace: WORKSPACE_INPUT,
      },
    },
    ({ input, key, name, workspace: selector }) =>
      answered(async () =>
        launched(
          await onHosted(selector, (command, workspace) =>
            command("runs.dispatchWorkflow", {
              ...(input === undefined ? {} : { input }),
              ...(key === undefined ? {} : { key }),
              name,
              workspace,
            })
          )
        )
      )
  );
  server.registerTool(
    "dispatch_agent",
    {
      description: `Start an agent in the background and return its run id and session. Use an agent ID from get (resource: workspace, fields: ["agents"]), or omit agent for an ad hoc agent; pass the returned session to continue it. Read status and final text with get (resource: run), or follow it live with marbles watch <id>. ${NEEDS_HOST}`,
      inputSchema: { ...dispatchSchema.shape, workspace: WORKSPACE_INPUT },
    },
    ({ workspace: selector, ...dispatch }) =>
      answered(async () =>
        launched(
          await onHosted(selector, (command, workspace) =>
            command("runs.dispatchAgent", { ...dispatch, workspace })
          )
        )
      )
  );
  server.registerTool(
    "cancel_run",
    {
      description: `Cancel an agent or workflow run by id and return the run as get (resource: run) reads it. Read it again with get until cancellation finishes. ${NEEDS_HOST}`,
      inputSchema: { id: z.string().min(1), workspace: WORKSPACE_INPUT },
    },
    ({ id: runId, workspace: selector }) =>
      answered(async () =>
        runItem(
          await onHosted(selector, (command, workspace) =>
            command("runs.cancel", { runId, workspace })
          )
        )
      )
  );
  server.registerTool(
    "create_tasks",
    {
      annotations: { destructiveHint: false, readOnlyHint: false },
      description: `Atomically create one or more tasks. Give an item a local key to reference it from later items' parentId or any item's dependsOn in the same batch; other ids refer to existing tasks. Every task is created or none is; a refusal returns {error: {code, message, hint?, candidates?}}. ${NEEDS_HOST}`,
      inputSchema: z.strictObject({
        tasks: createTasksInputSchema,
        workspace: WORKSPACE_INPUT,
      }),
      outputSchema: tasksBatchOutput,
    },
    ({ tasks, workspace: selector }) =>
      answered(() =>
        onHosted(selector, (command, workspace) =>
          command("tasks.create", { tasks, workspace })
        )
      )
  );
  server.registerTool(
    "update_tasks",
    {
      annotations: { destructiveHint: false, readOnlyHint: false },
      description: `Atomically update one or more tasks in order. Each entry targets a task by id and may set title, description, tags (replaces stored tags), metadata (shallow merge; null deletes a key), parentId (null detaches to root and re-paths descendants), dependsOn ({add, remove}), status (open, active, completed, cancelled; requireReady refuses with not_ready unless ready after the entry's graph updates), and expectedRevision (checked once against the task before applying the entry). Every update applies or none does; a refusal returns {error: {code, message, hint?, candidates?}}. ${NEEDS_HOST}`,
      inputSchema: z.strictObject({
        updates: taskUpdateBatchSchema,
        workspace: WORKSPACE_INPUT,
      }),
      outputSchema: tasksBatchOutput,
    },
    ({ updates, workspace: selector }) =>
      answered(() =>
        onHosted(selector, (command, workspace) =>
          command("tasks.update", { updates, workspace })
        )
      )
  );
  server.registerTool(
    "remove_task",
    {
      annotations: { destructiveHint: true, readOnlyHint: false },
      description: `Remove a single task that has no children and is not in use, dropping its dependency edges. Pass expectedRevision to refuse removal if the task moved on. A refusal returns {error: {code, message, hint?, candidates?}}. ${NEEDS_HOST}`,
      inputSchema: z.strictObject({
        expectedRevision: z.int().min(1).optional(),
        id: z.string().min(1),
        workspace: WORKSPACE_INPUT,
      }),
      outputSchema: removedTaskOutput,
    },
    ({ expectedRevision, id, workspace: selector }) =>
      answered(() =>
        onHosted(selector, (command, workspace) =>
          command("tasks.remove", {
            ...(expectedRevision === undefined ? {} : { expectedRevision }),
            id,
            workspace,
          })
        )
      )
  );
  return server;
}
