import type { HarnessActivity } from "@foundry/core/agents";
import {
  type ActivityStatus,
  activityStatus,
  createNativeActivities,
  isActiveStatus,
  stopUnavailable,
} from "../harness/native-activity";
import { record } from "../harness/payload";
import type { DriverRun } from "../harness/tool-report";

const CLAUDE_TASK_STATUS: Record<string, ActivityStatus> = {
  completed: "complete",
  failed: "failed",
  killed: "cancelled",
  paused: "waiting",
  pending: "waiting",
  running: "running",
  stopped: "cancelled",
};

const CLAUDE_SCHEDULE_STOP_REASON =
  "Claude Code does not expose a control to stop native schedules.";
const CLAUDE_TURN_ENDED_REASON = "Claude Code turn is no longer active.";
const CLAUDE_CLOSED_REASON = "Claude Code session is closed.";
const CLAUDE_SUBAGENT_STOPPED_REASON = "Subagent is no longer running.";
const SCHEDULE_WAKEUP_KEY = "schedule-wakeup";

export type ClaudeActivities = ReturnType<typeof createClaudeActivities>;

export function createClaudeActivities(
  initialRun: DriverRun,
  clock: () => number = Date.now
) {
  const ledger = createNativeActivities(
    initialRun,
    initialRun.sessionId,
    clock
  );
  const ambientTasks = new Set<string>();
  const foregroundTasks = new Set<string>();

  const reconcileBackground = async (liveIds: ReadonlySet<string>) => {
    const entries = [...ledger.entries()];
    for (const [nativeKey, activity] of entries) {
      if (
        !isActiveStatus(activity.status) ||
        activity.kind === "schedule" ||
        foregroundTasks.has(nativeKey) ||
        liveIds.has(nativeKey)
      ) {
        continue;
      }
      await ledger.publish(nativeKey, {
        actions: [],
        endedAt: ledger.now(),
        status: "complete",
      });
    }
  };

  const backgroundTasksChanged = async (data: Record<string, unknown>) => {
    if (!Array.isArray(data.tasks)) {
      return;
    }
    const liveIds = new Set<string>();
    for (const value of data.tasks) {
      const entry = record(value);
      if (typeof entry.task_id !== "string") {
        continue;
      }
      if (entry.ambient === true || ambientTasks.has(entry.task_id)) {
        ambientTasks.add(entry.task_id);
        continue;
      }
      foregroundTasks.delete(entry.task_id);
      liveIds.add(entry.task_id);
      const existing = ledger.get(entry.task_id);
      const kind = claudeTaskKind(
        entry.task_type,
        entry.subagent_type,
        existing?.kind
      );
      await ledger.publish(entry.task_id, {
        actions: ["stop"],
        kind,
        ...(typeof entry.parent_task_id === "string"
          ? { parentId: ledger.id(entry.parent_task_id) }
          : {}),
        status: existing?.status === "waiting" ? "waiting" : "running",
        stop: { available: true },
        ...(nonEmpty(entry.description)
          ? { title: nonEmpty(entry.description) }
          : {}),
      });
    }
    await reconcileBackground(liveIds);
  };

  const publishHookBackgroundTask = async (
    value: unknown,
    liveIds: Set<string>
  ) => {
    const entry = record(value);
    if (typeof entry.id !== "string" || ambientTasks.has(entry.id)) {
      return;
    }
    foregroundTasks.delete(entry.id);
    const existing = ledger.get(entry.id);
    const status =
      typeof entry.status === "string"
        ? activityStatus(entry.status, CLAUDE_TASK_STATUS)
        : (existing?.status ?? "running");
    const active = isActiveStatus(status);
    if (active) {
      liveIds.add(entry.id);
    }
    const command = nonEmpty(entry.command);
    const title = nonEmpty(entry.description);
    await ledger.publish(entry.id, {
      actions: active ? ["stop"] : [],
      ...(command ? { command } : {}),
      kind: claudeTaskKind(entry.type, entry.agent_type, existing?.kind),
      status,
      ...(active ? { stop: { available: true } } : {}),
      ...(title ? { title } : {}),
    });
  };

  const hookBackgroundTasks = async (data: Record<string, unknown>) => {
    if (!Array.isArray(data.background_tasks)) {
      return;
    }
    const liveIds = new Set<string>();
    for (const value of data.background_tasks) {
      await publishHookBackgroundTask(value, liveIds);
    }
    await reconcileBackground(liveIds);
  };

  const publishSessionCron = async (value: unknown, liveKeys: Set<string>) => {
    const cron = record(value);
    const schedule = nonEmpty(cron.schedule) ?? nonEmpty(cron.cron);
    if (typeof cron.id !== "string" || schedule === undefined) {
      return;
    }
    const key = `cron:${cron.id}`;
    liveKeys.add(key);
    const existing = ledger.get(key);
    const prompt = nonEmpty(cron.prompt);
    await ledger.publish(key, {
      actions: [],
      kind: "schedule",
      lifetime:
        cron.durable === true ? "sandbox" : (existing?.lifetime ?? "session"),
      nativeId: cron.id,
      ...(prompt ? { prompt } : {}),
      schedule,
      status: "waiting",
      stop: stopUnavailable(CLAUDE_SCHEDULE_STOP_REASON),
      summary:
        cron.recurring === true
          ? "Recurring native session schedule"
          : "Native session wakeup",
      title: existing?.title ?? schedule,
    });
  };

  const reconcileSessionCrons = async (liveKeys: ReadonlySet<string>) => {
    for (const [nativeKey, activity] of [...ledger.entries()]) {
      if (
        activity.kind === "schedule" &&
        activity.lifetime === "session" &&
        isActiveStatus(activity.status) &&
        nativeKey.startsWith("cron:") &&
        !liveKeys.has(nativeKey)
      ) {
        await ledger.publish(nativeKey, {
          actions: [],
          endedAt: ledger.now(),
          status: "complete",
        });
      }
    }
  };

  const schedules = async (data: Record<string, unknown>) => {
    if (!Array.isArray(data.session_crons)) {
      return;
    }
    const liveKeys = new Set<string>();
    for (const value of data.session_crons) {
      await publishSessionCron(value, liveKeys);
    }
    await reconcileSessionCrons(liveKeys);
  };

  const agentTool = async (data: Record<string, unknown>) => {
    const output = record(data.tool_response);
    const input = record(data.tool_input);
    if (
      !["Agent", "Task"].includes(String(data.tool_name)) ||
      typeof output.agentId !== "string"
    ) {
      return;
    }
    if (ambientTasks.has(output.agentId)) {
      return;
    }
    if (!["completed", "async_launched"].includes(String(output.status))) {
      return;
    }
    const completed = output.status === "completed";
    const title = nonEmpty(output.agentType) ?? nonEmpty(input.description);
    await ledger.publish(output.agentId, {
      actions: completed ? [] : ["stop"],
      kind: "subagent",
      ...(typeof data.agent_id === "string"
        ? { parentId: ledger.id(data.agent_id) }
        : {}),
      ...(nonEmpty(input.prompt) ? { prompt: nonEmpty(input.prompt) } : {}),
      status: completed ? "complete" : "running",
      ...(completed ? {} : { stop: { available: true } }),
      ...(title ? { title } : {}),
    });
  };

  const bashTool = async (
    input: Record<string, unknown>,
    output: Record<string, unknown>
  ) => {
    if (typeof output.backgroundTaskId !== "string") {
      return;
    }
    if (ambientTasks.has(output.backgroundTaskId)) {
      return;
    }
    const command = nonEmpty(input.command);
    const title =
      nonEmpty(input.description) ?? command ?? "Background command";
    const timeout = positiveNumber(input.timeout);
    await ledger.publish(output.backgroundTaskId, {
      actions: ["stop"],
      ...(command ? { command } : {}),
      ...(timeout === undefined ? {} : { deadline: ledger.now() + timeout }),
      kind: "task",
      status: "running",
      stop: { available: true },
      title,
    });
  };

  const monitorTool = async (
    input: Record<string, unknown>,
    output: Record<string, unknown>
  ) => {
    if (typeof output.taskId !== "string") {
      return;
    }
    if (ambientTasks.has(output.taskId)) {
      return;
    }
    const command = nonEmpty(input.command) ?? nonEmpty(record(input.ws).url);
    const timeoutMs =
      positiveNumber(output.timeoutMs) ?? positiveNumber(input.timeout_ms);
    const deadline =
      output.persistent !== true &&
      input.persistent !== true &&
      timeoutMs !== undefined
        ? ledger.now() + timeoutMs
        : undefined;
    await ledger.publish(output.taskId, {
      actions: ["stop"],
      ...(command ? { command } : {}),
      ...(deadline === undefined ? {} : { deadline }),
      kind: "watch",
      status: "running",
      stop: { available: true },
      title: nonEmpty(input.description) ?? "Native monitor",
    });
  };

  const cronCreateTool = async (
    input: Record<string, unknown>,
    output: Record<string, unknown>
  ) => {
    if (typeof output.id !== "string") {
      return;
    }
    const schedule = nonEmpty(input.cron);
    const prompt = nonEmpty(input.prompt);
    const deadline = positiveNumber(output.nextFireAt);
    await ledger.publish(`cron:${output.id}`, {
      actions: [],
      ...(deadline === undefined ? {} : { deadline }),
      kind: "schedule",
      lifetime:
        output.durable === true || input.durable === true
          ? "sandbox"
          : "session",
      nativeId: output.id,
      ...(prompt ? { prompt } : {}),
      ...(schedule ? { schedule } : {}),
      status: "waiting",
      stop: stopUnavailable(CLAUDE_SCHEDULE_STOP_REASON),
      title: nonEmpty(output.humanSchedule) ?? schedule ?? "Native schedule",
    });
  };

  const cronDeleteTool = async (
    input: Record<string, unknown>,
    output: Record<string, unknown>
  ) => {
    const cronId = nonEmpty(output.id) ?? nonEmpty(input.id);
    if (!cronId) {
      return;
    }
    const key = `cron:${cronId}`;
    const existing = ledger.get(key);
    await ledger.publish(key, {
      actions: [],
      endedAt: ledger.now(),
      kind: "schedule",
      nativeId: cronId,
      status: "cancelled",
      title: existing?.title ?? "Deleted native schedule",
    });
  };

  const taskStopTool = async (
    input: Record<string, unknown>,
    output: Record<string, unknown>
  ) => {
    const taskId =
      nonEmpty(output.task_id) ??
      nonEmpty(input.task_id) ??
      nonEmpty(input.shell_id);
    if (!taskId || ambientTasks.has(taskId)) {
      return;
    }
    const existing = ledger.get(taskId);
    const command = nonEmpty(output.command);
    const summary = nonEmpty(output.message);
    await ledger.publish(taskId, {
      actions: [],
      ...(command ? { command } : {}),
      endedAt: ledger.now(),
      kind: claudeTaskKind(output.task_type, undefined, existing?.kind),
      status: "cancelled",
      ...(summary ? { summary } : {}),
      title: existing?.title ?? command ?? "Stopped task",
    });
  };

  const scheduleWakeupTool = async (
    input: Record<string, unknown>,
    output: Record<string, unknown>
  ) => {
    const existing = ledger.get(SCHEDULE_WAKEUP_KEY);
    if (input.stop === true || output.stopped === true) {
      await ledger.publish(SCHEDULE_WAKEUP_KEY, {
        actions: [],
        endedAt: ledger.now(),
        kind: "schedule",
        lifetime: "session",
        nativeId: SCHEDULE_WAKEUP_KEY,
        status: "cancelled",
        summary: nonEmpty(input.reason) ?? "Scheduled wakeup stopped",
        title: existing?.title ?? "Scheduled wakeup",
      });
      return;
    }
    const delaySeconds =
      positiveNumber(output.clampedDelaySeconds) ??
      positiveNumber(input.delaySeconds);
    const deadline =
      positiveNumber(output.scheduledFor) ??
      (delaySeconds === undefined
        ? undefined
        : ledger.now() + delaySeconds * 1000);
    const schedule =
      delaySeconds === undefined ? undefined : `in ${String(delaySeconds)}s`;
    const reason = nonEmpty(input.reason);
    const prompt = nonEmpty(input.prompt);
    await ledger.publish(SCHEDULE_WAKEUP_KEY, {
      actions: [],
      ...(deadline === undefined ? {} : { deadline }),
      kind: "schedule",
      lifetime: "session",
      nativeId: SCHEDULE_WAKEUP_KEY,
      ...(prompt ? { prompt } : {}),
      ...(schedule ? { schedule } : {}),
      status: "waiting",
      stop: stopUnavailable(CLAUDE_SCHEDULE_STOP_REASON),
      summary: "Native session wakeup",
      title: reason ?? (schedule ? `Wakeup ${schedule}` : "Scheduled wakeup"),
    });
  };

  const publishTaskMessage = async (
    taskId: string,
    data: Record<string, unknown>
  ) => {
    const patch = record(data.patch);
    updateForegroundTracking(taskId, data, patch, foregroundTasks);
    const existing = ledger.get(taskId);
    const status = resolveTaskMessageStatus(data, patch, existing?.status);
    const active = isActiveStatus(status);
    const endedAt = positiveNumber(patch.end_time);
    const prompt = nonEmpty(data.prompt);
    const summary = nonEmpty(data.summary ?? patch.error);
    const title = nonEmpty(data.description ?? patch.description);
    await ledger.publish(taskId, {
      actions: active ? ["stop"] : [],
      ...(endedAt === undefined ? {} : { endedAt }),
      kind: claudeTaskKind(data.task_type, data.subagent_type, existing?.kind),
      ...(typeof data.parent_task_id === "string"
        ? { parentId: ledger.id(data.parent_task_id) }
        : {}),
      ...(prompt ? { prompt } : {}),
      status,
      ...(active ? { stop: { available: true } } : {}),
      ...(summary ? { summary } : {}),
      ...(title ? { title } : {}),
    });
  };

  return {
    close: () => ledger.close(CLAUDE_CLOSED_REASON),
    endTurn: () =>
      ledger.close(CLAUDE_TURN_ENDED_REASON, { preserveDurable: true }),
    async hook(data: Record<string, unknown>) {
      await schedules(data);
      await hookBackgroundTasks(data);
      if (
        typeof data.agent_id !== "string" ||
        ambientTasks.has(data.agent_id)
      ) {
        return;
      }
      const starting = data.hook_event_name === "SubagentStart";
      const existing = ledger.get(data.agent_id);
      await ledger.publish(data.agent_id, {
        actions: starting ? ["stop"] : [],
        kind: "subagent",
        status: starting ? "running" : "unknown",
        stop: starting
          ? { available: true }
          : stopUnavailable(CLAUDE_SUBAGENT_STOPPED_REASON),
        title:
          nonEmpty(data.agent_type) ??
          (starting ? "Subagent" : (existing?.title ?? "Subagent")),
      });
    },
    id: ledger.id,
    async message(data: Record<string, unknown>) {
      if (data.type !== "system") {
        return;
      }
      if (data.subtype === "background_tasks_changed") {
        await backgroundTasksChanged(data);
        return;
      }
      if (typeof data.task_id !== "string") {
        return;
      }
      if (data.ambient === true || ambientTasks.has(data.task_id)) {
        ambientTasks.add(data.task_id);
        return;
      }
      if (!CLAUDE_TASK_MESSAGE_SUBTYPES.has(String(data.subtype))) {
        return;
      }
      await publishTaskMessage(data.task_id, data);
    },
    schedules,
    setRun: ledger.setRun,
    taskId: ledger.taskId,
    async tool(data: Record<string, unknown>) {
      await agentTool(data);
      const output = record(data.tool_response);
      const input = record(data.tool_input);
      if (data.tool_name === "Bash") {
        await bashTool(input, output);
      }
      if (data.tool_name === "Monitor") {
        await monitorTool(input, output);
      }
      if (data.tool_name === "CronCreate") {
        await cronCreateTool(input, output);
      }
      if (data.tool_name === "CronDelete") {
        await cronDeleteTool(input, output);
      }
      if (data.tool_name === "TaskStop") {
        await taskStopTool(input, output);
      }
      if (data.tool_name === "ScheduleWakeup") {
        await scheduleWakeupTool(input, output);
      }
    },
  };
}

const CLAUDE_TASK_MESSAGE_SUBTYPES: ReadonlySet<string> = new Set([
  "task_started",
  "task_progress",
  "task_updated",
  "task_notification",
]);

function updateForegroundTracking(
  taskId: string,
  data: Record<string, unknown>,
  patch: Record<string, unknown>,
  foregroundTasks: Set<string>
): void {
  if (data.subtype === "task_started" && data.is_backgrounded === false) {
    foregroundTasks.add(taskId);
  }
  if (data.is_backgrounded === true || patch.is_backgrounded === true) {
    foregroundTasks.delete(taskId);
  }
}

function resolveTaskMessageStatus(
  data: Record<string, unknown>,
  patch: Record<string, unknown>,
  existingStatus: ActivityStatus | undefined
): ActivityStatus {
  const nativeStatus =
    data.subtype === "task_updated" ? patch.status : data.status;
  if (typeof nativeStatus === "string") {
    return activityStatus(nativeStatus, CLAUDE_TASK_STATUS);
  }
  if (data.subtype === "task_started" || data.subtype === "task_progress") {
    return "running";
  }
  return existingStatus ?? "unknown";
}

function claudeTaskKind(
  taskType: unknown,
  subagentType: unknown,
  existing?: HarnessActivity["kind"]
): HarnessActivity["kind"] {
  if (
    typeof subagentType === "string" ||
    taskType === "local_agent" ||
    taskType === "subagent" ||
    taskType === "remote_agent"
  ) {
    return "subagent";
  }
  if (taskType === "monitor" || taskType === "local_monitor") {
    return "watch";
  }
  return existing ?? "task";
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}
