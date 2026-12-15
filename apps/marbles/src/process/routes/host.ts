import { TaskError } from "@foundry/tasks";
import type { ActivityRecord } from "~/lib/sandbox/activities";
import type { LiveRun } from "~/model/dashboard";
import { RunNotFoundError } from "~/model/errors";
import { type CommandHandlers, DaemonCommandError } from "~/process/contract";
import type { GenerationHost } from "~/workspace/host";

export interface HostCommandDeps {
  hostFor(id: string, allowDetaching: boolean): Promise<GenerationHost>;
  snapshotLiveWork(workspaceId: string): Promise<{
    readonly activities: readonly ActivityRecord[];
    readonly runs: readonly LiveRun[];
  }>;
}

const commandError = (
  code: ConstructorParameters<typeof DaemonCommandError>[0],
  message: string,
  cause: unknown
) => new DaemonCommandError(code, message, { cause });

async function mapTask<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof TaskError) {
      throw commandError(error.code, error.message, error);
    }
    throw error;
  }
}

export function hostCommands(deps: HostCommandDeps) {
  const live = (id: string) => deps.hostFor(id, false);
  const control = (id: string) => deps.hostFor(id, true);
  const runNull =
    <P extends { readonly workspace: string }>(
      allowDetaching: boolean,
      fn: (host: GenerationHost, params: P) => Promise<unknown>
    ) =>
    async (params: P): Promise<null> => {
      await fn(await deps.hostFor(params.workspace, allowDetaching), params);
      return null;
    };

  return {
    "activities.stop": runNull(true, (h, p) =>
      h.actions.runs.stopActivity(p.sessionId, p.activityId)
    ),
    "dashboard.snapshot": async ({ workspace }) => {
      await live(workspace);
      const { activities, runs } = await deps.snapshotLiveWork(workspace);
      return await (await live(workspace)).snapshot(runs, activities);
    },
    "feed.answer": runNull(true, (h, p) =>
      h.actions.answer(
        p.entryId,
        p.answer,
        p.expectedRevision === undefined && p.suspensionId === undefined
          ? undefined
          : {
              ...(p.expectedRevision === undefined
                ? {}
                : { expectedRevision: p.expectedRevision }),
              ...(p.suspensionId === undefined
                ? {}
                : { suspensionId: p.suspensionId }),
            }
      )
    ),
    "provider.usage": async ({ force, workspace }) =>
      await (await live(workspace)).providerUsage({ force: force === true }),
    "runs.abort": runNull(true, (h, p) => h.actions.runs.cancel(p.runId)),
    "runs.cancel": async ({ runId, workspace }) => {
      try {
        return await (await control(workspace)).cancelRun(runId);
      } catch (error) {
        if (error instanceof RunNotFoundError) {
          throw commandError("not_found", error.message, error);
        }
        throw error;
      }
    },
    "runs.dispatchAgent": async ({ workspace, ...options }) =>
      await (await live(workspace)).dispatchAgent(options),
    "runs.dispatchWorkflow": async ({ input, key, name, workspace }) =>
      await (await live(workspace)).dispatchWorkflow(
        name,
        input,
        key === undefined ? {} : { key }
      ),
    "runs.launch": async ({ input, name, workspace }) => ({
      runId: await (await live(workspace)).actions.launch(name, input),
    }),
    "runs.pause": runNull(true, (h, p) =>
      h.actions.runs.pause(p.runId, p.stepId)
    ),
    "runs.resume": runNull(false, (h, p) =>
      h.actions.runs.resume(p.runId, p.stepId, p.prompt)
    ),
    "runs.roll": async ({ input, name, workspace }) =>
      await (await live(workspace)).roll(name, input),
    "runs.send": runNull(true, (h, p) =>
      h.actions.runs.send(p.runId, p.stepId, { target: p.target, text: p.text })
    ),
    "runs.steer": runNull(true, (h, p) =>
      h.actions.runs.steer(p.runId, p.stepId, p.prompt)
    ),
    "tasks.create": async ({ tasks, workspace }) => ({
      tasks: [
        ...(await mapTask(
          (await live(workspace)).tasks({ kind: "create", tasks })
        )),
      ],
    }),
    "tasks.remove": async ({ expectedRevision, id, workspace }) =>
      await mapTask(
        (await live(workspace)).tasks({
          ...(expectedRevision === undefined ? {} : { expectedRevision }),
          id,
          kind: "remove",
        })
      ),
    "tasks.update": async ({ updates, workspace }) => ({
      tasks: [
        ...(await mapTask(
          (await live(workspace)).tasks({ kind: "update", updates })
        )),
      ],
    }),
    "triggers.delete": runNull(false, (h, p) =>
      h.actions.runs.deleteTrigger(p.triggerId)
    ),
    "triggers.setEnabled": runNull(false, (h, p) =>
      h.actions.runs.setTriggerEnabled(p.triggerId, p.enabled)
    ),
    "workspaces.describe": async ({ id }) => await (await live(id)).describe(),
  } satisfies Partial<CommandHandlers>;
}
