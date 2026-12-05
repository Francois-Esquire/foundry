import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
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
import { createClaudeCodeDriver } from "@foundry/models/providers/claude-code";
import {
  type ClaudeCodeSettings,
  createClaudeCodeQueryController,
  type SDKMessage,
  type SDKTaskNotificationMessage,
  type SDKTaskProgressMessage,
  type SDKTaskStartedMessage,
  type SessionCronSummary,
  type StopHookInput,
  type SubagentStartHookInput,
} from "ai-sdk-provider-claude-code";
import { describe, expect, it } from "vitest";
import { collect, runOptions } from "./helpers/fake-app-server";

type BackgroundTasksChangedMessage = Extract<
  SDKMessage,
  { type: "system"; subtype: "background_tasks_changed" }
>;
type HookBackgroundTask = NonNullable<
  StopHookInput["background_tasks"]
>[number];

type Script = (
  settings: ClaudeCodeSettings,
  options: LanguageModelV4CallOptions
) => Promise<LanguageModelV4StreamPart[] | undefined> | undefined;

const UUID = "00000000-0000-4000-8000-000000000001" as const;
const unregistered = () => Promise.reject(new Error("hook not registered"));

function scripted(script: Script) {
  const driver = createClaudeCodeDriver({
    agentId: "agent-1",
    createModel: (modelId, settings) => {
      const model: LanguageModelV4 = {
        doGenerate: () => Promise.reject(new Error("unused")),
        async doStream(callOptions) {
          const parts = (await script(settings, callOptions)) ?? [];
          return {
            stream: new ReadableStream({
              start(controller) {
                for (const part of parts) {
                  controller.enqueue(part);
                }
                controller.close();
              },
            }),
          };
        },
        modelId,
        provider: "claude-code",
        specificationVersion: "v4",
        supportedUrls: {},
      };
      return model;
    },
    cwd: "/workspace",
    modelId: "sonnet",
    spawnClaudeCodeProcess: () => {
      throw new Error("unused");
    },
  });
  return { driver };
}

function invokeHook(
  settings: ClaudeCodeSettings,
  name: "PostToolUse" | "SubagentStart" | "SubagentStop" | "Stop",
  data: Record<string, unknown>
): Promise<unknown> {
  return (
    (settings.hooks?.[name]?.[0]?.hooks[0] ?? unregistered) as (
      payload: Record<string, unknown>
    ) => Promise<unknown>
  )(data);
}

function postToolUse<Input, Output>(
  settings: ClaudeCodeSettings,
  toolName: string,
  toolInput: Input,
  toolResponse: Output
): Promise<unknown> {
  return invokeHook(settings, "PostToolUse", {
    cwd: "/workspace",
    hook_event_name: "PostToolUse",
    session_id: "sdk-session",
    tool_input: toolInput,
    tool_name: toolName,
    tool_response: toolResponse,
    tool_use_id: `use-${toolName}`,
    transcript_path: "/tmp/transcript.jsonl",
  });
}

describe("Claude Code native activities", () => {
  it("tracks stable cross-turn identity, typed fields, authoritative snapshots, ambient filtering, and subagent stopping", async () => {
    const observations: {
      readonly activity: HarnessActivity;
      readonly options?: HarnessActivityObservationOptions;
    }[] = [];
    const snapshots: HarnessActivityPopulationSnapshot[] = [];
    const stoppedTasks: string[] = [];
    let turnNumber = 0;
    const query = {
      interrupt: async () => undefined,
      stopTask: async (id: string) => {
        stoppedTasks.push(id);
      },
    };
    const { driver } = scripted(async (settings) => {
      turnNumber += 1;
      settings.onQueryControllerCreated?.(
        createClaudeCodeQueryController(query as never)
      );
      const emit = (message: SDKMessage) => settings.onSdkMessage?.(message);
      if (turnNumber === 1) {
        const ambientStart: SDKTaskStartedMessage = {
          ambient: true,
          description: "Ambient helper",
          session_id: "sdk-1",
          subtype: "task_started",
          task_id: "amb-1",
          task_type: "local_bash",
          type: "system",
          uuid: UUID,
        };
        const ambientProgress: SDKTaskProgressMessage = {
          description: "Still ambient",
          session_id: "sdk-1",
          subtype: "task_progress",
          task_id: "amb-1",
          type: "system",
          usage: { duration_ms: 10, tool_uses: 1, total_tokens: 10 },
          uuid: UUID,
        };
        const ambientDone: SDKTaskNotificationMessage = {
          ambient: true,
          output_file: "/tmp/amb-1",
          session_id: "sdk-1",
          status: "completed",
          subtype: "task_notification",
          summary: "Ambient done",
          task_id: "amb-1",
          type: "system",
          uuid: UUID,
        };
        await emit(ambientStart);
        await emit(ambientProgress);
        await emit(ambientDone);

        const fgStart: SDKTaskStartedMessage = {
          description: "Foreground worker",
          is_backgrounded: false,
          prompt: "Inspect foreground files",
          run_id: "run-001",
          session_id: "sdk-1",
          subtype: "task_started",
          task_id: "fg-1",
          task_type: "local_agent",
          type: "system",
          uuid: UUID,
        };
        const bgStart: SDKTaskStartedMessage = {
          description: "Run test server",
          is_backgrounded: true,
          run_id: "run-001",
          session_id: "sdk-1",
          subtype: "task_started",
          task_id: "bg-1",
          task_type: "local_bash",
          type: "system",
          uuid: UUID,
        };
        await emit(fgStart);
        await emit(bgStart);

        const bgSnapshot1: BackgroundTasksChangedMessage = {
          session_id: "sdk-1",
          subtype: "background_tasks_changed",
          tasks: [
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
          ],
          type: "system",
          uuid: UUID,
        };
        const bgSnapshot2: BackgroundTasksChangedMessage = {
          session_id: "sdk-1",
          subtype: "background_tasks_changed",
          tasks: [
            {
              description: "Run test server",
              run_id: "run-001",
              task_id: "bg-1",
              task_type: "local_bash",
            },
          ],
          type: "system",
          uuid: UUID,
        };
        await emit(bgSnapshot1);
        await emit(bgSnapshot2);

        const subagentStart: SubagentStartHookInput = {
          agent_id: "sub-stop",
          agent_type: "Explore",
          cwd: "/workspace",
          hook_event_name: "SubagentStart",
          session_id: "sdk-1",
          transcript_path: "/tmp/transcript.jsonl",
        };
        await invokeHook(settings, "SubagentStart", subagentStart);
        await driver.stopActivity?.(
          observations.findLast((item) => item.activity.nativeId === "sub-stop")
            ?.activity.id ?? ""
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

        const hookBackground: HookBackgroundTask = {
          command: "bun run dev",
          description: "Dev server",
          id: "bash-1",
          status: "running",
          type: "shell",
        };
        const hookCron: SessionCronSummary = {
          id: "cron-durable",
          prompt: "Check build health",
          recurring: true,
          schedule: "*/10 * * * *",
        };
        const stopHook: StopHookInput = {
          background_tasks: [hookBackground],
          cwd: "/workspace",
          hook_event_name: "Stop",
          session_crons: [hookCron],
          session_id: "sdk-1",
          stop_hook_active: false,
          transcript_path: "/tmp/transcript.jsonl",
        };
        await invokeHook(settings, "Stop", stopHook);
        return [{ delta: "turn 1", id: "t-1", type: "text-delta" }];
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
      return [{ delta: "turn 2", id: "t-2", type: "text-delta" }];
    });

    const firstOf = (nativeId: string) =>
      observations.find((item) => item.activity.nativeId === nativeId);
    const latestOf = (nativeId: string) =>
      observations.findLast((item) => item.activity.nativeId === nativeId);

    const turn1 = await driver.run(
      runOptions({
        onActivity: async (activity, options) => {
          observations.push({ activity, options });
        },
        onActivitySnapshot: async (snapshot) => {
          snapshots.push(snapshot);
        },
        sessionId: "session-stable",
      })
    );
    expect(await collect(turn1), "turn 1 output").toEqual([
      { id: "t-1", text: "turn 1", type: "text-delta" },
    ]);

    expect(
      observations.some(
        (item) =>
          item.activity.nativeId === "amb-1" ||
          item.activity.nativeId === "amb-2"
      ),
      "ambient tasks filtered out"
    ).toBe(false);
    expect(stoppedTasks, "subagent stopped via stopTask").toEqual(["sub-stop"]);
    expect(
      firstOf("fg-1")?.options,
      "foreground task carries executionOrder, reopen, and no background population"
    ).toEqual({ executionOrder: "run-001", reopen: true });
    expect(
      firstOf("bg-1")?.options,
      "background task carries executionOrder, reopen, and background population"
    ).toEqual({
      executionOrder: "run-001",
      population: "background-tasks",
      reopen: true,
    });
    expect(
      snapshots.filter((entry) => entry.population === "background-tasks"),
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
      firstOf("bash-1")?.activity,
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
      firstOf("mon-1")?.activity,
      "Monitor typed fields with deadline"
    ).toMatchObject({
      command: "tail -f app.log",
      deadline: expect.any(Number),
      kind: "watch",
      startedAt: expect.any(Number),
    });
    expect(
      firstOf("mon-persist")?.activity.deadline,
      "persistent MonitorOutput omits deadline"
    ).toBeUndefined();
    expect(
      firstOf("cron-durable")?.activity,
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
      firstOf("cron-durable")?.options,
      "durable cron does not join session-crons population"
    ).toBeUndefined();
    expect(
      firstOf("cron-session")?.activity.lifetime,
      "durable input with durable:false output stays session-scoped"
    ).toBe("session");
    expect(
      firstOf("cron-session")?.options,
      "session-scoped cron joins session-crons population"
    ).toEqual({ population: "session-crons" });
    expect(
      snapshots.filter((entry) => entry.population === "session-crons"),
      "Stop hook emits authoritative session-crons snapshot excluding durable cron"
    ).toEqual([{ liveIds: [], population: "session-crons" }]);

    const bg1IdTurn1 = firstOf("bg-1")?.activity.id;
    const durableIdTurn1 = firstOf("cron-durable")?.activity.id;

    const turn2 = await driver.run(
      runOptions({
        onActivity: async (activity, options) => {
          observations.push({ activity, options });
        },
        onActivitySnapshot: async (snapshot) => {
          snapshots.push(snapshot);
        },
        sessionId: "session-stable",
      })
    );
    expect(await collect(turn2), "turn 2 output").toEqual([
      { id: "t-2", text: "turn 2", type: "text-delta" },
    ]);

    expect(
      latestOf("bg-1")?.activity,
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
      latestOf("cron-durable")?.activity,
      "CronDelete cancels durable schedule with stable id"
    ).toMatchObject({
      actions: [],
      endedAt: expect.any(Number),
      id: durableIdTurn1,
      status: "cancelled",
      stop: { available: false, reason: "Activity has already ended." },
    });
    expect(
      observations.some((item) => item.activity.nativeId === "never-seen-cron"),
      "CronDelete for unseen cron publishes no phantom activity"
    ).toBe(false);
  });

  it("correlates ScheduleWakeup and Stop hook session_crons into one activity", async () => {
    const observations: {
      readonly activity: HarnessActivity;
      readonly options?: HarnessActivityObservationOptions;
    }[] = [];
    const snapshots: HarnessActivityPopulationSnapshot[] = [];
    const { driver } = scripted(async (settings) => {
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
      const stopWhilePending: StopHookInput = {
        cwd: "/workspace",
        hook_event_name: "Stop",
        session_crons: [
          {
            id: "wake-cron-1",
            prompt: "Recheck deploy status",
            recurring: false,
            schedule: "15 10 2 12 *",
          },
        ],
        session_id: "sdk-wake",
        stop_hook_active: false,
        transcript_path: "/tmp/transcript.jsonl",
      };
      await invokeHook(settings, "Stop", stopWhilePending);
      await postToolUse<CronDeleteInput, CronDeleteOutput>(
        settings,
        "CronDelete",
        { id: "wake-cron-1" },
        { endedLoopWakeup: true, id: "wake-cron-1" }
      );
      return [{ delta: "done", id: "t-1", type: "text-delta" }];
    });

    const stream = await driver.run(
      runOptions({
        onActivity: async (activity, options) => {
          observations.push({ activity, options });
        },
        onActivitySnapshot: async (snapshot) => {
          snapshots.push(snapshot);
        },
        sessionId: "session-wake",
      })
    );
    expect(await collect(stream), "output").toEqual([
      { id: "t-1", text: "done", type: "text-delta" },
    ]);

    const ids = new Set(observations.map((entry) => entry.activity.id));
    expect([...ids], "single correlated activity id").toEqual([
      JSON.stringify(["session-wake", "schedule-wakeup"]),
    ]);
    expect(
      snapshots,
      "session_crons snapshot includes the correlated wakeup id"
    ).toEqual([
      {
        liveIds: [JSON.stringify(["session-wake", "schedule-wakeup"])],
        population: "session-crons",
      },
    ]);
    expect(
      observations.at(-1)?.activity,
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
    const observations: {
      readonly activity: HarnessActivity;
      readonly options?: HarnessActivityObservationOptions;
    }[] = [];
    const { driver } = scripted(async (settings) => {
      const emit = (message: SDKMessage) => settings.onSdkMessage?.(message);
      await emit({
        description: "Run 1",
        is_backgrounded: true,
        run_id: "run-001",
        session_id: "sdk-resume",
        subtype: "task_started",
        task_id: "task-resume",
        task_type: "local_agent",
        type: "system",
        uuid: UUID,
      });
      await emit({
        output_file: "/tmp/run-1",
        run_id: "run-001",
        session_id: "sdk-resume",
        status: "completed",
        subtype: "task_notification",
        summary: "Run 1 done",
        task_id: "task-resume",
        type: "system",
        uuid: UUID,
      });
      await emit({
        description: "Run 2 resumed",
        is_backgrounded: true,
        run_id: "run-002",
        session_id: "sdk-resume",
        subtype: "task_started",
        task_id: "task-resume",
        task_type: "local_agent",
        type: "system",
        uuid: UUID,
      });
      await emit({
        description: "Stale run 1 progress",
        run_id: "run-001",
        session_id: "sdk-resume",
        subtype: "task_progress",
        task_id: "task-resume",
        type: "system",
        usage: { duration_ms: 5, tool_uses: 1, total_tokens: 5 },
        uuid: UUID,
      });
      await emit({
        output_file: "/tmp/run-1-late",
        run_id: "run-001",
        session_id: "sdk-resume",
        status: "failed",
        subtype: "task_notification",
        summary: "Stale failure",
        task_id: "task-resume",
        type: "system",
        uuid: UUID,
      });
      return [{ delta: "ok", id: "t-1", type: "text-delta" }];
    });

    const stream = await driver.run(
      runOptions({
        onActivity: async (activity, options) => {
          observations.push({ activity, options });
        },
        sessionId: "session-resume",
      })
    );
    await collect(stream);

    expect(
      observations.map(({ activity, options }) => ({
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
    const observations: {
      readonly activity: HarnessActivity;
      readonly options?: HarnessActivityObservationOptions;
    }[] = [];
    const snapshots: HarnessActivityPopulationSnapshot[] = [];
    const { driver } = scripted(async (settings) => {
      await invokeHook(settings, "SubagentStart", {
        agent_id: "fg-sub",
        agent_type: "Explore",
        cwd: "/workspace",
        hook_event_name: "SubagentStart",
        session_id: "sdk-fg",
        transcript_path: "/tmp/transcript.jsonl",
      } satisfies SubagentStartHookInput);
      await settings.onSdkMessage?.({
        session_id: "sdk-fg",
        subtype: "background_tasks_changed",
        tasks: [
          {
            description: "Unrelated bg task",
            task_id: "bg-other",
            task_type: "local_bash",
          },
        ],
        type: "system",
        uuid: UUID,
      });
      await settings.onSdkMessage?.({
        description: "Foreground explore",
        is_backgrounded: false,
        run_id: "run-fg-1",
        session_id: "sdk-fg",
        subtype: "task_started",
        task_id: "fg-sub",
        task_type: "local_agent",
        type: "system",
        uuid: UUID,
      });
      await invokeHook(settings, "Stop", {
        agent_id: "fg-sub",
        agent_type: "Explore",
        cwd: "/workspace",
        hook_event_name: "Stop",
        session_id: "sdk-fg",
        stop_hook_active: false,
        transcript_path: "/tmp/transcript.jsonl",
      } satisfies StopHookInput);
      return [{ delta: "ok", id: "t-1", type: "text-delta" }];
    });

    const stream = await driver.run(
      runOptions({
        onActivity: async (activity, options) => {
          observations.push({ activity, options });
        },
        onActivitySnapshot: async (snapshot) => {
          snapshots.push(snapshot);
        },
        sessionId: "session-fg",
      })
    );
    await collect(stream);

    const fgObservations = observations.filter(
      (entry) => entry.activity.nativeId === "fg-sub"
    );
    expect(
      fgObservations.map(({ activity, options }) => ({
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
    expect(snapshots, "snapshot only lists known background task").toEqual([
      {
        liveIds: [JSON.stringify(["session-fg", "bg-other"])],
        population: "background-tasks",
      },
    ]);
  });

  it("keeps a background shell completed without run_id finished when a stale ordered frame arrives", async () => {
    const observations: {
      readonly activity: HarnessActivity;
      readonly options?: HarnessActivityObservationOptions;
    }[] = [];
    const { driver } = scripted(async (settings) => {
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
      await settings.onSdkMessage?.({
        output_file: "/tmp/shell-1",
        session_id: "sdk-shell",
        status: "completed",
        subtype: "task_notification",
        summary: "Build finished",
        task_id: "shell-1",
        type: "system",
        uuid: UUID,
      });
      await settings.onSdkMessage?.({
        description: "Stale build progress",
        run_id: "run-001",
        session_id: "sdk-shell",
        subtype: "task_progress",
        task_id: "shell-1",
        type: "system",
        usage: { duration_ms: 10, tool_uses: 1, total_tokens: 10 },
        uuid: UUID,
      });
      await settings.onSdkMessage?.({
        session_id: "sdk-shell",
        subtype: "background_tasks_changed",
        tasks: [
          {
            description: "Stale build snapshot",
            run_id: "run-001",
            task_id: "shell-1",
            task_type: "local_bash",
          },
        ],
        type: "system",
        uuid: UUID,
      });
      return [{ delta: "ok", id: "t-1", type: "text-delta" }];
    });

    const stream = await driver.run(
      runOptions({
        onActivity: async (activity, options) => {
          observations.push({ activity, options });
        },
        sessionId: "session-shell",
      })
    );
    await collect(stream);

    expect(
      observations.map(({ activity }) => ({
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
    const observations: {
      readonly activity: HarnessActivity;
      readonly options?: HarnessActivityObservationOptions;
    }[] = [];
    const { driver } = scripted(async (settings) => {
      await settings.onSdkMessage?.({
        description: "Background task turning ambient",
        is_backgrounded: true,
        run_id: "run-bg-1",
        session_id: "sdk-amb",
        subtype: "task_started",
        task_id: "bg-turn-amb",
        task_type: "local_bash",
        type: "system",
        uuid: UUID,
      });
      await settings.onSdkMessage?.({
        session_id: "sdk-amb",
        subtype: "background_tasks_changed",
        tasks: [
          {
            ambient: true,
            description: "Background task turning ambient",
            run_id: "run-bg-1",
            task_id: "bg-turn-amb",
            task_type: "local_bash",
          },
        ],
        type: "system",
        uuid: UUID,
      });
      await settings.onSdkMessage?.({
        description: "Suppressed background progress",
        run_id: "run-bg-2",
        session_id: "sdk-amb",
        subtype: "task_progress",
        task_id: "bg-turn-amb",
        type: "system",
        usage: { duration_ms: 5, tool_uses: 1, total_tokens: 5 },
        uuid: UUID,
      });

      await settings.onSdkMessage?.({
        description: "Foreground task turning ambient",
        is_backgrounded: false,
        run_id: "run-fg-1",
        session_id: "sdk-amb",
        subtype: "task_started",
        task_id: "fg-turn-amb",
        task_type: "local_agent",
        type: "system",
        uuid: UUID,
      });
      await settings.onSdkMessage?.({
        ambient: true,
        output_file: "/tmp/fg-turn-amb",
        run_id: "run-fg-1",
        session_id: "sdk-amb",
        status: "completed",
        subtype: "task_notification",
        summary: "Now ambient",
        task_id: "fg-turn-amb",
        type: "system",
        uuid: UUID,
      });
      await settings.onSdkMessage?.({
        description: "Suppressed foreground progress",
        run_id: "run-fg-2",
        session_id: "sdk-amb",
        subtype: "task_progress",
        task_id: "fg-turn-amb",
        type: "system",
        usage: { duration_ms: 5, tool_uses: 1, total_tokens: 5 },
        uuid: UUID,
      });
      return [{ delta: "ok", id: "t-1", type: "text-delta" }];
    });

    const stream = await driver.run(
      runOptions({
        onActivity: async (activity, options) => {
          observations.push({ activity, options });
        },
        sessionId: "session-amb",
      })
    );
    await collect(stream);

    const statesFor = (nativeId: string) =>
      observations
        .filter((entry) => entry.activity.nativeId === nativeId)
        .map(({ activity }) => ({
          actions: activity.actions,
          endedAt: activity.endedAt !== undefined,
          status: activity.status,
          stop: activity.stop,
        }));

    expect(
      statesFor("bg-turn-amb"),
      "background task ends terminally when marked ambient and suppresses later frames"
    ).toEqual([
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
    ]);
    expect(
      statesFor("fg-turn-amb"),
      "foreground task without population ends terminally when marked ambient and suppresses later frames"
    ).toEqual([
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
    ]);
  });

  it("forwards an ordered resumed task after a post-restart unordered terminal frame and reconciles unknown background tasks on empty snapshot", async () => {
    const observations: {
      readonly activity: HarnessActivity;
      readonly options?: HarnessActivityObservationOptions;
    }[] = [];
    const snapshots: HarnessActivityPopulationSnapshot[] = [];
    let turnNumber = 0;
    const { driver } = scripted(async (settings) => {
      turnNumber += 1;
      const emit = (message: SDKMessage) => settings.onSdkMessage?.(message);
      if (turnNumber === 1) {
        await emit({
          output_file: "/tmp/restarted-1",
          session_id: "sdk-restart",
          status: "completed",
          subtype: "task_notification",
          summary: "Prior run finished",
          task_id: "resumed-after-restart",
          type: "system",
          uuid: UUID,
        });
        await emit({
          description: "Resumed run 2",
          is_backgrounded: true,
          run_id: "run-002",
          session_id: "sdk-restart",
          subtype: "task_started",
          task_id: "resumed-after-restart",
          task_type: "local_agent",
          type: "system",
          uuid: UUID,
        });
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
        return [{ delta: "turn 1", id: "t-1", type: "text-delta" }];
      }
      await emit({
        session_id: "sdk-restart",
        subtype: "background_tasks_changed",
        tasks: [],
        type: "system",
        uuid: UUID,
      });
      return [{ delta: "turn 2", id: "t-2", type: "text-delta" }];
    });

    const turn1 = await driver.run(
      runOptions({
        onActivity: async (activity, options) => {
          observations.push({ activity, options });
        },
        onActivitySnapshot: async (snapshot) => {
          snapshots.push(snapshot);
        },
        sessionId: "session-restart-reopen",
      })
    );
    await collect(turn1);

    expect(
      observations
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

    const turn2 = await driver.run(
      runOptions({
        onActivity: async (activity, options) => {
          observations.push({ activity, options });
        },
        onActivitySnapshot: async (snapshot) => {
          snapshots.push(snapshot);
        },
        sessionId: "session-restart-reopen",
      })
    );
    await collect(turn2);

    expect(snapshots, "empty authoritative snapshot emitted on turn 2").toEqual(
      [{ liveIds: [], population: "background-tasks" }]
    );
    expect(
      observations.filter(
        (item) =>
          item.activity.nativeId === "shell-unknown" &&
          item.activity.status === "unknown"
      ),
      "shell-unknown was marked unknown after turn 1 and not republished as unknown after turn 2 snapshot closed it"
    ).toHaveLength(1);
  });
});
