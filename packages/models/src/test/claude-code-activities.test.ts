import type {
  Options,
  SDKMessage,
  SDKTaskNotificationMessage,
  SDKTaskProgressMessage,
  SDKTaskStartedMessage,
  StopHookInput,
  SubagentStartHookInput,
} from "@anthropic-ai/claude-agent-sdk";
import type {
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
import type {
  HarnessActivity,
  HarnessActivityObservationOptions,
  HarnessActivityPopulationSnapshot,
} from "@foundry/core/agents";
import { describe, expect, it } from "vitest";
import { collect, runOptions } from "./helpers/fake-app-server";
import {
  claudeHook,
  createScriptedClaudeDriver,
  type FakeClaudeQueryHandlers,
} from "./helpers/fake-claude-query";

type BackgroundTasksChangedMessage = Extract<
  SDKMessage,
  { type: "system"; subtype: "background_tasks_changed" }
>;

type ActivityScript = (
  settings: Options,
  emit: (message: SDKMessage) => Promise<void>
) => Promise<string | undefined> | undefined;

interface Observation {
  readonly activity: HarnessActivity;
  readonly options?: HarnessActivityObservationOptions;
}

const UUID = "00000000-0000-4000-8000-000000000001" as const;
const HOOK_BASE = {
  cwd: "/workspace",
  session_id: "sdk-session",
  transcript_path: "/tmp/transcript.jsonl",
};

const taskStarted = (
  task_id: string,
  patch: Partial<SDKTaskStartedMessage>
): SDKTaskStartedMessage => ({
  description: "Task",
  session_id: "sdk-1",
  subtype: "task_started",
  task_id,
  type: "system",
  uuid: UUID,
  ...patch,
});

const taskProgress = (
  task_id: string,
  patch: Partial<SDKTaskProgressMessage>
): SDKTaskProgressMessage => ({
  description: "Progress",
  session_id: "sdk-1",
  subtype: "task_progress",
  task_id,
  type: "system",
  usage: { duration_ms: 5, tool_uses: 1, total_tokens: 5 },
  uuid: UUID,
  ...patch,
});

const taskDone = (
  task_id: string,
  status: SDKTaskNotificationMessage["status"],
  patch: Partial<SDKTaskNotificationMessage> = {}
): SDKTaskNotificationMessage => ({
  output_file: `/tmp/${task_id}`,
  session_id: "sdk-1",
  status,
  subtype: "task_notification",
  summary: "Done",
  task_id,
  type: "system",
  uuid: UUID,
  ...patch,
});

const bgChanged = (
  tasks: BackgroundTasksChangedMessage["tasks"]
): BackgroundTasksChangedMessage => ({
  session_id: "sdk-1",
  subtype: "background_tasks_changed",
  tasks,
  type: "system",
  uuid: UUID,
});

function postToolUse<Input, Output>(
  settings: Options,
  toolName: string,
  toolInput: Input,
  toolResponse: Output
): Promise<unknown> {
  return claudeHook(settings, "PostToolUse", {
    ...HOOK_BASE,
    hook_event_name: "PostToolUse",
    tool_input: toolInput,
    tool_name: toolName,
    tool_response: toolResponse,
    tool_use_id: `use-${toolName}`,
  });
}

const stopHook = (
  settings: Options,
  patch: Partial<StopHookInput>
): Promise<unknown> =>
  claudeHook(settings, "Stop", {
    ...HOOK_BASE,
    hook_event_name: "Stop",
    stop_hook_active: false,
    ...patch,
  } satisfies StopHookInput);

const subagentStartHook = (
  settings: Options,
  agent_id: string,
  agent_type: string
): Promise<unknown> =>
  claudeHook(settings, "SubagentStart", {
    ...HOOK_BASE,
    agent_id,
    agent_type,
    hook_event_name: "SubagentStart",
  } satisfies SubagentStartHookInput);

function activityHarness(
  script: ActivityScript,
  handlers: FakeClaudeQueryHandlers = {}
) {
  const observations: Observation[] = [];
  const snapshots: HarnessActivityPopulationSnapshot[] = [];
  const { driver } = createScriptedClaudeDriver(
    async (settings, { emit }) => {
      const text = await script(settings, emit);
      if (text !== undefined) {
        await emit({
          event: {
            delta: { text, type: "text_delta" },
            index: 0,
            type: "content_block_delta",
          },
          parent_tool_use_id: null,
          type: "stream_event",
        } as never);
      }
    },
    {},
    handlers
  );
  const runTurn = async (sessionId: string) =>
    collect(
      await driver.run(
        runOptions({
          onActivity: async (activity, options) => {
            observations.push({ activity, options });
          },
          onActivitySnapshot: async (snapshot) => {
            snapshots.push(snapshot);
          },
          sessionId,
        })
      )
    );
  const firstOf = (nativeId: string) =>
    observations.find((item) => item.activity.nativeId === nativeId);
  const latestOf = (nativeId: string) =>
    observations.findLast((item) => item.activity.nativeId === nativeId);
  return { driver, firstOf, latestOf, observations, runTurn, snapshots };
}

describe("Claude Code native activities", () => {
  it("tracks stable cross-turn identity, typed fields, authoritative snapshots, ambient filtering, and subagent stopping", async () => {
    const stoppedTasks: string[] = [];
    let turnNumber = 0;
    const h = activityHarness(
      async (settings, emit) => {
        turnNumber += 1;
        if (turnNumber === 1) {
          await emit(
            taskStarted("amb-1", {
              ambient: true,
              description: "Ambient helper",
              task_type: "local_bash",
            })
          );
          await emit(taskProgress("amb-1", { description: "Still ambient" }));
          await emit(
            taskDone("amb-1", "completed", {
              ambient: true,
              summary: "Ambient done",
            })
          );

          await emit(
            taskStarted("fg-1", {
              description: "Foreground worker",
              is_backgrounded: false,
              prompt: "Inspect foreground files",
              run_id: "run-001",
              task_type: "local_agent",
            })
          );
          await emit(
            taskStarted("bg-1", {
              description: "Run test server",
              is_backgrounded: true,
              run_id: "run-001",
              task_type: "local_bash",
            })
          );
          await emit(
            bgChanged([
              {
                ambient: true,
                description: "Ambient background task",
                task_id: "amb-2",
                task_type: "local_bash",
              },
              {
                description: "Run test server",
                run_id: "run-001",
                task_id: "bg-1",
                task_type: "local_bash",
              },
              {
                description: "Tail logs",
                run_id: "run-001",
                task_id: "bg-2",
                task_type: "monitor",
              },
            ])
          );
          await emit(
            bgChanged([
              {
                description: "Run test server",
                run_id: "run-001",
                task_id: "bg-1",
                task_type: "local_bash",
              },
            ])
          );

          await subagentStartHook(settings, "sub-stop", "Explore");
          await h.driver.stopActivity?.(
            h.latestOf("sub-stop")?.activity.id ?? ""
          );

          await postToolUse<BashInput, BashOutput>(
            settings,
            "Bash",
            {
              command: "bun run dev",
              description: "Dev server",
              run_in_background: true,
              timeout: 45_000,
            },
            {
              backgroundTaskId: "bash-1",
              interrupted: false,
              stderr: "",
              stdout: "",
            }
          );
          await postToolUse<MonitorInput, MonitorOutput>(
            settings,
            "Monitor",
            {
              command: "tail -f app.log",
              description: "App log monitor",
              timeout_ms: 120_000,
            },
            { taskId: "mon-1", timeoutMs: 120_000 }
          );
          await postToolUse<MonitorInput, MonitorOutput>(
            settings,
            "Monitor",
            {
              command: "tail -f forever.log",
              description: "Persistent monitor",
              timeout_ms: 120_000,
            },
            { persistent: true, taskId: "mon-persist", timeoutMs: 0 }
          );
          await postToolUse<CronCreateInput, CronCreateOutput>(
            settings,
            "CronCreate",
            {
              cron: "*/10 * * * *",
              durable: true,
              prompt: "Check build health",
            },
            {
              durable: true,
              humanSchedule: "Every 10 minutes",
              id: "cron-durable",
              nextFireAt: 1_900_000_000_000,
              recurring: true,
            }
          );
          await postToolUse<CronCreateInput, CronCreateOutput>(
            settings,
            "CronCreate",
            {
              cron: "*/5 * * * *",
              durable: true,
              prompt: "Fallback session heartbeat",
            },
            {
              durable: false,
              humanSchedule: "Every 5 minutes",
              id: "cron-session",
              recurring: true,
            }
          );
          await stopHook(settings, {
            background_tasks: [
              {
                command: "bun run dev",
                description: "Dev server",
                id: "bash-1",
                status: "running",
                type: "shell",
              },
            ],
            session_crons: [
              {
                id: "cron-durable",
                prompt: "Check build health",
                recurring: true,
                schedule: "*/10 * * * *",
              },
            ],
          });
          return "turn 1";
        }

        await postToolUse<TaskStopInput, TaskStopOutput>(
          settings,
          "TaskStop",
          { task_id: "bg-1" },
          {
            command: "bun run test:watch",
            message: "Stopped background task",
            task_id: "bg-1",
            task_type: "local_bash",
          }
        );
        await postToolUse<CronDeleteInput, CronDeleteOutput>(
          settings,
          "CronDelete",
          { id: "cron-durable" },
          { id: "cron-durable" }
        );
        await postToolUse<CronDeleteInput, CronDeleteOutput>(
          settings,
          "CronDelete",
          { id: "never-seen-cron" },
          { id: "never-seen-cron" }
        );
        return "turn 2";
      },
      {
        stopTask: async (id: string) => {
          stoppedTasks.push(id);
        },
      }
    );

    expect(await h.runTurn("session-stable"), "turn 1 output").toEqual([
      { id: "text-1", text: "turn 1", type: "text-delta" },
    ]);
    expect(
      h.observations.some(
        (item) =>
          item.activity.nativeId === "amb-1" ||
          item.activity.nativeId === "amb-2"
      ),
      "ambient tasks filtered out"
    ).toBe(false);
    expect(stoppedTasks, "subagent stopped via stopTask").toEqual(["sub-stop"]);
    expect(
      h.firstOf("fg-1")?.options,
      "foreground task carries executionOrder, reopen, and no background population"
    ).toEqual({ executionOrder: "run-001", reopen: true });
    expect(
      h.firstOf("bg-1")?.options,
      "background task carries executionOrder, reopen, and background population"
    ).toEqual({
      executionOrder: "run-001",
      population: "background-tasks",
      reopen: true,
    });
    expect(
      h.snapshots.filter((entry) => entry.population === "background-tasks"),
      "background snapshots declare authoritative liveIds"
    ).toEqual([
      {
        liveIds: [
          JSON.stringify(["session-stable", "bg-1"]),
          JSON.stringify(["session-stable", "bg-2"]),
        ],
        population: "background-tasks",
      },
      {
        liveIds: [JSON.stringify(["session-stable", "bg-1"])],
        population: "background-tasks",
      },
      {
        liveIds: [JSON.stringify(["session-stable", "bash-1"])],
        population: "background-tasks",
      },
    ]);
    expect(
      h.firstOf("bash-1")?.activity,
      "background Bash typed fields and stop-derived actions"
    ).toMatchObject({
      actions: ["stop"],
      command: "bun run dev",
      deadline: expect.any(Number),
      kind: "task",
      startedAt: expect.any(Number),
      status: "running",
      stop: { available: true },
    });
    expect(
      h.firstOf("mon-1")?.activity,
      "Monitor typed fields with deadline"
    ).toMatchObject({
      command: "tail -f app.log",
      deadline: expect.any(Number),
      kind: "watch",
      startedAt: expect.any(Number),
    });
    expect(
      h.firstOf("mon-persist")?.activity.deadline,
      "persistent MonitorOutput omits deadline"
    ).toBeUndefined();
    expect(
      h.firstOf("cron-durable")?.activity,
      "durable CronCreate trusts output.durable"
    ).toMatchObject({
      actions: [],
      deadline: 1_900_000_000_000,
      kind: "schedule",
      lifetime: "sandbox",
      prompt: "Check build health",
      schedule: "*/10 * * * *",
      status: "waiting",
      stop: { available: false, reason: expect.any(String) },
    });
    expect(
      h.firstOf("cron-durable")?.options,
      "durable cron does not join session-crons population"
    ).toBeUndefined();
    expect(
      h.firstOf("cron-session")?.activity.lifetime,
      "durable input with durable:false output stays session-scoped"
    ).toBe("session");
    expect(
      h.firstOf("cron-session")?.options,
      "session-scoped cron joins session-crons population"
    ).toEqual({ population: "session-crons" });
    expect(
      h.snapshots.filter((entry) => entry.population === "session-crons"),
      "Stop hook emits authoritative session-crons snapshot excluding durable cron"
    ).toEqual([{ liveIds: [], population: "session-crons" }]);

    const bg1IdTurn1 = h.firstOf("bg-1")?.activity.id;
    const durableIdTurn1 = h.firstOf("cron-durable")?.activity.id;

    expect(await h.runTurn("session-stable"), "turn 2 output").toEqual([
      { id: "text-1", text: "turn 2", type: "text-delta" },
    ]);
    expect(
      h.latestOf("bg-1")?.activity,
      "TaskStop cancels bg-1 with stable id"
    ).toMatchObject({
      actions: [],
      command: "bun run test:watch",
      endedAt: expect.any(Number),
      id: bg1IdTurn1,
      status: "cancelled",
      stop: { available: false, reason: "Activity has already ended." },
      summary: "Stopped background task",
    });
    expect(
      h.latestOf("cron-durable")?.activity,
      "CronDelete cancels durable schedule with stable id"
    ).toMatchObject({
      actions: [],
      endedAt: expect.any(Number),
      id: durableIdTurn1,
      status: "cancelled",
      stop: { available: false, reason: "Activity has already ended." },
    });
    expect(
      h.observations.some(
        (item) => item.activity.nativeId === "never-seen-cron"
      ),
      "CronDelete for unseen cron publishes no phantom activity"
    ).toBe(false);
  });

  it("correlates ScheduleWakeup and Stop hook session_crons into one activity", async () => {
    const h = activityHarness(async (settings) => {
      await postToolUse<ScheduleWakeupInput, ScheduleWakeupOutput>(
        settings,
        "ScheduleWakeup",
        {
          delaySeconds: 180,
          noop: false,
          prompt: "Recheck deploy status",
          reason: "Wait for rollout",
        },
        {
          clampedDelaySeconds: 180,
          scheduledFor: 1_900_000_180_000,
          wasClamped: false,
        }
      );
      await stopHook(settings, {
        session_crons: [
          {
            id: "wake-cron-1",
            prompt: "Recheck deploy status",
            recurring: false,
            schedule: "15 10 2 12 *",
          },
        ],
      });
      await postToolUse<CronDeleteInput, CronDeleteOutput>(
        settings,
        "CronDelete",
        { id: "wake-cron-1" },
        { endedLoopWakeup: true, id: "wake-cron-1" }
      );
      return "done";
    });

    expect(await h.runTurn("session-wake"), "output").toEqual([
      { id: "text-1", text: "done", type: "text-delta" },
    ]);
    expect(
      [...new Set(h.observations.map((entry) => entry.activity.id))],
      "single correlated activity id"
    ).toEqual([JSON.stringify(["session-wake", "schedule-wakeup"])]);
    expect(
      h.snapshots,
      "session_crons snapshot includes the correlated wakeup id"
    ).toEqual([
      {
        liveIds: [JSON.stringify(["session-wake", "schedule-wakeup"])],
        population: "session-crons",
      },
    ]);
    expect(
      h.observations.at(-1)?.activity,
      "CronDelete with hook cron id cancels the correlated wakeup"
    ).toMatchObject({
      actions: [],
      deadline: 1_900_000_180_000,
      nativeId: "schedule-wakeup",
      prompt: "Recheck deploy status",
      status: "cancelled",
      stop: { available: false, reason: "Activity has already ended." },
    });
  });

  it("reopens a resumed task on a newer run_id while rejecting stale frames of an older run", async () => {
    const h = activityHarness(async (_settings, emit) => {
      await emit(
        taskStarted("task-resume", {
          description: "Run 1",
          is_backgrounded: true,
          run_id: "run-001",
          task_type: "local_agent",
        })
      );
      await emit(
        taskDone("task-resume", "completed", {
          run_id: "run-001",
          summary: "Run 1 done",
        })
      );
      await emit(
        taskStarted("task-resume", {
          description: "Run 2 resumed",
          is_backgrounded: true,
          run_id: "run-002",
          task_type: "local_agent",
        })
      );
      await emit(
        taskProgress("task-resume", {
          description: "Stale run 1 progress",
          run_id: "run-001",
        })
      );
      await emit(
        taskDone("task-resume", "failed", {
          run_id: "run-001",
          summary: "Stale failure",
        })
      );
      return "ok";
    });
    await h.runTurn("session-resume");

    expect(
      h.observations.map(({ activity, options }) => ({
        endedAt: activity.endedAt !== undefined,
        executionOrder: options?.executionOrder,
        status: activity.status,
        title: activity.title,
      })),
      "run 1 completes, run 2 reopens, stale run 1 frames are dropped"
    ).toEqual([
      {
        endedAt: false,
        executionOrder: "run-001",
        status: "running",
        title: "Run 1",
      },
      {
        endedAt: true,
        executionOrder: "run-001",
        status: "complete",
        title: "Run 1",
      },
      {
        endedAt: false,
        executionOrder: "run-002",
        status: "running",
        title: "Run 2 resumed",
      },
      {
        endedAt: false,
        executionOrder: undefined,
        status: "unknown",
        title: "Run 2 resumed",
      },
    ]);
  });

  it("leaves a SubagentStart with unknown population untouched by unrelated background_tasks_changed", async () => {
    const h = activityHarness(async (settings, emit) => {
      await subagentStartHook(settings, "fg-sub", "Explore");
      await emit(
        bgChanged([
          {
            description: "Unrelated bg task",
            task_id: "bg-other",
            task_type: "local_bash",
          },
        ])
      );
      await emit(
        taskStarted("fg-sub", {
          description: "Foreground explore",
          is_backgrounded: false,
          run_id: "run-fg-1",
          task_type: "local_agent",
        })
      );
      await stopHook(settings, { agent_id: "fg-sub", agent_type: "Explore" });
      return "ok";
    });
    await h.runTurn("session-fg");

    expect(
      h.observations
        .filter((entry) => entry.activity.nativeId === "fg-sub")
        .map(({ activity, options }) => ({
          population: options?.population,
          status: activity.status,
          title: activity.title,
        })),
      "foreground subagent stays active and never joins background population"
    ).toEqual([
      { population: undefined, status: "running", title: "Explore" },
      { population: undefined, status: "running", title: "Foreground explore" },
      { population: undefined, status: "unknown", title: "Foreground explore" },
    ]);
    expect(h.snapshots, "snapshot only lists known background task").toEqual([
      {
        liveIds: [JSON.stringify(["session-fg", "bg-other"])],
        population: "background-tasks",
      },
    ]);
  });

  it("keeps a background shell completed without run_id finished when a stale ordered frame arrives", async () => {
    const h = activityHarness(async (settings, emit) => {
      await postToolUse<BashInput, BashOutput>(
        settings,
        "Bash",
        {
          command: "bun run build",
          description: "Background build",
          run_in_background: true,
        },
        {
          backgroundTaskId: "shell-1",
          interrupted: false,
          stderr: "",
          stdout: "",
        }
      );
      await emit(
        taskDone("shell-1", "completed", { summary: "Build finished" })
      );
      await emit(
        taskProgress("shell-1", {
          description: "Stale build progress",
          run_id: "run-001",
        })
      );
      await emit(
        bgChanged([
          {
            description: "Stale build snapshot",
            run_id: "run-001",
            task_id: "shell-1",
            task_type: "local_bash",
          },
        ])
      );
      return "ok";
    });
    await h.runTurn("session-shell");

    expect(
      h.observations.map(({ activity }) => ({
        endedAt: activity.endedAt !== undefined,
        status: activity.status,
      })),
      "shell starts, completes, and ignores later ordered progress and snapshot frames"
    ).toEqual([
      { endedAt: false, status: "running" },
      { endedAt: true, status: "complete" },
    ]);
  });

  it("ends an already published task when a later frame marks it ambient, with or without population membership", async () => {
    const h = activityHarness(async (_settings, emit) => {
      await emit(
        taskStarted("bg-turn-amb", {
          description: "Background task turning ambient",
          is_backgrounded: true,
          run_id: "run-bg-1",
          task_type: "local_bash",
        })
      );
      await emit(
        bgChanged([
          {
            ambient: true,
            description: "Background task turning ambient",
            run_id: "run-bg-1",
            task_id: "bg-turn-amb",
            task_type: "local_bash",
          },
        ])
      );
      await emit(
        taskProgress("bg-turn-amb", {
          description: "Suppressed background progress",
          run_id: "run-bg-2",
        })
      );

      await emit(
        taskStarted("fg-turn-amb", {
          description: "Foreground task turning ambient",
          is_backgrounded: false,
          run_id: "run-fg-1",
          task_type: "local_agent",
        })
      );
      await emit(
        taskDone("fg-turn-amb", "completed", {
          ambient: true,
          run_id: "run-fg-1",
          summary: "Now ambient",
        })
      );
      await emit(
        taskProgress("fg-turn-amb", {
          description: "Suppressed foreground progress",
          run_id: "run-fg-2",
        })
      );
      return "ok";
    });
    await h.runTurn("session-amb");

    const statesFor = (nativeId: string) =>
      h.observations
        .filter((entry) => entry.activity.nativeId === nativeId)
        .map(({ activity }) => ({
          actions: activity.actions,
          endedAt: activity.endedAt !== undefined,
          status: activity.status,
          stop: activity.stop,
        }));
    const expectedTransition = [
      {
        actions: ["stop"],
        endedAt: false,
        status: "running",
        stop: { available: true },
      },
      {
        actions: [],
        endedAt: true,
        status: "cancelled",
        stop: { available: false, reason: "Activity has already ended." },
      },
    ];
    expect(
      statesFor("bg-turn-amb"),
      "background task ends terminally when marked ambient and suppresses later frames"
    ).toEqual(expectedTransition);
    expect(
      statesFor("fg-turn-amb"),
      "foreground task without population ends terminally when marked ambient and suppresses later frames"
    ).toEqual(expectedTransition);
  });

  it("forwards an ordered resumed task after a post-restart unordered terminal frame and reconciles unknown background tasks on empty snapshot", async () => {
    let turnNumber = 0;
    const h = activityHarness(async (settings, emit) => {
      turnNumber += 1;
      if (turnNumber === 1) {
        await emit(
          taskDone("resumed-after-restart", "completed", {
            summary: "Prior run finished",
          })
        );
        await emit(
          taskStarted("resumed-after-restart", {
            description: "Resumed run 2",
            is_backgrounded: true,
            run_id: "run-002",
            task_type: "local_agent",
          })
        );
        await postToolUse<BashInput, BashOutput>(
          settings,
          "Bash",
          {
            command: "sleep 1",
            description: "Short bg shell",
            run_in_background: true,
          },
          {
            backgroundTaskId: "shell-unknown",
            interrupted: false,
            stderr: "",
            stdout: "",
          }
        );
        return "turn 1";
      }
      await emit(bgChanged([]));
      return "turn 2";
    });

    await h.runTurn("session-restart-reopen");
    expect(
      h.observations
        .filter((item) => item.activity.nativeId === "resumed-after-restart")
        .map(({ activity, options }) => ({
          executionOrder: options?.executionOrder,
          status: activity.status,
          title: activity.title,
        })),
      "unordered terminal frame after restart does not drop ordered task_started"
    ).toEqual([
      { executionOrder: undefined, status: "complete", title: "Native task" },
      { executionOrder: "run-002", status: "running", title: "Resumed run 2" },
      { executionOrder: undefined, status: "unknown", title: "Resumed run 2" },
    ]);

    await h.runTurn("session-restart-reopen");
    expect(
      h.snapshots,
      "empty authoritative snapshot emitted on turn 2"
    ).toEqual([{ liveIds: [], population: "background-tasks" }]);
    expect(
      h.observations.filter(
        (item) =>
          item.activity.nativeId === "shell-unknown" &&
          item.activity.status === "unknown"
      ),
      "shell-unknown was marked unknown after turn 1 and not republished as unknown after turn 2 snapshot closed it"
    ).toHaveLength(1);
  });
});
