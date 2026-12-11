import type {
  SDKMessage,
  SDKTaskNotificationMessage,
  SDKTaskProgressMessage,
  SDKTaskStartedMessage,
  SDKTaskUpdatedMessage,
  SessionCronSummary,
  StopHookInput,
  SubagentStartHookInput,
  SubagentStopHookInput,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  AgentInput,
  AgentOutput,
  BashInput,
  BashOutput,
  CronCreateInput,
  CronCreateOutput,
  CronDeleteInput,
  CronDeleteOutput,
  MonitorInput,
  MonitorOutput,
  ScheduleWakeupInput,
  ScheduleWakeupOutput,
  TaskStopInput,
  TaskStopOutput,
} from "@anthropic-ai/claude-agent-sdk/sdk-tools";
import {
  type HarnessActivity,
  isActivityActiveStatus,
  isActivityTerminalStatus,
  stopUnavailable,
} from "@foundry/core/agents";
import {
  type ActivityStatus,
  activityStatus,
  createNativeActivities,
} from "../harness/native-activity";
import { nonEmpty, record } from "../harness/payload";
import type { DriverRun } from "../harness/tool-report";

type BackgroundTasksChangedMessage = Extract<
  SDKMessage,
  { type: "system"; subtype: "background_tasks_changed" }
>;
type BackgroundTasksChangedEntry =
  BackgroundTasksChangedMessage["tasks"][number];
type HookBackgroundTaskSummary = NonNullable<
  StopHookInput["background_tasks"]
>[number];
type ClaudeTaskMessage =
  | SDKTaskNotificationMessage
  | SDKTaskProgressMessage
  | SDKTaskStartedMessage
  | SDKTaskUpdatedMessage;
type ClaudeActivityHookInput =
  | Partial<StopHookInput>
  | Partial<SubagentStartHookInput>
  | Partial<SubagentStopHookInput>;
type ClaudeCompletedAgentOutput = Partial<
  Extract<AgentOutput, { status: "completed" }>
> & { status: "completed" };
type ClaudeAsyncAgentOutput = Partial<
  Extract<AgentOutput, { status: "async_launched" }>
> & { status: "async_launched" };
type ClaudeAgentLaunchOutput =
  | ClaudeCompletedAgentOutput
  | ClaudeAsyncAgentOutput;

const CLAUDE_TASK_STATUS: Record<string, ActivityStatus> = {
  completed: "complete",
  failed: "failed",
  killed: "cancelled",
  paused: "waiting",
  pending: "waiting",
  running: "running",
  stopped: "cancelled",
};

const CLAUDE_BACKGROUND_POPULATION = "background-tasks";
const CLAUDE_SESSION_CRON_POPULATION = "session-crons";
const CLAUDE_SCHEDULE_STOP_REASON =
  "Claude Code does not expose a control to stop native schedules.";
const CLAUDE_TURN_ENDED_REASON = "Claude Code turn is no longer active.";
const CLAUDE_CLOSED_REASON = "Claude Code session is closed.";
const CLAUDE_SUBAGENT_STOPPED_REASON = "Subagent is no longer running.";
const SCHEDULE_WAKEUP_KEY = "schedule-wakeup";
const SDK_CLIP_MARKER = "… [+";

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
  const wakeupCronIds = new Set<string>();

  const suppressAmbientTask = async (taskId: string) => {
    const firstAmbient = !ambientTasks.has(taskId);
    ambientTasks.add(taskId);
    if (!firstAmbient) {
      return;
    }
    const existing = ledger.get(taskId);
    if (existing === undefined || isActivityTerminalStatus(existing.status)) {
      return;
    }
    await ledger.publish(taskId, {
      endedAt: ledger.now(),
      status: "cancelled",
    });
  };

  const publishBackgroundEntry = async (
    value: unknown,
    liveKeys: Set<string>
  ) => {
    const entry = record(value) as Partial<BackgroundTasksChangedEntry>;
    if (typeof entry.task_id !== "string") {
      return;
    }
    if (entry.ambient === true || ambientTasks.has(entry.task_id)) {
      await suppressAmbientTask(entry.task_id);
      return;
    }
    liveKeys.add(entry.task_id);
    const existing = ledger.get(entry.task_id);
    const title = nonEmpty(entry.description);
    const executionOrder = nonEmpty(entry.run_id);
    await ledger.publish(
      entry.task_id,
      {
        kind: claudeTaskKind(
          entry.task_type,
          entry.subagent_type,
          existing?.kind
        ),
        ...(typeof entry.parent_task_id === "string"
          ? { parentId: ledger.id(entry.parent_task_id) }
          : {}),
        status: existing?.status === "waiting" ? "waiting" : "running",
        stop: { available: true },
        ...(title ? { title } : {}),
      },
      {
        ...(executionOrder === undefined ? {} : { executionOrder }),
        population: CLAUDE_BACKGROUND_POPULATION,
      }
    );
  };

  const backgroundTasksChanged = async (
    data: Partial<BackgroundTasksChangedMessage>
  ) => {
    if (!Array.isArray(data.tasks)) {
      return;
    }
    const liveKeys = new Set<string>();
    for (const value of data.tasks) {
      await publishBackgroundEntry(value, liveKeys);
    }
    await ledger.snapshot(CLAUDE_BACKGROUND_POPULATION, liveKeys);
  };

  const publishHookBackgroundTask = async (
    value: unknown,
    liveKeys: Set<string>
  ) => {
    const entry = record(value) as Partial<HookBackgroundTaskSummary>;
    if (typeof entry.id !== "string" || ambientTasks.has(entry.id)) {
      return;
    }
    const existing = ledger.get(entry.id);
    const status =
      typeof entry.status === "string"
        ? activityStatus(entry.status, CLAUDE_TASK_STATUS)
        : (existing?.status ?? "running");
    const active = isActivityActiveStatus(status);
    if (active) {
      liveKeys.add(entry.id);
    }
    const command = nonEmpty(entry.command);
    const title = nonEmpty(entry.description);
    await ledger.publish(
      entry.id,
      {
        ...(command ? { command } : {}),
        kind: claudeTaskKind(entry.type, entry.agent_type, existing?.kind),
        status,
        ...(active ? { stop: { available: true } } : {}),
        ...(title ? { title } : {}),
      },
      active ? { population: CLAUDE_BACKGROUND_POPULATION } : undefined
    );
  };

  const hookBackgroundTasks = async (data: ClaudeActivityHookInput) => {
    if (!("background_tasks" in data && Array.isArray(data.background_tasks))) {
      return;
    }
    const liveKeys = new Set<string>();
    for (const value of data.background_tasks) {
      await publishHookBackgroundTask(value, liveKeys);
    }
    await ledger.snapshot(CLAUDE_BACKGROUND_POPULATION, liveKeys);
  };

  const resolveCronKey = (cron: Partial<SessionCronSummary>): string => {
    const cronId = String(cron.id);
    if (wakeupCronIds.has(cronId)) {
      return SCHEDULE_WAKEUP_KEY;
    }
    const directKey = `cron:${cronId}`;
    if (
      !ledger.has(directKey) &&
      matchesPendingWakeup(ledger.get(SCHEDULE_WAKEUP_KEY), cron)
    ) {
      wakeupCronIds.add(cronId);
      return SCHEDULE_WAKEUP_KEY;
    }
    return directKey;
  };

  const publishSessionCron = async (value: unknown, liveKeys: Set<string>) => {
    const cron = record(value) as Partial<SessionCronSummary>;
    const schedule = nonEmpty(cron.schedule);
    if (typeof cron.id !== "string" || schedule === undefined) {
      return;
    }
    const key = resolveCronKey(cron);
    const existing = ledger.get(key);
    const durable = existing?.lifetime === "sandbox";
    if (!durable) {
      liveKeys.add(key);
    }
    const update = buildSessionCronUpdate(
      cron,
      cron.id,
      schedule,
      key === SCHEDULE_WAKEUP_KEY,
      durable,
      existing
    );
    await ledger.publish(
      key,
      update,
      durable ? undefined : { population: CLAUDE_SESSION_CRON_POPULATION }
    );
  };

  const schedules = async (data: Record<string, unknown>) => {
    if (!Array.isArray(data.session_crons)) {
      return;
    }
    const liveKeys = new Set<string>();
    for (const value of data.session_crons) {
      await publishSessionCron(value, liveKeys);
    }
    await ledger.snapshot(CLAUDE_SESSION_CRON_POPULATION, liveKeys);
  };

  const agentTool = async (data: Record<string, unknown>) => {
    const parsed = parseAgentToolEvent(data, ambientTasks);
    if (parsed === undefined) {
      return;
    }
    await ledger.publish(
      parsed.agentId,
      {
        kind: "subagent",
        ...(typeof data.agent_id === "string"
          ? { parentId: ledger.id(data.agent_id) }
          : {}),
        ...(parsed.prompt ? { prompt: parsed.prompt } : {}),
        status: parsed.completed ? "complete" : "running",
        ...(parsed.completed ? {} : { stop: { available: true } }),
        ...(parsed.title ? { title: parsed.title } : {}),
      },
      parsed.completed
        ? undefined
        : { population: CLAUDE_BACKGROUND_POPULATION }
    );
  };

  const bashTool = async (
    input: Partial<BashInput>,
    output: Partial<BashOutput>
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
    await ledger.publish(
      output.backgroundTaskId,
      {
        ...(command ? { command } : {}),
        ...(timeout === undefined ? {} : { deadline: ledger.now() + timeout }),
        kind: "task",
        status: "running",
        stop: { available: true },
        title,
      },
      { population: CLAUDE_BACKGROUND_POPULATION }
    );
  };

  const monitorTool = async (
    input: Partial<MonitorInput>,
    output: Partial<MonitorOutput>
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
      output.persistent !== true && timeoutMs !== undefined
        ? ledger.now() + timeoutMs
        : undefined;
    await ledger.publish(
      output.taskId,
      {
        ...(command ? { command } : {}),
        ...(deadline === undefined ? {} : { deadline }),
        kind: "watch",
        status: "running",
        stop: { available: true },
        title: nonEmpty(input.description) ?? "Native monitor",
      },
      { population: CLAUDE_BACKGROUND_POPULATION }
    );
  };

  const cronCreateTool = async (
    input: Partial<CronCreateInput>,
    output: Partial<CronCreateOutput>
  ) => {
    if (typeof output.id !== "string") {
      return;
    }
    const durable = output.durable === true;
    const schedule = nonEmpty(input.cron);
    const prompt = nonEmpty(input.prompt);
    const deadline = positiveNumber(output.nextFireAt);
    await ledger.publish(
      `cron:${output.id}`,
      {
        ...(deadline === undefined ? {} : { deadline }),
        kind: "schedule",
        lifetime: durable ? "sandbox" : "session",
        nativeId: output.id,
        ...(prompt ? { prompt } : {}),
        ...(schedule ? { schedule } : {}),
        status: "waiting",
        stop: stopUnavailable(CLAUDE_SCHEDULE_STOP_REASON),
        title: nonEmpty(output.humanSchedule) ?? schedule ?? "Native schedule",
      },
      durable ? undefined : { population: CLAUDE_SESSION_CRON_POPULATION }
    );
  };

  const cronDeleteTool = async (
    input: Partial<CronDeleteInput>,
    output: Partial<CronDeleteOutput>
  ) => {
    const cronId = nonEmpty(output.id) ?? nonEmpty(input.id);
    if (!cronId) {
      return;
    }
    const key = wakeupCronIds.has(cronId)
      ? SCHEDULE_WAKEUP_KEY
      : `cron:${cronId}`;
    const existing = ledger.get(key);
    if (existing === undefined) {
      if (output.endedLoopWakeup === true && ledger.has(SCHEDULE_WAKEUP_KEY)) {
        wakeupCronIds.clear();
        await ledger.publish(SCHEDULE_WAKEUP_KEY, {
          endedAt: ledger.now(),
          status: "cancelled",
        });
      }
      return;
    }
    if (key === SCHEDULE_WAKEUP_KEY) {
      wakeupCronIds.delete(cronId);
    }
    await ledger.publish(key, {
      endedAt: ledger.now(),
      status: "cancelled",
    });
  };

  const taskStopTool = async (
    input: Partial<TaskStopInput>,
    output: Partial<TaskStopOutput>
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
      ...(command ? { command } : {}),
      endedAt: ledger.now(),
      kind: claudeTaskKind(output.task_type, undefined, existing?.kind),
      status: "cancelled",
      ...(summary ? { summary } : {}),
      title: existing?.title ?? command ?? "Stopped task",
    });
  };

  const scheduleWakeupTool = async (
    input: Partial<ScheduleWakeupInput>,
    output: Partial<ScheduleWakeupOutput>
  ) => {
    const existing = ledger.get(SCHEDULE_WAKEUP_KEY);
    if (input.stop === true || output.stopped === true) {
      wakeupCronIds.clear();
      if (existing === undefined) {
        return;
      }
      await ledger.publish(SCHEDULE_WAKEUP_KEY, {
        endedAt: ledger.now(),
        status: "cancelled",
        summary: nonEmpty(input.reason) ?? "Scheduled wakeup stopped",
      });
      return;
    }
    await ledger.publish(
      SCHEDULE_WAKEUP_KEY,
      buildScheduleWakeupUpdate(input, output, ledger.now()),
      { population: CLAUDE_SESSION_CRON_POPULATION }
    );
  };

  const publishTaskMessage = async (
    taskId: string,
    data: Partial<ClaudeTaskMessage> & Record<string, unknown>
  ) => {
    const patch = record(data.patch) as Partial<SDKTaskUpdatedMessage["patch"]>;
    const existing = ledger.get(taskId);
    const status = resolveTaskMessageStatus(data, patch, existing?.status);
    const endedAt = positiveNumber(patch.end_time);
    const prompt = nonEmpty(data.prompt);
    const summary = nonEmpty(data.summary ?? patch.error);
    const title = nonEmpty(data.description ?? patch.description);
    const options = taskMessageObservationOptions(data, patch);
    await ledger.publish(
      taskId,
      {
        ...(endedAt === undefined ? {} : { endedAt }),
        kind: claudeTaskKind(
          data.task_type,
          data.subagent_type,
          existing?.kind
        ),
        ...(typeof data.parent_task_id === "string"
          ? { parentId: ledger.id(data.parent_task_id) }
          : {}),
        ...(prompt ? { prompt } : {}),
        status,
        ...(isActivityActiveStatus(status)
          ? { stop: { available: true } }
          : {}),
        ...(summary ? { summary } : {}),
        ...(title ? { title } : {}),
      },
      options
    );
  };

  return {
    close: () => ledger.close(CLAUDE_CLOSED_REASON),
    endTurn: () =>
      ledger.close(CLAUDE_TURN_ENDED_REASON, { preserveDurable: true }),
    async hook(data: Record<string, unknown>) {
      const hookData = data as ClaudeActivityHookInput;
      await schedules(data);
      await hookBackgroundTasks(hookData);
      if (
        (hookData.hook_event_name !== "SubagentStart" &&
          hookData.hook_event_name !== "SubagentStop") ||
        typeof hookData.agent_id !== "string" ||
        ambientTasks.has(hookData.agent_id)
      ) {
        return;
      }
      const starting = hookData.hook_event_name === "SubagentStart";
      const existing = ledger.get(hookData.agent_id);
      await ledger.publish(hookData.agent_id, {
        kind: "subagent",
        status: starting ? "running" : "unknown",
        stop: starting
          ? { available: true }
          : stopUnavailable(CLAUDE_SUBAGENT_STOPPED_REASON),
        title:
          nonEmpty(hookData.agent_type) ??
          (starting ? "Subagent" : (existing?.title ?? "Subagent")),
      });
    },
    id: ledger.id,
    async message(data: Record<string, unknown>) {
      if (data.type !== "system") {
        return;
      }
      if (data.subtype === "background_tasks_changed") {
        await backgroundTasksChanged(
          data as Partial<BackgroundTasksChangedMessage>
        );
        return;
      }
      if (typeof data.task_id !== "string") {
        return;
      }
      if (
        data.ambient === true ||
        record(data.patch).ambient === true ||
        ambientTasks.has(data.task_id)
      ) {
        await suppressAmbientTask(data.task_id);
        return;
      }
      if (!CLAUDE_TASK_MESSAGE_SUBTYPES.has(String(data.subtype))) {
        return;
      }
      await publishTaskMessage(
        data.task_id,
        data as Partial<ClaudeTaskMessage> & Record<string, unknown>
      );
    },
    schedules,
    setRun: ledger.setRun,
    taskId: ledger.taskId,
    async tool(data: Record<string, unknown>) {
      await agentTool(data);
      const output = record(data.tool_response);
      const input = record(data.tool_input);
      if (data.tool_name === "Bash") {
        await bashTool(
          input as Partial<BashInput>,
          output as Partial<BashOutput>
        );
      }
      if (data.tool_name === "Monitor") {
        await monitorTool(
          input as Partial<MonitorInput>,
          output as Partial<MonitorOutput>
        );
      }
      if (data.tool_name === "CronCreate") {
        await cronCreateTool(
          input as Partial<CronCreateInput>,
          output as Partial<CronCreateOutput>
        );
      }
      if (data.tool_name === "CronDelete") {
        await cronDeleteTool(
          input as Partial<CronDeleteInput>,
          output as Partial<CronDeleteOutput>
        );
      }
      if (data.tool_name === "TaskStop") {
        await taskStopTool(
          input as Partial<TaskStopInput>,
          output as Partial<TaskStopOutput>
        );
      }
      if (data.tool_name === "ScheduleWakeup") {
        await scheduleWakeupTool(
          input as Partial<ScheduleWakeupInput>,
          output as Partial<ScheduleWakeupOutput>
        );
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

function buildSessionCronUpdate(
  cron: Partial<SessionCronSummary>,
  cronId: string,
  schedule: string,
  correlatedWakeup: boolean,
  durable: boolean,
  existing: HarnessActivity | undefined
) {
  const prompt = nonEmpty(cron.prompt);
  const keepExistingPrompt = correlatedWakeup && existing?.prompt !== undefined;
  return {
    kind: "schedule" as const,
    lifetime: durable ? ("sandbox" as const) : ("session" as const),
    nativeId: correlatedWakeup ? SCHEDULE_WAKEUP_KEY : cronId,
    ...(prompt && !keepExistingPrompt ? { prompt } : {}),
    schedule: correlatedWakeup ? (existing?.schedule ?? schedule) : schedule,
    status: "waiting" as const,
    stop: stopUnavailable(CLAUDE_SCHEDULE_STOP_REASON),
    summary:
      cron.recurring === true
        ? "Recurring native session schedule"
        : "Native session wakeup",
    title: existing?.title ?? schedule,
  };
}

function parseAgentToolEvent(
  data: Record<string, unknown>,
  ambientTasks: ReadonlySet<string>
):
  | {
      readonly agentId: string;
      readonly completed: boolean;
      readonly prompt: string | undefined;
      readonly title: string | undefined;
    }
  | undefined {
  const rawOutput = record(data.tool_response);
  if (
    !["Agent", "Task"].includes(String(data.tool_name)) ||
    typeof rawOutput.agentId !== "string" ||
    ambientTasks.has(rawOutput.agentId)
  ) {
    return undefined;
  }
  if (
    rawOutput.status !== "completed" &&
    rawOutput.status !== "async_launched"
  ) {
    return undefined;
  }
  const output = rawOutput as ClaudeAgentLaunchOutput;
  const input = record(data.tool_input) as Partial<AgentInput>;
  const outputTitle =
    output.status === "completed"
      ? nonEmpty(output.agentType)
      : nonEmpty(output.description);
  return {
    agentId: rawOutput.agentId,
    completed: output.status === "completed",
    prompt: nonEmpty(input.prompt) ?? nonEmpty(output.prompt),
    title: outputTitle ?? nonEmpty(input.description),
  };
}

function buildScheduleWakeupUpdate(
  input: Partial<ScheduleWakeupInput>,
  output: Partial<ScheduleWakeupOutput>,
  now: number
) {
  const delaySeconds =
    positiveNumber(output.clampedDelaySeconds) ??
    positiveNumber(input.delaySeconds);
  const deadline =
    positiveNumber(output.scheduledFor) ??
    (delaySeconds === undefined ? undefined : now + delaySeconds * 1000);
  const schedule =
    delaySeconds === undefined ? undefined : `in ${String(delaySeconds)}s`;
  const reason = nonEmpty(input.reason);
  const prompt = nonEmpty(input.prompt);
  const fallbackTitle =
    schedule === undefined ? "Scheduled wakeup" : `Wakeup ${schedule}`;
  return {
    ...(deadline === undefined ? {} : { deadline }),
    kind: "schedule" as const,
    lifetime: "session" as const,
    nativeId: SCHEDULE_WAKEUP_KEY,
    ...(prompt ? { prompt } : {}),
    ...(schedule ? { schedule } : {}),
    status: "waiting" as const,
    stop: stopUnavailable(CLAUDE_SCHEDULE_STOP_REASON),
    summary: "Native session wakeup",
    title: reason ?? fallbackTitle,
  };
}

function matchesPendingWakeup(
  wakeup: HarnessActivity | undefined,
  cron: Partial<SessionCronSummary>
): boolean {
  if (
    wakeup === undefined ||
    cron.recurring !== false ||
    (wakeup.status !== "waiting" && wakeup.status !== "unknown")
  ) {
    return false;
  }
  if (wakeup.prompt === undefined) {
    return true;
  }
  const cronPrompt = nonEmpty(cron.prompt);
  if (cronPrompt === undefined) {
    return false;
  }
  if (cronPrompt === wakeup.prompt) {
    return true;
  }
  const clipIndex = cronPrompt.indexOf(SDK_CLIP_MARKER);
  return (
    clipIndex > 0 && wakeup.prompt.startsWith(cronPrompt.slice(0, clipIndex))
  );
}

function resolveTaskMessageStatus(
  data: Record<string, unknown>,
  patch: Partial<SDKTaskUpdatedMessage["patch"]>,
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

function taskMessageObservationOptions(
  data: Partial<ClaudeTaskMessage> & Record<string, unknown>,
  patch: Partial<SDKTaskUpdatedMessage["patch"]>
) {
  const executionOrder = nonEmpty(data.run_id);
  const isBackgrounded =
    data.is_backgrounded === true || patch.is_backgrounded === true;
  const reopen =
    data.subtype === "task_started" && executionOrder !== undefined;
  return {
    ...(executionOrder === undefined ? {} : { executionOrder }),
    ...(isBackgrounded ? { population: CLAUDE_BACKGROUND_POPULATION } : {}),
    ...(reopen ? { reopen: true } : {}),
  };
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}
