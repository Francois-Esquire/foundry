import {
  createTasksInputSchema,
  TASK_ERROR_CODES,
  taskSchema,
  taskUpdateBatchSchema,
} from "@foundry/tasks";
import { z } from "zod";
import {
  artifactFileSchema,
  artifactItemSchema,
  daemonReadyQuerySchema,
  daemonTaskQuerySchema,
  dashboardSnapshotSchema,
  dispatchAgentParamsSchema,
  dispatchInfoSchema,
  feedAnswerSchema,
  launchInputValuesSchema,
  pageCursorSchema,
  pagedListParamsSchema,
  pagedResultSchema,
  pageLimitSchema,
  providerUsageReportSchema,
  resolvedWorkspaceSchema,
  rollResultSchema,
  runGetResultSchema,
  runInfoSchema,
  runListItemSchema,
  runListQuerySchema,
  sandboxItemSchema,
  sessionItemSchema,
  setupDraftSchema,
  taskDependenciesResultSchema,
  taskItemSchema,
  taskListItemSchema,
  taskReadyItemSchema,
  workspaceConfigSchema,
  workspaceIdSchema,
  workspaceSummarySchema,
} from "~/process/contract-schemas";

export const DAEMON_ERROR_CODES = [
  "daemon_not_running",
  "daemon_outdated",
  "store_mismatch",
  "unknown_command",
  "invalid_argument",
  "invalid_input",
  "invalid_fields",
  "invalid_filter",
  "invalid_result",
  "not_hosted",
  "workspace_required",
  "ambiguous_workspace",
  "ambiguous_resource",
  "failed",
  ...TASK_ERROR_CODES,
] as const;

export type DaemonErrorCode = (typeof DAEMON_ERROR_CODES)[number];

export interface ErrorCandidate {
  readonly id: string;
  readonly root: string;
}

export class DaemonCommandError extends Error {
  override readonly name = "DaemonCommandError";
  readonly code: DaemonErrorCode;
  readonly hint?: string;
  readonly candidates?: readonly ErrorCandidate[];

  constructor(
    code: DaemonErrorCode,
    message: string,
    options?: {
      readonly candidates?: readonly ErrorCandidate[];
      readonly cause?: unknown;
      readonly hint?: string;
    }
  ) {
    super(
      message,
      options?.cause === undefined ? undefined : { cause: options.cause }
    );
    this.code = code;
    this.hint = options?.hint;
    this.candidates = options?.candidates;
  }
}

const resourceGetParamsSchema = z.strictObject({
  id: z.string().min(1),
  workspace: z.string().min(1).optional(),
});

const attachParamsSchema = z.strictObject({
  root: z.string().min(1).optional(),
  setup: setupDraftSchema.optional(),
  source: z.string().min(1),
});

const resolveWorkspaceParamsSchema = z.strictObject({
  cwd: z.string().min(1).optional(),
  roots: z.array(z.string().min(1)).optional(),
  selector: z.string().min(1).optional(),
  source: z.string().min(1).optional(),
});

const DAEMON_COMMANDS = {
  "activities.stop": {
    input: z.strictObject({
      activityId: z.string().min(1),
      sessionId: z.string().min(1),
      workspace: z.string().min(1),
    }),
    result: z.null(),
  },
  "artifacts.get": {
    input: resourceGetParamsSchema,
    result: z.object({
      files: z.array(artifactFileSchema),
      item: artifactItemSchema,
    }),
  },
  "artifacts.list": {
    input: pagedListParamsSchema,
    result: pagedResultSchema(artifactItemSchema),
  },
  "dashboard.snapshot": {
    input: z.strictObject({ workspace: z.string().min(1) }),
    result: dashboardSnapshotSchema,
  },
  "feed.answer": {
    input: z.strictObject({
      answer: feedAnswerSchema,
      entryId: z.string().min(1),
      workspace: z.string().min(1),
    }),
    result: z.null(),
  },
  "provider.usage": {
    input: z.strictObject({
      force: z.boolean().optional(),
      workspace: z.string().min(1),
    }),
    result: providerUsageReportSchema,
  },
  "runs.abort": {
    input: z.strictObject({
      runId: z.string().min(1),
      workspace: z.string().min(1),
    }),
    result: z.null(),
  },
  "runs.cancel": {
    input: z.strictObject({
      runId: z.string().min(1),
      workspace: z.string().min(1),
    }),
    result: runInfoSchema,
  },
  "runs.dispatchAgent": {
    input: dispatchAgentParamsSchema,
    result: dispatchInfoSchema,
    startsWork: true,
  },
  "runs.dispatchWorkflow": {
    input: z.strictObject({
      input: z.unknown().optional(),
      key: z.string().min(1).optional(),
      name: z.string().min(1),
      workspace: z.string().min(1),
    }),
    result: dispatchInfoSchema,
    startsWork: true,
  },
  "runs.get": {
    input: resourceGetParamsSchema,
    result: runGetResultSchema,
  },
  "runs.launch": {
    input: z.strictObject({
      input: launchInputValuesSchema.optional(),
      name: z.string().min(1),
      workspace: z.string().min(1),
    }),
    result: z.object({ runId: z.string() }),
    startsWork: true,
  },
  "runs.list": {
    input: z.strictObject({
      includeTrace: z.boolean().optional(),
      query: runListQuerySchema.optional(),
      workspace: z.string().min(1).optional(),
    }),
    result: pagedResultSchema(runListItemSchema),
  },
  "runs.pause": {
    input: z.strictObject({
      runId: z.string().min(1),
      stepId: z.string().min(1),
      workspace: z.string().min(1),
    }),
    result: z.null(),
  },
  "runs.resume": {
    input: z.strictObject({
      prompt: z.string().optional(),
      runId: z.string().min(1),
      stepId: z.string().min(1),
      workspace: z.string().min(1),
    }),
    result: z.null(),
    startsWork: true,
  },
  "runs.roll": {
    input: z.strictObject({
      input: z.unknown().optional(),
      name: z.string().min(1),
      workspace: z.string().min(1),
    }),
    result: rollResultSchema,
    startsWork: true,
  },
  "runs.send": {
    input: z.strictObject({
      runId: z.string().min(1),
      stepId: z.string().min(1),
      target: z.string().min(1),
      text: z.string(),
      workspace: z.string().min(1),
    }),
    result: z.null(),
  },
  "runs.steer": {
    input: z.strictObject({
      prompt: z.string(),
      runId: z.string().min(1),
      stepId: z.string().min(1),
      workspace: z.string().min(1),
    }),
    result: z.null(),
  },
  "sandboxes.get": {
    input: resourceGetParamsSchema,
    result: z.object({ item: sandboxItemSchema }),
  },
  "sandboxes.list": {
    input: pagedListParamsSchema,
    result: pagedResultSchema(sandboxItemSchema),
  },
  "sessions.get": {
    input: resourceGetParamsSchema,
    result: z.object({ item: sessionItemSchema }),
  },
  "sessions.list": {
    input: pagedListParamsSchema,
    result: pagedResultSchema(sessionItemSchema),
  },
  "sessions.toolOutputs": {
    input: z.strictObject({
      sessionId: z.string().min(1),
      toolCallIds: z.array(z.string().min(1)),
      workspace: z.string().min(1),
    }),
    result: z.object({ outputs: z.record(z.string(), z.unknown()) }),
  },
  "tasks.create": {
    input: z.strictObject({
      tasks: createTasksInputSchema,
      workspace: z.string().min(1),
    }),
    result: z.object({ tasks: z.array(taskSchema) }),
    startsWork: true,
  },
  "tasks.dependencies": {
    input: resourceGetParamsSchema,
    result: taskDependenciesResultSchema,
  },
  "tasks.get": {
    input: z.strictObject({
      depth: z.int().nonnegative().optional(),
      id: z.string().min(1),
      relations: z.boolean().optional(),
      workspace: z.string().min(1).optional(),
    }),
    result: z.object({
      item: taskItemSchema,
    }),
  },
  "tasks.list": {
    input: z.strictObject({
      query: daemonTaskQuerySchema.optional(),
      workspace: z.string().min(1).optional(),
    }),
    result: pagedResultSchema(taskListItemSchema),
  },
  "tasks.ready": {
    input: z.strictObject({
      query: daemonReadyQuerySchema.optional(),
      workspace: z.string().min(1).optional(),
    }),
    result: pagedResultSchema(taskReadyItemSchema),
  },
  "tasks.remove": {
    input: z.strictObject({
      expectedRevision: z.int().min(1).optional(),
      id: z.string().min(1),
      workspace: z.string().min(1),
    }),
    result: z.object({ id: z.string() }),
    startsWork: true,
  },
  "tasks.update": {
    input: z.strictObject({
      updates: taskUpdateBatchSchema,
      workspace: z.string().min(1),
    }),
    result: z.object({ tasks: z.array(taskSchema) }),
    startsWork: true,
  },
  "triggers.delete": {
    input: z.strictObject({
      triggerId: z.string().min(1),
      workspace: z.string().min(1),
    }),
    result: z.null(),
  },
  "triggers.setEnabled": {
    input: z.strictObject({
      enabled: z.boolean(),
      triggerId: z.string().min(1),
      workspace: z.string().min(1),
    }),
    result: z.null(),
  },
  "workspaces.attach": {
    input: attachParamsSchema,
    result: workspaceSummarySchema,
    startsWork: true,
  },
  "workspaces.describe": {
    input: workspaceIdSchema,
    result: workspaceConfigSchema,
  },
  "workspaces.detach": {
    input: workspaceIdSchema,
    result: z.null(),
  },
  "workspaces.get": {
    input: workspaceIdSchema,
    result: z.object({ item: workspaceSummarySchema }),
  },
  "workspaces.list": {
    input: z.strictObject({
      cursor: pageCursorSchema.optional(),
      hostedOnly: z.boolean().optional(),
      limit: pageLimitSchema.optional(),
    }),
    result: pagedResultSchema(workspaceSummarySchema),
  },
  "workspaces.reload": {
    input: workspaceIdSchema,
    result: workspaceSummarySchema,
    startsWork: true,
  },
  "workspaces.resolve": {
    input: resolveWorkspaceParamsSchema,
    result: z.object({ workspace: resolvedWorkspaceSchema }),
  },
} as const;

export type CommandMethod = keyof typeof DAEMON_COMMANDS;
export type DaemonLifecycleCommandMethod =
  | "workspaces.attach"
  | "workspaces.detach"
  | "workspaces.reload";
export type GenerationCommandMethod = Exclude<
  CommandMethod,
  DaemonLifecycleCommandMethod
>;

const DAEMON_LIFECYCLE_COMMANDS: ReadonlySet<string> =
  new Set<DaemonLifecycleCommandMethod>([
    "workspaces.attach",
    "workspaces.detach",
    "workspaces.reload",
  ]);

const WORKSPACE_EXECUTION_COMMANDS: ReadonlySet<CommandMethod> = new Set([
  "activities.stop",
  "dashboard.snapshot",
  "feed.answer",
  "provider.usage",
  "runs.abort",
  "runs.cancel",
  "runs.dispatchAgent",
  "runs.dispatchWorkflow",
  "runs.launch",
  "runs.pause",
  "runs.resume",
  "runs.roll",
  "runs.send",
  "runs.steer",
  "tasks.create",
  "tasks.remove",
  "tasks.update",
  "triggers.delete",
  "triggers.setEnabled",
  "workspaces.describe",
]);

export function isDaemonLifecycleCommand(
  method: string
): method is DaemonLifecycleCommandMethod {
  return DAEMON_LIFECYCLE_COMMANDS.has(method);
}

export function isGenerationCommand(
  method: string
): method is GenerationCommandMethod {
  return isCommandMethod(method) && !DAEMON_LIFECYCLE_COMMANDS.has(method);
}

export function isWorkspaceExecutionCommand(method: CommandMethod): boolean {
  return WORKSPACE_EXECUTION_COMMANDS.has(method);
}

export type CommandWireInput<K extends CommandMethod> = z.input<
  (typeof DAEMON_COMMANDS)[K]["input"]
>;
type CommandInput<K extends CommandMethod> = z.output<
  (typeof DAEMON_COMMANDS)[K]["input"]
>;
export type CommandResult<K extends CommandMethod> = z.output<
  (typeof DAEMON_COMMANDS)[K]["result"]
>;

export type CommandHandlers = {
  [K in CommandMethod]: (
    input: CommandInput<K>
  ) => Promise<CommandResult<K>> | CommandResult<K>;
};

export function isCommandMethod(method: string): method is CommandMethod {
  return Object.hasOwn(DAEMON_COMMANDS, method);
}

export function commandStartsWork(method: string): boolean {
  if (!isCommandMethod(method)) {
    return false;
  }
  const spec = DAEMON_COMMANDS[method];
  return "startsWork" in spec && spec.startsWork === true;
}

function parseCommandInput<K extends CommandMethod>(
  method: K,
  raw: unknown
): CommandInput<K> {
  const parsed = DAEMON_COMMANDS[method].input.safeParse(raw);
  if (!parsed.success) {
    throw new DaemonCommandError("invalid_argument", parsed.error.message);
  }
  return parsed.data as CommandInput<K>;
}

export function parseCommandResult<K extends CommandMethod>(
  method: K,
  raw: unknown
): CommandResult<K> {
  const parsed = DAEMON_COMMANDS[method].result.safeParse(raw);
  if (!parsed.success) {
    throw new DaemonCommandError(
      "invalid_result",
      `Invalid result for ${method}: ${parsed.error.message}`
    );
  }
  return parsed.data as CommandResult<K>;
}

export async function dispatchCommand<K extends CommandMethod>(
  method: K,
  rawParams: unknown,
  handlers: Pick<CommandHandlers, K>,
  options?: { readonly acceptingWork?: boolean }
): Promise<CommandResult<K>> {
  if (commandStartsWork(method) && options?.acceptingWork === false) {
    throw new DaemonCommandError(
      "not_ready",
      "the Marbles process is stopping; retry once it has exited"
    );
  }
  const input = parseCommandInput(method, rawParams);
  const result = await handlers[method](input);
  return parseCommandResult(method, result);
}
