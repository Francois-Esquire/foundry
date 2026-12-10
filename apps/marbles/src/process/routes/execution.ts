import type {
  DispatchInfo,
  RollResult,
  RunInfo,
  WorkspaceConfig,
} from "~/model/connection";
import type { DashboardSnapshot } from "~/model/dashboard";
import type { ProviderUsageReport } from "~/model/provider-usage";
import type {
  TaskCommandKind,
  TaskCommandResult,
  TaskOutcome,
} from "~/model/tasks";
import {
  type CommandHandlers,
  type CommandMethod,
  commandStartsWork,
  DaemonCommandError,
} from "~/process/contract";
import {
  RemoteError,
  WORKSPACE_METHODS,
  type WorkspaceMethod,
} from "~/process/protocol";

export interface WorkspaceCallOptions {
  readonly startsWork?: boolean;
}

interface ExecutionCommandDeps {
  workspaceCall(
    id: string,
    name: WorkspaceMethod,
    rest: Record<string, unknown>,
    options?: WorkspaceCallOptions
  ): Promise<unknown>;
}

type ExecutionCommandHandlers = Pick<
  CommandHandlers,
  | "activities.stop"
  | "dashboard.snapshot"
  | "feed.answer"
  | "provider.usage"
  | "runs.abort"
  | "runs.cancel"
  | "runs.dispatchAgent"
  | "runs.dispatchWorkflow"
  | "runs.launch"
  | "runs.pause"
  | "runs.resume"
  | "runs.roll"
  | "runs.send"
  | "runs.steer"
  | "tasks.create"
  | "tasks.remove"
  | "tasks.update"
  | "triggers.delete"
  | "triggers.setEnabled"
  | "workspaces.describe"
>;

function unwrapTaskOutcome<K extends TaskCommandKind>(
  raw: unknown
): TaskCommandResult<K> {
  const outcome = raw as TaskOutcome<K>;
  if ("result" in outcome) {
    return outcome.result;
  }
  throw new DaemonCommandError(outcome.refusal.code, outcome.refusal.message);
}

function mapGenerationError(error: unknown): never {
  if (error instanceof RemoteError && error.code === "not_found") {
    throw new DaemonCommandError("not_found", error.message, { cause: error });
  }
  throw error;
}

export function executionCommands(
  deps: ExecutionCommandDeps
): ExecutionCommandHandlers {
  const { workspaceCall } = deps;

  async function call(
    command: CommandMethod,
    workspace: string,
    method: WorkspaceMethod,
    rest: Record<string, unknown>
  ): Promise<unknown> {
    try {
      return await workspaceCall(workspace, method, rest, {
        startsWork: commandStartsWork(command),
      });
    } catch (error) {
      mapGenerationError(error);
    }
  }

  return {
    async "activities.stop"({ activityId, sessionId, workspace }) {
      await call("activities.stop", workspace, WORKSPACE_METHODS.stopActivity, {
        activityId,
        sessionId,
      });
      return null;
    },
    async "dashboard.snapshot"({ workspace }) {
      return (await call(
        "dashboard.snapshot",
        workspace,
        WORKSPACE_METHODS.snapshot,
        {}
      )) as DashboardSnapshot;
    },
    async "feed.answer"({ answer, entryId, workspace }) {
      await call("feed.answer", workspace, WORKSPACE_METHODS.answer, {
        answer,
        entryId,
      });
      return null;
    },
    async "provider.usage"({ force, workspace }) {
      return (await call(
        "provider.usage",
        workspace,
        WORKSPACE_METHODS.providerUsage,
        {
          ...(force === undefined ? {} : { force }),
        }
      )) as ProviderUsageReport;
    },
    async "runs.abort"({ runId, workspace }) {
      await call("runs.abort", workspace, WORKSPACE_METHODS.cancel, { runId });
      return null;
    },
    async "runs.cancel"({ runId, workspace }) {
      return (await call(
        "runs.cancel",
        workspace,
        WORKSPACE_METHODS.cancelRun,
        {
          runId,
        }
      )) as RunInfo;
    },
    async "runs.dispatchAgent"({ workspace, ...options }) {
      return (await call(
        "runs.dispatchAgent",
        workspace,
        WORKSPACE_METHODS.dispatchAgent,
        options
      )) as DispatchInfo;
    },
    async "runs.dispatchWorkflow"({ input, key, name, workspace }) {
      return (await call(
        "runs.dispatchWorkflow",
        workspace,
        WORKSPACE_METHODS.dispatchWorkflow,
        {
          input,
          name,
          ...(key === undefined ? {} : { key }),
        }
      )) as DispatchInfo;
    },
    async "runs.launch"({ input, name, workspace }) {
      const runId = (await call(
        "runs.launch",
        workspace,
        WORKSPACE_METHODS.launch,
        {
          input,
          name,
        }
      )) as string;
      return { runId };
    },
    async "runs.pause"({ runId, stepId, workspace }) {
      await call("runs.pause", workspace, WORKSPACE_METHODS.pause, {
        runId,
        stepId,
      });
      return null;
    },
    async "runs.resume"({ prompt, runId, stepId, workspace }) {
      await call("runs.resume", workspace, WORKSPACE_METHODS.resume, {
        ...(prompt === undefined ? {} : { prompt }),
        runId,
        stepId,
      });
      return null;
    },
    async "runs.roll"({ input, name, workspace }) {
      return (await call("runs.roll", workspace, WORKSPACE_METHODS.roll, {
        input,
        name,
      })) as RollResult;
    },
    async "runs.send"({ runId, stepId, target, text, workspace }) {
      await call("runs.send", workspace, WORKSPACE_METHODS.send, {
        runId,
        stepId,
        target,
        text,
      });
      return null;
    },
    async "runs.steer"({ prompt, runId, stepId, workspace }) {
      await call("runs.steer", workspace, WORKSPACE_METHODS.steer, {
        prompt,
        runId,
        stepId,
      });
      return null;
    },
    async "tasks.create"({ tasks, workspace }) {
      const raw = await call(
        "tasks.create",
        workspace,
        WORKSPACE_METHODS.tasks,
        {
          command: { kind: "create", tasks },
        }
      );
      return { tasks: [...unwrapTaskOutcome<"create">(raw)] };
    },
    async "tasks.remove"({ expectedRevision, id, workspace }) {
      const raw = await call(
        "tasks.remove",
        workspace,
        WORKSPACE_METHODS.tasks,
        {
          command: {
            ...(expectedRevision === undefined ? {} : { expectedRevision }),
            id,
            kind: "remove",
          },
        }
      );
      return unwrapTaskOutcome<"remove">(raw);
    },
    async "tasks.update"({ updates, workspace }) {
      const raw = await call(
        "tasks.update",
        workspace,
        WORKSPACE_METHODS.tasks,
        {
          command: { kind: "update", updates },
        }
      );
      return { tasks: [...unwrapTaskOutcome<"update">(raw)] };
    },
    async "triggers.delete"({ triggerId, workspace }) {
      await call(
        "triggers.delete",
        workspace,
        WORKSPACE_METHODS.deleteTrigger,
        {
          triggerId,
        }
      );
      return null;
    },
    async "triggers.setEnabled"({ enabled, triggerId, workspace }) {
      await call(
        "triggers.setEnabled",
        workspace,
        WORKSPACE_METHODS.setTriggerEnabled,
        {
          enabled,
          triggerId,
        }
      );
      return null;
    },
    async "workspaces.describe"({ id }) {
      return (await call(
        "workspaces.describe",
        id,
        WORKSPACE_METHODS.describe,
        {}
      )) as WorkspaceConfig;
    },
  };
}
