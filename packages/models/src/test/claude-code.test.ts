import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type {
  Options,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type Capability,
  type HarnessActivity,
  type HarnessPermissionRequest,
  type HarnessQuestionRequest,
  type HarnessToolEvent,
  SessionExpiredError,
  TOOL_META,
} from "@foundry/core/agents";
import { claudeCodeCallCost, Models } from "@foundry/models";
import {
  CLAUDE_CODE_DEFAULT_MODELS,
  type ClaudeCodeDriverOptions,
  claudeCodeModels,
  claudeCodeProvider,
  createClaudeCodeDriver,
} from "@foundry/models/providers/claude-code";
import { tool } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { collect, runOptions } from "./helpers/fake-app-server";
import { createScriptedClaudeQuery } from "./helpers/fake-claude-query";
import {
  createManagedCliScript,
  type FakeCli,
  fakeClaudeCli,
} from "./helpers/fake-cli";
import { createTestQuestionTool } from "./helpers/question-tool";

const unregistered = () => Promise.reject(new Error("hook not registered"));

type Script = (
  settings: Options,
  context: {
    readonly emit: (message: SDKMessage) => Promise<void>;
    readonly prompt: string | AsyncIterable<SDKUserMessage>;
  }
) => Promise<void> | void;

function scripted(
  script: Script,
  options: Partial<ClaudeCodeDriverOptions> = {},
  handlers: {
    readonly interrupt?: () => Promise<void>;
    readonly stopTask?: (taskId: string) => Promise<void>;
  } = {}
) {
  const seen: {
    options?: Options;
    prompt?: string | AsyncIterable<SDKUserMessage>;
    returned?: boolean;
  } = {};
  const driver = createClaudeCodeDriver({
    agentId: "agent-1",
    createQuery: ({ options: sdkOptions, prompt }) => {
      seen.options = sdkOptions;
      seen.prompt = prompt;
      const fake = createScriptedClaudeQuery(
        (emit) => script(sdkOptions ?? {}, { emit, prompt }),
        handlers
      );
      Object.defineProperty(seen, "returned", {
        configurable: true,
        get: () => fake.returned,
      });
      return fake.query;
    },
    cwd: "/workspace",
    modelId: "sonnet",
    spawnClaudeCodeProcess: () => {
      throw new Error("unused");
    },
    ...options,
  });
  return { driver, seen };
}

const hook = (
  settings: Options,
  name:
    | "PreToolUse"
    | "PostToolUse"
    | "PostToolUseFailure"
    | "SubagentStart"
    | "SubagentStop"
    | "Stop",
  data: Record<string, unknown>,
  ...rest: unknown[]
) =>
  (
    (settings.hooks?.[name]?.[0]?.hooks[0] ?? unregistered) as (
      ...args: unknown[]
    ) => Promise<unknown>
  )(data, ...rest);

const ask = (
  settings: Options,
  toolName: string,
  input: Record<string, unknown>,
  context: Record<string, unknown>
) =>
  settings.canUseTool?.(toolName, input, {
    requestId: "request",
    signal: new AbortController().signal,
    ...context,
  } as never);

const QUESTIONS = {
  answers: { "Which database?": "fabricated model answer" },
  questions: [
    {
      header: "Database",
      multiSelect: false,
      options: [
        { description: "Embedded", label: "SQLite" },
        { description: "Server", label: "Postgres" },
      ],
      question: "Which database?",
    },
    {
      header: "Features",
      multiSelect: true,
      options: [{ label: "Cache" }, { label: "Audit" }],
      question: "Which features?",
    },
  ],
};

describe("the Claude Code native driver", () => {
  it("runs a turn through the SDK's hooks, permission callback and messages", async () => {
    const tools: HarnessToolEvent[] = [];
    const activities: HarnessActivity[] = [];
    const permissions: HarnessPermissionRequest[] = [];
    const questions: HarnessQuestionRequest[] = [];
    const sessions: string[] = [];
    const stopped: string[] = [];
    const injected: string[] = [];
    const replies: unknown[] = [];
    const capability: Capability = {
      kind: "mcp.tool",
      serverId: "github",
      tool: "search",
    };
    const trusted = createTestQuestionTool({ sessionId: "session-1" });
    const receivedPrompts: SDKUserMessage[] = [];
    const { driver, seen } = scripted(
      async (settings, { emit, prompt }) => {
        const promptIter = (prompt as AsyncIterable<SDKUserMessage>)[
          Symbol.asyncIterator
        ]();
        const firstPrompt = await promptIter.next();
        if (!firstPrompt.done) {
          receivedPrompts.push(firstPrompt.value);
        }
        const message = (data: Record<string, unknown>) => emit(data as never);
        await message({
          session_id: "native-2",
          subtype: "init",
          type: "system",
        });
        await message({ session_id: "native-2", type: "assistant" });
        await message({ session_id: "", type: "assistant" });
        await message({
          description: "Watch",
          subagent_type: "Explore",
          subtype: "task_started",
          task_id: "task-1",
          type: "system",
        });
        await message({
          patch: { description: "Watch more" },
          subtype: "task_updated",
          task_id: "task-1",
          type: "system",
        });
        await message({
          subtype: "task_progress",
          summary: "Halfway",
          task_id: "task-1",
          type: "system",
        });
        await message({
          subtype: "task_started",
          task_id: "task-2",
          type: "system",
        });
        await message({
          patch: { status: "paused" },
          subtype: "task_updated",
          task_id: "task-2",
          type: "system",
        });
        await message({
          status: "failed",
          subtype: "task_notification",
          task_id: "task-2",
          type: "system",
        });
        await message({
          status: "weird",
          subtype: "task_notification",
          task_id: "task-3",
          type: "system",
        });
        await message({
          subtype: "task_other",
          task_id: "task-4",
          type: "system",
        });
        await message({ subtype: "task_started", type: "system" });
        await message({
          subtype: "task_started",
          task_id: "task-5",
          type: "user",
        });
        const taskActivity =
          activities.find((activity) => activity.nativeId === "task-1")?.id ??
          "";
        await driver.stopActivity?.(taskActivity);
        const steerPromise = driver.steer?.("also this");
        const secondPrompt = await promptIter.next();
        if (!secondPrompt.done) {
          receivedPrompts.push(secondPrompt.value);
          injected.push(
            (secondPrompt.value.message.content as { text: string }[])[0]
              ?.text ?? ""
          );
        }
        await steerPromise;
        await message({
          permission_denials: [
            {
              tool_input: { command: "TOKEN=secret rm" },
              tool_name: "Bash",
              tool_use_id: "denied-1",
            },
            {},
          ],
          subtype: "success",
          type: "result",
          usage: {},
        });
        await message({
          subtype: "permission_denied",
          tool_input: {},
          tool_name: "Write",
          tool_use_id: "denied-2",
          type: "system",
        });
        await promptIter.return?.();
        await expect(
          driver.steer?.("too late"),
          "undelivered steering"
        ).rejects.toThrow(
          "Claude Code turn ended before steering was delivered."
        );

        replies.push(
          await hook(settings, "SubagentStart", {
            agent_id: "sub-1",
            agent_type: "Explore",
            hook_event_name: "SubagentStart",
          })
        );
        replies.push(
          await hook(settings, "SubagentStart", {
            agent_id: "sub-2",
            hook_event_name: "SubagentStart",
          })
        );
        replies.push(
          await hook(settings, "SubagentStop", {
            agent_id: "sub-1",
            hook_event_name: "SubagentStop",
          })
        );
        replies.push(
          await hook(settings, "SubagentStart", {
            hook_event_name: "SubagentStart",
          })
        );
        replies.push(
          await hook(settings, "Stop", {
            session_crons: [
              { id: "c1", recurring: true, schedule: "0 * * * *" },
              { id: "c2", schedule: "in 5m" },
              { id: 3 },
              "junk",
            ],
          })
        );
        replies.push(await hook(settings, "Stop", {}));
        replies.push(
          await hook(
            settings,
            "PreToolUse",
            {
              agent_id: "sub-1",
              tool_input: { command: "TOKEN=secret git push" },
              tool_name: "Bash",
              tool_use_id: "tool-1",
            },
            "tool-1",
            { signal: new AbortController().signal }
          )
        );
        replies.push(
          await hook(
            settings,
            "PreToolUse",
            { tool_input: { path: "a" }, tool_name: "Read" },
            "tool-2"
          )
        );
        replies.push(
          await hook(settings, "PreToolUse", {
            tool_input: { path: "b" },
            tool_name: "Edit",
            tool_use_id: "tool-3",
          })
        );
        replies.push(
          await hook(settings, "PreToolUse", {
            mcp_server: { name: "foundry", source: "sdk" },
            tool_input: { questions: [] },
            tool_name: "mcp__foundry__question_alias",
            tool_use_id: "tool-4",
          })
        );
        replies.push(
          await hook(settings, "PreToolUse", {
            tool_input: { questions: [] },
            tool_name: "mcp__foundry__missing",
            tool_use_id: "tool-5",
          })
        );
        replies.push(
          await hook(settings, "PreToolUse", {
            tool_input: QUESTIONS,
            tool_name: "AskUserQuestion",
            tool_use_id: "ask-1",
          })
        );
        replies.push(
          await ask(settings, "AskUserQuestion", QUESTIONS, {
            toolUseID: "ask-1",
          })
        );
        replies.push(
          await ask(
            settings,
            "Bash",
            { command: "ls" },
            {
              agentID: "sub-1",
              suggestions: [],
              title: "Run ls",
              toolUseID: "tool-6",
            }
          )
        );
        replies.push(
          await ask(settings, "Read", { path: "c" }, { toolUseID: "tool-7" })
        );
        replies.push(
          await ask(settings, "Edit", { path: "d" }, { toolUseID: "tool-8" })
        );
        replies.push(
          await ask(
            settings,
            "mcp__foundry__github__search",
            { q: "foundry" },
            {
              mcpServer: { name: "foundry", source: "sdk" },
              toolUseID: "tool-9",
            }
          )
        );
        replies.push(
          await hook(settings, "PostToolUse", {
            tool_input: { description: "Watch builds" },
            tool_name: "Monitor",
            tool_response: { taskId: "monitor-1" },
            tool_use_id: "tool-10",
          })
        );
        replies.push(
          await hook(settings, "PostToolUse", {
            tool_input: {},
            tool_name: "Monitor",
            tool_response: { taskId: "monitor-2" },
            tool_use_id: "tool-11",
          })
        );
        replies.push(
          await hook(settings, "PostToolUse", {
            tool_name: "CronCreate",
            tool_response: {
              durable: true,
              humanSchedule: "Every hour",
              id: "c3",
            },
            tool_use_id: "tool-12",
          })
        );
        replies.push(
          await hook(settings, "PostToolUse", {
            tool_name: "CronCreate",
            tool_response: { id: "c4" },
            tool_use_id: "tool-13",
          })
        );
        replies.push(
          await hook(settings, "PostToolUse", {
            tool_name: "CronDelete",
            tool_response: { id: "c4" },
            tool_use_id: "tool-14",
          })
        );
        replies.push(
          await hook(settings, "PostToolUse", {
            agent_id: "sub-1",
            tool_name: "Agent",
            tool_response: {
              agentId: "sub-1",
              agentType: "Explore",
              status: "completed",
            },
            tool_use_id: "tool-15",
          })
        );
        replies.push(
          await hook(settings, "PostToolUse", {
            tool_name: "Task",
            tool_response: { agentId: "sub-3", status: "async_launched" },
            tool_use_id: "tool-16",
          })
        );
        replies.push(
          await hook(settings, "PostToolUse", {
            tool_name: "Task",
            tool_response: { agentId: "sub-4", status: "failed" },
            tool_use_id: "tool-17",
          })
        );
        replies.push(
          await hook(settings, "PostToolUse", {
            tool_name: "Read",
            tool_response: {},
            tool_use_id: "tool-7",
          })
        );
        replies.push(await hook(settings, "PostToolUseFailure", {}));
        await message({
          event: {
            content_block: { type: "thinking" },
            index: 0,
            type: "content_block_start",
          },
          parent_tool_use_id: null,
          type: "stream_event",
        });
        await message({
          event: {
            delta: { thinking: "plan", type: "thinking_delta" },
            index: 0,
            type: "content_block_delta",
          },
          parent_tool_use_id: null,
          type: "stream_event",
        });
        await message({
          event: { index: 0, type: "content_block_stop" },
          parent_tool_use_id: null,
          type: "stream_event",
        });
        await message({
          event: {
            content_block: { type: "text" },
            index: 1,
            type: "content_block_start",
          },
          parent_tool_use_id: null,
          type: "stream_event",
        });
        await message({
          event: {
            delta: { text: "ignored-in-json-mode", type: "text_delta" },
            index: 1,
            type: "content_block_delta",
          },
          parent_tool_use_id: null,
          type: "stream_event",
        });
        await message({
          event: { index: 1, type: "content_block_stop" },
          parent_tool_use_id: null,
          type: "stream_event",
        });
        await message({
          errors: ["raw secret diagnostics"],
          is_error: true,
          subtype: "error_during_execution",
          type: "result",
        });
        await message({
          is_error: false,
          stop_reason: "end_turn",
          structured_output: { ok: true },
          subtype: "success",
          type: "result",
          usage: {
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 8,
            input_tokens: 2,
            output_tokens: 5,
          },
        });
      },
      {
        settings: {
          permissionMode: "bypassPermissions",
        },
      },
      {
        interrupt: async () => undefined,
        stopTask: async (id: string) => {
          stopped.push(id);
        },
      }
    );
    const stream = await driver.run(
      runOptions({
        nativeSessionId: "native-1",
        onActivity: async (activity) => {
          activities.push(activity);
        },
        onSessionId: async (id) => {
          sessions.push(id);
        },
        onToolEvent: async (event) => {
          tools.push(event);
        },
        permission: async (request) => {
          permissions.push(request);
          if (request.toolName === "Read") {
            return { behavior: "allow", updatedInput: { path: "safe" } };
          }
          return request.toolName === "Edit" || request.toolName === "Bash"
            ? { behavior: "deny", message: `No ${request.toolName}` }
            : { behavior: "allow" };
        },
        profile: {
          allowedTools: ["Read"],
          disallowedTools: ["Bash(git push*)"],
          maxSteps: 4,
          mode: "attended",
          unresolved: "ask",
        },
        question: async (request) => {
          questions.push(request);
          return {
            answers: {
              "ask-1:0": ["My database"],
              "ask-1:1": ["Cache", "Audit"],
            },
            outcome: "answered",
          };
        },
        responseFormat: { schema: { type: "object" }, type: "json" },
        tools: {
          github__search: Object.assign(
            tool({
              execute: async () => "ok",
              inputSchema: z.object({ q: z.string() }),
            }),
            {
              [TOOL_META]: {
                capability: () => capability,
                source: "mcp" as const,
              },
            }
          ),
          question_alias: trusted,
        },
      })
    );
    expect(await collect(stream), "stream").toEqual([
      {
        finishReason: "stop",
        rawFinishReason: "success",
        totalUsage: {
          inputTokenDetails: {
            cacheReadTokens: undefined,
            cacheWriteTokens: undefined,
            noCacheTokens: undefined,
          },
          inputTokens: undefined,
          outputTokenDetails: {
            reasoningTokens: undefined,
            textTokens: undefined,
          },
          outputTokens: undefined,
          raw: {},
          totalTokens: undefined,
        },
        type: "finish",
      },
      { id: "reasoning-1", text: "plan", type: "reasoning-delta" },
      { id: "reasoning-1", type: "reasoning-end" },
      {
        error: new Error(
          "Claude Code turn failed; raw CLI diagnostics are withheld."
        ),
        type: "error",
      },
      { id: "text-2", text: '{"ok":true}', type: "text-delta" },
      { id: "text-2", type: "text-end" },
      {
        finishReason: "stop",
        rawFinishReason: "end_turn",
        totalUsage: {
          inputTokenDetails: {
            cacheReadTokens: 8,
            cacheWriteTokens: 0,
            noCacheTokens: 2,
          },
          inputTokens: 10,
          outputTokenDetails: { reasoningTokens: undefined, textTokens: 5 },
          outputTokens: 5,
          raw: {
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 8,
            input_tokens: 2,
            output_tokens: 5,
          },
          totalTokens: 15,
        },
        type: "finish",
      },
    ]);
    expect(seen.returned, "never calls raw .return() on Query").toBe(false);
    expect(seen.options, "options").toMatchObject({
      allowedTools: ["Read"],
      continue: false,
      cwd: "/workspace",
      disallowedTools: ["Bash(git push*)"],
      includePartialMessages: true,
      maxTurns: 4,
      model: "sonnet",
      outputFormat: { schema: { type: "object" }, type: "json_schema" },
      permissionMode: "default",
      resume: "native-1",
      settingSources: [],
    });
    expect(
      [
        Object.keys(seen.options?.mcpServers ?? {}),
        receivedPrompts.map((entry) => entry.message),
      ],
      "call"
    ).toEqual([
      ["foundry"],
      [
        {
          content: [{ text: "new input only", type: "text" }],
          role: "user",
        },
        {
          content: [{ text: "also this", type: "text" }],
          role: "user",
        },
      ],
    ]);
    expect(
      [sessions, stopped, injected],
      "session, stops and steering"
    ).toEqual([["native-2"], ["task-1"], ["also this"]]);
    const allow = (updatedInput?: unknown) => ({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "allow",
        ...(updatedInput === undefined ? {} : { updatedInput }),
      },
    });
    const deny = (reason: string) => ({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    });
    const answered = {
      ...QUESTIONS,
      answers: {
        "Which database?": "My database",
        "Which features?": "Cache, Audit",
      },
    };
    expect(replies, "replies to the SDK").toEqual([
      ...Array.from({ length: 6 }, () => ({})),
      deny("No Bash"),
      allow({ path: "safe" }),
      deny("No Edit"),
      allow({ questions: [] }),
      allow(),
      allow(answered),
      { behavior: "allow", updatedInput: answered },
      { behavior: "deny", message: "No Bash" },
      { behavior: "allow", updatedInput: { path: "safe" } },
      { behavior: "deny", message: "No Edit" },
      { behavior: "allow", updatedInput: { q: "foundry" } },
      ...Array.from({ length: 10 }, () => ({})),
    ]);
    expect(
      tools.map(({ activityId, outcome, reason, toolCallId, toolName }) =>
        [toolCallId, toolName, outcome, reason, activityId && "@"]
          .filter(Boolean)
          .join(" ")
      ),
      "tool events"
    ).toEqual([
      "denied-1 Bash denied CLI permission policy refused the tool call",
      "unknown unknown denied CLI permission policy refused the tool call",
      "denied-2 Write denied CLI permission policy refused the tool call",
      "tool-1 Bash started @",
      "tool-1 Bash denied No Bash @",
      "tool-2 Read started",
      "tool-3 Edit started",
      "tool-3 Edit denied No Edit",
      "tool-4 question_alias started",
      "tool-5 mcp__foundry__missing started",
      "ask-1 AskUserQuestion started",
      "tool-6 Bash denied No Bash @",
      "tool-8 Edit denied No Edit",
      "tool-10 Monitor ran",
      "tool-11 Monitor ran",
      "tool-12 CronCreate ran",
      "tool-13 CronCreate ran",
      "tool-14 CronDelete ran",
      "tool-15 Agent ran @",
      "tool-16 Task ran",
      "tool-17 Task ran",
      "tool-7 Read ran",
      "unknown unknown failed CLI tool failed",
    ]);
    expect(
      permissions.map(
        ({
          activityId,
          capability: cap,
          source,
          title,
          toolCallId,
          toolName,
        }) => ({
          ...(activityId ? { activityId: true } : {}),
          ...(cap ? { cap } : {}),
          ...(source ? { source } : {}),
          ...(title ? { title } : {}),
          toolCallId,
          toolName,
        })
      ),
      "permission requests"
    ).toEqual([
      { activityId: true, toolCallId: "tool-1", toolName: "Bash" },
      { toolCallId: "tool-2", toolName: "Read" },
      { toolCallId: "tool-3", toolName: "Edit" },
      { toolCallId: "tool-5", toolName: "mcp__foundry__missing" },
      {
        activityId: true,
        title: "Run ls",
        toolCallId: "tool-6",
        toolName: "Bash",
      },
      { toolCallId: "tool-7", toolName: "Read" },
      { toolCallId: "tool-8", toolName: "Edit" },
      {
        cap: capability,
        source: "mcp",
        toolCallId: "tool-9",
        toolName: "github__search",
      },
    ]);
    expect(
      questions.map((request) => [
        request.toolCallId,
        request.questions.map(({ id }) => id),
      ]),
      "one question across both permission paths"
    ).toEqual([["ask-1", ["ask-1:0", "ask-1:1"]]]);
    expect(
      activities.map(
        ({
          actions,
          kind,
          lifetime,
          nativeId,
          parentId,
          status,
          summary,
          title,
        }) =>
          [
            nativeId,
            kind,
            status,
            title,
            summary,
            lifetime === "sandbox" ? "sandbox" : undefined,
            actions?.join(","),
            parentId ? "child" : undefined,
          ]
            .filter((value) => value !== undefined)
            .join(" | ")
      ),
      "native activities"
    ).toEqual([
      "task-1 | subagent | running | Watch | stop",
      "task-1 | subagent | running | Watch more | stop",
      "task-1 | subagent | running | Watch more | Halfway | stop",
      "task-2 | task | running | Native task | stop",
      "task-2 | task | waiting | Native task | stop",
      "task-2 | task | failed | Native task | ",
      "task-3 | task | unknown | Native task | ",
      "sub-1 | subagent | running | Explore | stop",
      "sub-2 | subagent | running | Subagent | stop",
      "sub-1 | subagent | unknown | Explore | ",
      "c1 | schedule | waiting | 0 * * * * | Recurring native session schedule | ",
      "c2 | schedule | waiting | in 5m | Native session wakeup | ",
      "monitor-1 | watch | running | Watch builds | stop",
      "monitor-2 | watch | running | Native monitor | stop",
      "c3 | schedule | waiting | Every hour | sandbox | ",
      "c4 | schedule | waiting | Native schedule | ",
      "c4 | schedule | cancelled | Native schedule | ",
      "sub-1 | subagent | complete | Explore |  | child",
      "sub-3 | subagent | running | Native task | stop",
      "task-1 | subagent | unknown | Watch more | Halfway | ",
      "sub-2 | subagent | unknown | Subagent | ",
      "c1 | schedule | unknown | 0 * * * * | Recurring native session schedule | ",
      "c2 | schedule | unknown | in 5m | Native session wakeup | ",
      "monitor-1 | watch | unknown | Watch builds | ",
      "monitor-2 | watch | unknown | Native monitor | ",
      "sub-3 | subagent | unknown | Native task | ",
    ]);
    expect(JSON.stringify(tools), "tool events withhold inputs").not.toContain(
      "secret"
    );

    expect(() => driver.steer?.("after"), "no turn to steer").toThrow(
      "Claude Code has no active turn to steer."
    );
    await expect(
      driver.stopActivity?.(activities[0]?.id ?? ""),
      "no task to stop"
    ).rejects.toThrow("Claude Code task is no longer controllable.");
  });
});

describe("Claude Code driver scenarios", () => {
  it("refuses turns it cannot start and frees the driver for the next one", async () => {
    let gate: (() => void) | undefined;
    const { driver } = scripted(async () => {
      await new Promise<void>((resolve) => {
        gate = resolve;
      });
    });
    const active = collect(await driver.run(runOptions()));
    await vi.waitFor(() => expect(gate).toBeDefined());
    const failing = createClaudeCodeDriver({
      agentId: "agent-1",
      createQuery: () => {
        throw new Error("model refused");
      },
      cwd: "/workspace",
      modelId: "sonnet",
      spawnClaudeCodeProcess: () => {
        throw new Error("unused");
      },
    });
    const outcomes = await Promise.all(
      [
        driver.run(runOptions()),
        scripted(async () => undefined).driver.run(
          runOptions({ signal: AbortSignal.abort(new Error("gone")) })
        ),
        scripted(async () => undefined).driver.run(
          runOptions({
            input: {
              parts: [{ data: "x", mediaType: "image/png", type: "file" }],
            } as never,
          })
        ),
        failing.run(runOptions()),
      ].map((turn) =>
        turn.then(
          () => "ran",
          (error: Error) => error.message
        )
      )
    );
    expect(outcomes, "refused").toEqual([
      "Claude Code driver already has an active turn.",
      "gone",
      "CLI harness input currently supports text parts only.",
      "model refused",
    ]);
    gate?.();
    expect(await active, "the first turn still ends").toEqual([]);
    await expect(
      failing.run(runOptions()),
      "freed after a failure"
    ).rejects.toThrow("model refused");

    let releasedFirst = false;
    const dupEvents: HarnessToolEvent[] = [];
    let secondReply: unknown;
    const { driver: dupDriver } = scripted(async (settings) => {
      const ctx = {
        mcpServer: { name: "foundry", source: "sdk" },
        toolUseID: "dup-1",
      };
      await ask(settings, "mcp__foundry__lookup", { q: "a" }, ctx);
      secondReply = await ask(
        settings,
        "mcp__foundry__lookup",
        { q: "b" },
        ctx
      );
    });
    await collect(
      await dupDriver.run(
        runOptions({
          onToolEvent: async (e) => {
            dupEvents.push(e);
          },
          permission: async ({ input }) =>
            (input as { q?: string }).q === "a"
              ? {
                  behavior: "allow",
                  release: () => {
                    releasedFirst = true;
                  },
                }
              : { behavior: "allow", updatedInput: { fn: () => undefined } },
          tools: {
            lookup: tool({
              execute: async () => "ok",
              inputSchema: z.object({ q: z.string() }),
            }),
          },
        })
      )
    );
    expect(
      [
        releasedFirst,
        (secondReply as { behavior?: string } | undefined)?.behavior,
        dupEvents.some(
          (e) => e.toolCallId === "dup-1" && e.outcome === "denied"
        ),
      ],
      "rejected replacement permit releases prior permit and reports denied"
    ).toEqual([true, "deny", true]);
  });

  it("refuses question answers it cannot use and cancels questions with their hook", async () => {
    const rows: [unknown, unknown][] = [
      [QUESTIONS, { outcome: "declined", reason: "User declined" }],
      [QUESTIONS, { answers: { "ask-1:0": ["SQLite"] }, outcome: "answered" }],
      [
        QUESTIONS,
        {
          answers: { "ask-1:0": ["a", "b"], "ask-1:1": ["Cache"] },
          outcome: "answered",
        },
      ],
      [
        { questions: [{ question: "Same?" }, { question: "Same?" }] },
        undefined,
      ],
      [
        { questions: [1, 2, 3, 4, 5].map((n) => ({ question: `Q${n}?` })) },
        undefined,
      ],
    ];
    const outcomes: unknown[] = [];
    for (const [input, answer] of rows) {
      const events: string[] = [];
      let reply: unknown;
      const { driver } = scripted(async (settings) => {
        reply = await hook(settings, "PreToolUse", {
          tool_input: input,
          tool_name: "AskUserQuestion",
          tool_use_id: "ask-1",
        }).catch((error: Error) => error.name);
      });
      await collect(
        await driver.run(
          runOptions({
            onToolEvent: async (event) => {
              events.push(
                [event.outcome, event.reason].filter(Boolean).join(" ")
              );
            },
            question: async () => answer as never,
          })
        )
      );
      outcomes.push([reply, events]);
    }
    const refused = (reason: string) => [
      {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: reason,
        },
      },
      ["started", `denied ${reason}`],
    ];
    expect(outcomes, "answers").toEqual([
      refused("User declined"),
      refused("Question answer is missing or invalid."),
      refused("Question answer is missing or invalid."),
      ["Error", ["started", "failed Question request failed"]],
      ["ZodError", ["started", "failed Question request failed"]],
    ]);

    const hookAbort = new AbortController();
    const turnAbort = new AbortController();
    const asked: HarnessQuestionRequest[] = [];
    const pending: Promise<unknown>[] = [];
    let parent: AbortSignal | undefined;
    let finish: () => void = () => undefined;
    const { driver } = scripted(async (settings) => {
      parent = settings.abortController?.signal;
      const question = {
        agent_id: "native-child",
        tool_input: { questions: [{ question: "Continue?" }] },
        tool_name: "AskUserQuestion",
      };
      pending.push(
        hook(
          settings,
          "PreToolUse",
          { ...question, tool_use_id: "by-hook" },
          "by-hook",
          { signal: hookAbort.signal }
        )
      );
      pending.push(
        hook(settings, "PreToolUse", { ...question, tool_use_id: "by-turn" })
      );
      for (const entry of pending) {
        entry.catch(() => undefined);
      }
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    });
    const events: string[] = [];
    const turn = collect(
      await driver.run(
        runOptions({
          onToolEvent: async (event) => {
            events.push(
              `${event.toolCallId} ${event.outcome} ${event.reason ?? ""}`.trim()
            );
          },
          question: (request) => {
            asked.push(request);
            return new Promise(() => undefined);
          },
          signal: turnAbort.signal,
        })
      )
    );
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    hookAbort.abort();
    await expect(pending[0], "cancelled by its hook").rejects.toThrow(
      "Question canceled"
    );
    expect(
      [
        asked[0]?.signal.aborted,
        asked[1]?.signal.aborted,
        parent?.aborted,
        asked[0]?.activityId !== undefined,
      ],
      "only the hook's question stops"
    ).toEqual([true, false, false, true]);
    turnAbort.abort();
    await expect(pending[1], "cancelled with the turn").rejects.toMatchObject({
      name: "AbortError",
    });
    finish();
    await turn;
    expect(events, "question events").toEqual([
      "by-hook started",
      "by-turn started",
      "by-hook failed Question canceled",
      "by-turn failed Question canceled",
    ]);
  });

  it("interrupts and closes the native query", async () => {
    const interrupted: string[] = [];
    let signal: AbortSignal | undefined;
    let finish: () => void = () => undefined;
    const { driver, seen } = scripted(
      async (settings) => {
        signal = settings.abortController?.signal;
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      },
      {},
      {
        interrupt: async () => {
          interrupted.push(
            signal?.aborted ? "aborted-before-interrupt" : "interrupt"
          );
        },
      }
    );
    const turn = collect(await driver.run(runOptions()));
    await vi.waitFor(() => expect(signal).toBeDefined());
    await driver.interrupt?.();
    expect([interrupted, signal?.aborted], "interrupted").toEqual([
      ["interrupt"],
      true,
    ]);
    finish();
    await turn;
    expect(seen.returned, "closed without calling .return()").toBe(false);
    await driver.close?.();
    await driver.interrupt?.();
    expect(interrupted, "nothing left to interrupt").toEqual(["interrupt"]);
  });

  it("accumulates steered multi-result text and usage, preserves failed-turn cost, and surfaces non-interrupt errors after deferral", async () => {
    const steered = scripted(async (_settings, { emit }) => {
      await emit({
        is_error: false,
        queued_turn_count: 1,
        result: "one",
        stop_reason: "end_turn",
        subtype: "success",
        total_cost_usd: 0.08,
        type: "result",
        usage: {
          cache_creation_input_tokens: 1,
          cache_read_input_tokens: 2,
          input_tokens: 10,
          output_tokens: 10,
        },
      } as never);
      await emit({
        is_error: false,
        queued_turn_count: 0,
        result: "two",
        stop_reason: "end_turn",
        subtype: "success",
        total_cost_usd: 0.14,
        type: "result",
        usage: {
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 3,
          input_tokens: 5,
          output_tokens: 4,
        },
      } as never);
    });
    const steeredParts = await collect(await steered.driver.run(runOptions()));
    expect(
      steeredParts.filter(
        (part) => (part as { type: string }).type === "text-delta"
      ),
      "both result-only steered turns emit text"
    ).toEqual([
      expect.objectContaining({ text: "one", type: "text-delta" }),
      expect.objectContaining({ text: "two", type: "text-delta" }),
    ]);
    const finishes = steeredParts.filter(
      (part) => (part as { type: string }).type === "finish"
    );
    expect(finishes, "single aggregated finish across queued turns").toEqual([
      expect.objectContaining({
        finishReason: "stop",
        providerMetadata: {
          "claude-code": { costUsd: 0.14 },
          foundry: { claudeCodeFresh: true },
        },
        totalUsage: expect.objectContaining({
          inputTokens: 21,
          outputTokens: 14,
          totalTokens: 35,
        }),
        type: "finish",
      }),
    ]);

    const failedWithCost = scripted(async (_settings, { emit }) => {
      await emit({
        errors: ["upstream 500"],
        is_error: true,
        subtype: "error_during_execution",
        total_cost_usd: 0.2,
        type: "result",
        usage: {
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          input_tokens: 40,
          output_tokens: 20,
        },
      } as never);
    });
    const failedParts = await collect(
      await failedWithCost.driver.run(runOptions())
    );
    expect(failedParts, "preserves usage and cost before error part").toEqual([
      expect.objectContaining({
        finishReason: "error",
        providerMetadata: {
          "claude-code": { costUsd: 0.2 },
          foundry: { claudeCodeFresh: true },
        },
        totalUsage: expect.objectContaining({
          inputTokens: 40,
          outputTokens: 20,
          totalTokens: 60,
        }),
        type: "finish",
      }),
      {
        error: new Error(
          "Claude Code turn failed; raw CLI diagnostics are withheld."
        ),
        type: "error",
      },
    ]);

    const deferredThen500 = scripted(async (settings, { emit }) => {
      await hook(settings, "PreToolUse", {
        tool_input: { command: "deploy" },
        tool_name: "Bash",
        tool_use_id: "defer-500",
      });
      await emit({
        errors: ["upstream 500"],
        is_error: true,
        subtype: "error_during_execution",
        type: "result",
      } as never);
    });
    const deferredParts = await collect(
      await deferredThen500.driver.run(
        runOptions({
          permission: async () => ({
            behavior: "deny",
            deferred: true,
            interrupt: true,
            message: "Needs approval",
          }),
        })
      )
    );
    expect(
      deferredParts,
      "non-interrupt error result after deferral is not suppressed"
    ).toContainEqual(expect.objectContaining({ type: "error" }));

    const steeredStructured = scripted(async (_settings, { emit }) => {
      await emit({
        is_error: false,
        queued_turn_count: 1,
        stop_reason: "end_turn",
        structured_output: { step: 1 },
        subtype: "success",
        total_cost_usd: 0.05,
        type: "result",
        usage: {
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          input_tokens: 10,
          output_tokens: 5,
        },
      } as never);
      await emit({
        is_error: false,
        queued_turn_count: 0,
        stop_reason: "end_turn",
        structured_output: { step: 2 },
        subtype: "success",
        total_cost_usd: 0.09,
        type: "result",
        usage: {
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          input_tokens: 12,
          output_tokens: 8,
        },
      } as never);
    });
    const structuredParts = await collect(
      await steeredStructured.driver.run(
        runOptions({
          responseFormat: { schema: { type: "object" }, type: "json" },
        })
      )
    );
    const structuredText = structuredParts
      .flatMap((part) =>
        (part as { type: string }).type === "text-delta"
          ? [(part as { text: string }).text]
          : []
      )
      .join("");
    expect(
      JSON.parse(structuredText),
      "steered structured turn emits only the final JSON document"
    ).toEqual({ step: 2 });
    expect(
      structuredParts.filter(
        (part) => (part as { type: string }).type === "finish"
      ),
      "steered structured turn aggregates usage across queued results"
    ).toEqual([
      expect.objectContaining({
        finishReason: "stop",
        providerMetadata: {
          "claude-code": { costUsd: 0.09 },
          foundry: { claudeCodeFresh: true },
        },
        totalUsage: expect.objectContaining({
          inputTokens: 22,
          outputTokens: 13,
          totalTokens: 35,
        }),
        type: "finish",
      }),
    ]);

    const deferredWithCost = scripted(async (settings, { emit }) => {
      await hook(settings, "PreToolUse", {
        tool_input: { command: "deploy" },
        tool_name: "Bash",
        tool_use_id: "defer-cost",
      });
      await emit({
        errors: ["Request was interrupted"],
        is_error: true,
        subtype: "error_during_execution",
        total_cost_usd: 0.11,
        type: "result",
        usage: {
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          input_tokens: 25,
          output_tokens: 10,
        },
      } as never);
    });
    const deferredCostParts = await collect(
      await deferredWithCost.driver.run(
        runOptions({
          permission: async () => ({
            behavior: "deny",
            deferred: true,
            interrupt: true,
            message: "Needs approval",
          }),
        })
      )
    );
    expect(
      deferredCostParts,
      "deferred interrupt preserves usage and fresh cost without emitting error"
    ).toEqual([
      expect.objectContaining({
        finishReason: "stop",
        providerMetadata: {
          "claude-code": { costUsd: 0.11 },
          foundry: { claudeCodeFresh: true },
        },
        totalUsage: expect.objectContaining({
          inputTokens: 25,
          outputTokens: 10,
          totalTokens: 35,
        }),
        type: "finish",
      }),
    ]);

    const promptCli = createManagedCliScript({
      name: "claude-sys-prompt",
      script: `
const args = process.argv.slice(2);
const sysIdx = args.indexOf("--system-prompt");
const effIdx = args.indexOf("--effort");
const hasSchema = args.includes("--json-schema");
const payload = {
  effort: effIdx >= 0 ? args[effIdx + 1] : null,
  hasEffortFlag: effIdx >= 0,
  system: sysIdx >= 0 ? args[sysIdx + 1] : null,
};
process.stdout.write(
  JSON.stringify(
    hasSchema
      ? { is_error: false, structured_output: payload, type: "result" }
      : { is_error: false, result: JSON.stringify(payload), type: "result" }
  )
);
`,
    });
    try {
      const promptBin = promptCli.bin;
      const env = { PATH: process.env.PATH ?? "" };
      const payloadSchema = z.object({
        effort: z.string().nullable(),
        hasEffortFlag: z.boolean(),
        system: z.string().nullable(),
      });
      const sysProvider = claudeCodeProvider({
        config: {
          available: true,
          defaultSettings: {
            effort: "xhigh",
            pathToClaudeCodeExecutable: promptBin,
            systemPrompt: "default system",
          },
        },
        env,
      });
      const plainProvider = claudeCodeProvider({
        config: {
          available: true,
          defaultSettings: { pathToClaudeCodeExecutable: promptBin },
        },
        env,
      });
      for (const [label, run, expected] of [
        [
          "forwards defaultSettings.systemPrompt and defaultSettings.effort on generate",
          async () =>
            JSON.parse(
              (await sysProvider.textGenerator?.generate({ prompt: "hi" }))
                ?.text ?? "{}"
            ),
          { effort: "xhigh", hasEffortFlag: true, system: "default system" },
        ],
        [
          "per-request system overrides defaultSettings.systemPrompt while keeping effort",
          async () =>
            JSON.parse(
              (
                await sysProvider.textGenerator?.generate({
                  prompt: "hi",
                  system: "override system",
                })
              )?.text ?? "{}"
            ),
          { effort: "xhigh", hasEffortFlag: true, system: "override system" },
        ],
        [
          "forwards defaultSettings.effort on generateObject",
          async () =>
            (
              await sysProvider.textGenerator?.generateObject({
                prompt: "hi",
                schema: payloadSchema,
              })
            )?.output,
          { effort: "xhigh", hasEffortFlag: true, system: "default system" },
        ],
        [
          "omits --effort on generate when unset",
          async () =>
            JSON.parse(
              (await plainProvider.textGenerator?.generate({ prompt: "hi" }))
                ?.text ?? "{}"
            ),
          { effort: null, hasEffortFlag: false, system: null },
        ],
        [
          "omits --effort on generateObject when unset",
          async () =>
            (
              await plainProvider.textGenerator?.generateObject({
                prompt: "hi",
                schema: payloadSchema,
              })
            )?.output,
          { effort: null, hasEffortFlag: false, system: null },
        ],
      ] as const) {
        expect(await run(), label).toEqual(expected);
      }
    } finally {
      await promptCli.remove();
    }
  });

  it("runs a real turn through the Claude Code SDK and CLI", async () => {
    const fake = fakeClaudeCli({ reply: "native answer" });
    const driver = createClaudeCodeDriver({
      agentId: "agent-1",
      cwd: fake.root,
      modelId: "sonnet",
      settings: { pathToClaudeCodeExecutable: fake.bin },
      spawnClaudeCodeProcess: (options) =>
        fake.track(
          spawn(options.command, options.args, {
            cwd: options.cwd,
            env: options.env,
            stdio: ["pipe", "pipe", "pipe"],
          })
        ),
    });
    try {
      const sessions: string[] = [];
      const parts = await collect(
        await driver.run(
          runOptions({
            onSessionId: async (id) => {
              sessions.push(id);
            },
            tools: {
              probe: tool({
                execute: async () => "ok",
                inputSchema: z.object({}),
              }),
            },
          })
        )
      );
      expect(
        [
          parts.filter(
            (part) => (part as { type: string }).type === "text-delta"
          ),
          sessions,
        ],
        "answered"
      ).toEqual([
        [expect.objectContaining({ text: "native answer" })],
        ["11111111-1111-4111-8111-111111111111"],
      ]);
    } finally {
      await driver.close?.();
      await fake.remove();
    }
  });
  it("hardens Claude env defaults, promptCacheTtl, systemPrompt shapes, and SessionExpiredError emission", async () => {
    const presetSystemPrompt = {
      append: "Workspace policy.",
      preset: "claude_code" as const,
      snapshot: true,
      type: "preset" as const,
    };
    const presetRun = scripted(
      async (_settings, { emit }) => {
        await emit({ subtype: "success", type: "result", usage: {} } as never);
      },
      {
        promptCacheTtl: "1h",
        settings: {
          env: { ANTHROPIC_API_KEY: "scoped" },
          systemPrompt: presetSystemPrompt,
        },
      }
    );
    await collect(
      await presetRun.driver.run(
        runOptions({
          tools: {
            probe: tool({
              execute: async () => "ok",
              inputSchema: z.object({}),
            }),
          },
        })
      )
    );
    expect(
      presetRun.seen.options?.systemPrompt,
      "preset systemPrompt with snapshot passes through untouched"
    ).toEqual(presetSystemPrompt);
    expect(
      presetRun.seen.options?.env,
      "MCP attachment defaults MCP_CONNECTION_NONBLOCKING=0 and applies configured promptCacheTtl"
    ).toEqual({
      ANTHROPIC_API_KEY: "scoped",
      CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
      MCP_CONNECTION_NONBLOCKING: "0",
    });

    const explicitEnvRun = scripted(
      async (_settings, { emit }) => {
        await emit({ subtype: "success", type: "result", usage: {} } as never);
      },
      {
        promptCacheTtl: "1h",
        settings: {
          env: {
            ANTHROPIC_API_KEY: "scoped",
            CLAUDE_CODE_PROMPT_CACHE_TTL: "5m",
            MCP_CONNECTION_NONBLOCKING: "1",
          },
          systemPrompt: "Custom standalone prompt",
        },
      }
    );
    await collect(
      await explicitEnvRun.driver.run(
        runOptions({ nativeSessionId: "resume-explicit" })
      )
    );
    expect(
      explicitEnvRun.seen.options?.systemPrompt,
      "custom string systemPrompt stays supported"
    ).toBe("Custom standalone prompt");
    expect(
      explicitEnvRun.seen.options?.env,
      "explicit caller env vars win over defaults"
    ).toEqual({
      ANTHROPIC_API_KEY: "scoped",
      CLAUDE_CODE_PROMPT_CACHE_TTL: "5m",
      MCP_CONNECTION_NONBLOCKING: "1",
    });

    const freshNoMcpRun = scripted(
      async (_settings, { emit }) => {
        await emit({ subtype: "success", type: "result", usage: {} } as never);
      },
      {
        settings: { env: { ANTHROPIC_API_KEY: "scoped" } },
      }
    );
    await collect(await freshNoMcpRun.driver.run(runOptions()));
    expect(
      freshNoMcpRun.seen.options?.env,
      "fresh turn without MCP or promptCacheTtl leaves env clean"
    ).toEqual({ ANTHROPIC_API_KEY: "scoped" });

    const callerMcpOnlyRun = scripted(
      async (_settings, { emit }) => {
        await emit({ subtype: "success", type: "result", usage: {} } as never);
      },
      {
        settings: {
          env: { ANTHROPIC_API_KEY: "scoped" },
          mcpServers: {
            caller: { command: "echo", type: "stdio" },
          },
        },
      }
    );
    await collect(await callerMcpOnlyRun.driver.run(runOptions()));
    expect(
      callerMcpOnlyRun.seen.options?.env,
      "fresh turn with caller-configured settings.mcpServers defaults MCP_CONNECTION_NONBLOCKING=0"
    ).toEqual({
      ANTHROPIC_API_KEY: "scoped",
      MCP_CONNECTION_NONBLOCKING: "0",
    });

    const resumeNoMcpRun = scripted(
      async (_settings, { emit }) => {
        await emit({ subtype: "success", type: "result", usage: {} } as never);
      },
      {
        settings: { env: { ANTHROPIC_API_KEY: "scoped" } },
      }
    );
    await collect(
      await resumeNoMcpRun.driver.run(
        runOptions({ nativeSessionId: "resume-only" })
      )
    );
    expect(
      resumeNoMcpRun.seen.options?.env,
      "resumed turn without MCP still defaults MCP_CONNECTION_NONBLOCKING=0"
    ).toEqual({
      ANTHROPIC_API_KEY: "scoped",
      MCP_CONNECTION_NONBLOCKING: "0",
    });

    const resultExpired = scripted(async (_settings, { emit }) => {
      await emit({
        errors: [
          "No conversation found with session ID: stale-claude-1 (secret=sk-leak)",
        ],
        is_error: true,
        subtype: "error_during_execution",
        type: "result",
        usage: { input_tokens: 1, output_tokens: 0 },
      } as never);
    });
    const resultExpiredError = await collect(
      await resultExpired.driver.run(
        runOptions({ nativeSessionId: "stale-claude-1" })
      )
    ).catch((error: unknown) => error);
    expect(
      SessionExpiredError.is(resultExpiredError),
      "expired resumed result throws SessionExpiredError"
    ).toBe(true);
    expect(
      (resultExpiredError as SessionExpiredError).nativeSessionId,
      "SessionExpiredError carries resumed session id"
    ).toBe("stale-claude-1");
    expect(
      (resultExpiredError as Error).message,
      "SessionExpiredError never leaks raw CLI diagnostics"
    ).not.toContain("sk-leak");

    const stderrChunks: string[] = [];
    const stderrExpired = scripted(
      async (settings) => {
        settings.stderr?.(
          "No conversation found with session ID: stale-claude-stderr\n"
        );
        throw new Error("Claude Code process exited with code 1");
      },
      {
        settings: {
          stderr: (chunk) => {
            stderrChunks.push(chunk);
          },
        },
      }
    );
    const stderrExpiredError = await collect(
      await stderrExpired.driver.run(
        runOptions({ nativeSessionId: "stale-claude-stderr" })
      )
    ).catch((error: unknown) => error);
    expect(
      SessionExpiredError.is(stderrExpiredError),
      "stream error with missing-conversation stderr throws SessionExpiredError"
    ).toBe(true);
    expect((stderrExpiredError as SessionExpiredError).nativeSessionId).toBe(
      "stale-claude-stderr"
    );
    expect(
      stderrChunks.join(""),
      "upstream stderr callback still receives data"
    ).toContain("stale-claude-stderr");

    const preStreamExpired = createClaudeCodeDriver({
      agentId: "agent-1",
      createQuery: () => {
        throw new Error("Invalid session ID: stale-sync");
      },
      cwd: "/workspace",
      modelId: "sonnet",
      spawnClaudeCodeProcess: () => {
        throw new Error("unused");
      },
    });
    await expect(
      preStreamExpired.run(runOptions({ nativeSessionId: "stale-sync" })),
      "pre-stream session-expired error throws SessionExpiredError"
    ).rejects.toSatisfy(
      (error: unknown) =>
        SessionExpiredError.is(error) && error.nativeSessionId === "stale-sync"
    );

    const genericFailure = scripted(async (_settings, { emit }) => {
      await emit({
        errors: ["Rate limit exceeded: sk-secret-token"],
        is_error: true,
        subtype: "error_during_execution",
        type: "result",
        usage: {},
      } as never);
    });
    const genericParts = await collect(
      await genericFailure.driver.run(
        runOptions({ nativeSessionId: "live-session" })
      )
    );
    expect(
      genericParts,
      "non-expired resumed failure keeps generic withheld error"
    ).toEqual([
      {
        error: new Error(
          "Claude Code turn failed; raw CLI diagnostics are withheld."
        ),
        type: "error",
      },
    ]);

    const nonResumedMissing = scripted(async (_settings, { emit }) => {
      await emit({
        errors: ["No conversation found with session ID: unexpected"],
        is_error: true,
        subtype: "error_during_execution",
        type: "result",
        usage: {},
      } as never);
    });
    const nonResumedParts = await collect(
      await nonResumedMissing.driver.run(runOptions())
    );
    expect(
      nonResumedParts,
      "fresh turn without nativeSessionId does not emit SessionExpiredError"
    ).toEqual([
      {
        error: new Error(
          "Claude Code turn failed; raw CLI diagnostics are withheld."
        ),
        type: "error",
      },
    ]);

    const structuredStartupExpired = scripted(async (_settings, { emit }) => {
      await emit({
        errors: [],
        is_error: true,
        startup_failure_reason: "resume_target_not_found",
        subtype: "error_during_execution",
        type: "result",
        usage: {},
      } as never);
    });
    const structuredStartupErr = await collect(
      await structuredStartupExpired.driver.run(
        runOptions({ nativeSessionId: "stale-startup-reason" })
      )
    ).catch((error: unknown) => error);
    expect(
      SessionExpiredError.is(structuredStartupErr),
      "startup_failure_reason=resume_target_not_found throws SessionExpiredError"
    ).toBe(true);

    const authSessionError = scripted(async (_settings, { emit }) => {
      await emit({
        errors: ["OAuth session expired, please log in again"],
        is_error: true,
        subtype: "error_during_execution",
        type: "result",
        usage: {},
      } as never);
    });
    expect(
      await collect(
        await authSessionError.driver.run(
          runOptions({ nativeSessionId: "live-oauth-session" })
        )
      ),
      "OAuth auth error does not false-positive as SessionExpiredError"
    ).toEqual([
      {
        error: new Error(
          "Claude Code turn failed; raw CLI diagnostics are withheld."
        ),
        type: "error",
      },
    ]);

    const afterOutputError = scripted(async (_settings, { emit }) => {
      await emit({
        event: {
          delta: { text: "partial", type: "text_delta" },
          index: 0,
          type: "content_block_delta",
        },
        parent_tool_use_id: null,
        type: "stream_event",
      } as never);
      await emit({
        errors: ["No conversation found with session ID: mid-stream"],
        is_error: true,
        subtype: "error_during_execution",
        type: "result",
        usage: {},
      } as never);
    });
    const afterOutputParts = await collect(
      await afterOutputError.driver.run(
        runOptions({ nativeSessionId: "live-after-output" })
      )
    );
    expect(
      afterOutputParts,
      "errors after streamed output do not convert to SessionExpiredError"
    ).toContainEqual({
      error: new Error(
        "Claude Code turn failed; raw CLI diagnostics are withheld."
      ),
      type: "error",
    });

    const tappedStderr = new PassThrough();
    const spawnedStderrRun = scripted(
      async (settings) => {
        settings.spawnClaudeCodeProcess?.({
          args: [],
          command: "claude",
          env: {},
          signal: new AbortController().signal,
        });
        tappedStderr.write(
          "No conversation found with session ID: stale-spawn-stderr\n"
        );
        throw new Error("Claude Code process exited with code 1");
      },
      {
        spawnClaudeCodeProcess: () =>
          Object.assign(new EventEmitter(), {
            exitCode: null,
            kill: () => true,
            killed: false,
            stderr: tappedStderr,
            stdin: new PassThrough(),
            stdout: new PassThrough(),
          }) as never,
      }
    );
    const tappedStderrErr = await collect(
      await spawnedStderrRun.driver.run(
        runOptions({ nativeSessionId: "stale-spawn-stderr" })
      )
    ).catch((error: unknown) => error);
    expect(
      SessionExpiredError.is(tappedStderrErr),
      "tapped spawnClaudeCodeProcess stderr triggers SessionExpiredError"
    ).toBe(true);
    expect((tappedStderrErr as SessionExpiredError).nativeSessionId).toBe(
      "stale-spawn-stderr"
    );

    const mcpSessionStderrRun = scripted(async (settings) => {
      settings.stderr?.("MCP session not found for server foo\n");
      throw new Error("Claude Code process exited with code 1");
    });
    expect(
      await collect(
        await mcpSessionStderrRun.driver.run(
          runOptions({ nativeSessionId: "live-mcp-session" })
        )
      ),
      "unrelated MCP session not found stderr does not emit SessionExpiredError"
    ).toEqual([
      {
        error: new Error(
          "Claude Code turn failed; raw CLI diagnostics are withheld."
        ),
        type: "error",
      },
    ]);

    const mismatchedIdResult = scripted(async (_settings, { emit }) => {
      await emit({
        errors: ["No conversation found with session ID: different-session-id"],
        is_error: true,
        subtype: "error_during_execution",
        type: "result",
        usage: {},
      } as never);
    });
    expect(
      await collect(
        await mismatchedIdResult.driver.run(
          runOptions({ nativeSessionId: "expected-session-id" })
        )
      ),
      "mismatched session ID diagnostic does not emit SessionExpiredError"
    ).toEqual([
      {
        error: new Error(
          "Claude Code turn failed; raw CLI diagnostics are withheld."
        ),
        type: "error",
      },
    ]);

    const emptyBlockStartResult = scripted(async (_settings, { emit }) => {
      await emit({
        event: {
          content_block: { text: "", type: "text" },
          index: 0,
          type: "content_block_start",
        },
        parent_tool_use_id: null,
        type: "stream_event",
      } as never);
      await emit({
        errors: [
          "No conversation found with session ID: stale-after-empty-start",
        ],
        is_error: true,
        subtype: "error_during_execution",
        type: "result",
        usage: {},
      } as never);
    });
    const emptyBlockStartResultParts: unknown[] = [];
    let emptyBlockStartResultErr: unknown;
    try {
      for await (const part of await emptyBlockStartResult.driver.run(
        runOptions({ nativeSessionId: "stale-after-empty-start" })
      )) {
        emptyBlockStartResultParts.push(part);
      }
    } catch (error) {
      emptyBlockStartResultErr = error;
    }
    expect(
      SessionExpiredError.is(emptyBlockStartResultErr),
      "error result after content_block_start with no delta still throws SessionExpiredError"
    ).toBe(true);
    expect(
      emptyBlockStartResultParts,
      "no orphan text-end emitted before SessionExpiredError after empty content_block_start"
    ).toEqual([]);

    const emptyBlockStartThrow = scripted(async (settings, { emit }) => {
      await emit({
        event: {
          content_block: { thinking: "", type: "thinking" },
          index: 0,
          type: "content_block_start",
        },
        parent_tool_use_id: null,
        type: "stream_event",
      } as never);
      settings.stderr?.(
        "No conversation found with session ID: stale-after-empty-throw\n"
      );
      throw new Error("Claude Code process exited with code 1");
    });
    const emptyBlockStartThrowParts: unknown[] = [];
    let emptyBlockStartThrowErr: unknown;
    try {
      for await (const part of await emptyBlockStartThrow.driver.run(
        runOptions({ nativeSessionId: "stale-after-empty-throw" })
      )) {
        emptyBlockStartThrowParts.push(part);
      }
    } catch (error) {
      emptyBlockStartThrowErr = error;
    }
    expect(
      SessionExpiredError.is(emptyBlockStartThrowErr),
      "iterator error after content_block_start with no delta still throws SessionExpiredError"
    ).toBe(true);
    expect(
      emptyBlockStartThrowParts,
      "no orphan reasoning-end emitted before SessionExpiredError on iterator error"
    ).toEqual([]);
  });
});

describe("the Claude Code provider", () => {
  const made: FakeCli[] = [];
  const cli = (config?: Record<string, unknown>) => {
    const fake = fakeClaudeCli(config);
    made.push(fake);
    return fake;
  };
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const fake of made.splice(0)) {
      await fake.remove();
    }
  });
  const machine = (fake: FakeCli) => ({
    CLAUDE_CONFIG_DIR: fake.root,
    CLAUDE_TEST_ACCOUNT: "machine",
    HOME: fake.root,
    PATH: process.env.PATH ?? "",
  });

  it("discovers models and exposes catalog metadata, textGenerator, and reported cost", async () => {
    const fake = cli({
      models: [
        {
          displayName: "Sonnet",
          resolvedModel: "claude-sonnet-5",
          value: "sonnet",
        },
        {
          description: "Recommended",
          displayName: "Default",
          resolvedModel: "claude-opus-5-5",
          value: "default",
        },
        {
          displayName: "Opus variant",
          resolvedModel: "claude-opus-5-5",
          value: "opus[1m]",
        },
        { displayName: "Canonical Sonnet", value: "claude-sonnet-5" },
      ],
      recordEnv: [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_LATE_TOKEN",
        "CLAUDE_TEST_ACCOUNT",
      ],
    });
    vi.stubEnv("ANTHROPIC_API_KEY", "workspace-key");
    const rows = await claudeCodeModels({
      binPath: fake.bin,
      env: machine(fake),
    });
    expect(
      rows.map(({ description, id, label, modelId, vendor }) => [
        id,
        modelId,
        label,
        description,
        vendor,
      ]),
      "discovered rows"
    ).toEqual([
      ["default", "default", "Default", "Recommended", "anthropic"],
      ["sonnet", "sonnet", "Sonnet", undefined, "anthropic"],
      ["opus[1m]", "opus[1m]", "Opus variant", undefined, "anthropic"],
      [
        "claude-sonnet-5",
        "claude-sonnet-5",
        "Canonical Sonnet",
        undefined,
        "anthropic",
      ],
      [
        "claude-opus-5-5",
        "claude-opus-5-5",
        "Default",
        "Recommended",
        "anthropic",
      ],
    ]);
    expect(
      fake.env()?.ANTHROPIC_API_KEY,
      "listing hides the workspace key"
    ).toBeUndefined();

    const provider = claudeCodeProvider({
      config: {
        available: true,
        defaultSettings: { pathToClaudeCodeExecutable: fake.bin },
      },
      env: machine(fake),
      models: CLAUDE_CODE_DEFAULT_MODELS,
    });
    const models = new Models({ providers: [provider] });
    expect(
      [
        provider.id,
        provider.turnLimit,
        provider.languageModel,
        typeof provider.textGenerator?.generate,
        models.resolve("text").model,
        CLAUDE_CODE_DEFAULT_MODELS.map(({ id }) => id),
      ],
      "registered"
    ).toEqual([
      "claude-code",
      "native",
      undefined,
      "function",
      "sonnet",
      ["sonnet", "opus", "haiku", "fable"],
    ]);

    const driver = createClaudeCodeDriver({
      agentId: "agent-cost",
      createQuery: () =>
        createScriptedClaudeQuery(async (emit) => {
          await emit({
            is_error: false,
            stop_reason: "end_turn",
            subtype: "success",
            total_cost_usd: 0.25,
            type: "result",
            usage: { input_tokens: 3, output_tokens: 2 },
          } as never);
        }).query,
      cwd: "/workspace",
      modelId: "sonnet",
      spawnClaudeCodeProcess: () => {
        throw new Error("unused");
      },
    });
    try {
      const firstParts = await collect(await driver.run(runOptions()));
      const secondParts = await collect(
        await driver.run(runOptions({ nativeSessionId: "native-1" }))
      );
      const finishMeta = (parts: readonly unknown[]) =>
        (
          parts.find((part) => (part as { type: string }).type === "finish") as
            | { providerMetadata?: Record<string, Record<string, unknown>> }
            | undefined
        )?.providerMetadata;
      expect(
        [
          claudeCodeCallCost(finishMeta(firstParts)),
          claudeCodeCallCost(finishMeta(secondParts)),
        ],
        "marks reported cost only on a fresh turn"
      ).toEqual([0.25, undefined]);
    } finally {
      await driver.close?.();
    }
  }, 30_000);

  it("never marks a driver turn that may resume a session", async () => {
    const rows: Partial<Options>[] = [
      { resume: "earlier" },
      { continue: true },
      { sessionId: "11111111-1111-4111-8111-111111111111" },
      { extraArgs: { verbose: null } },
    ];
    const costs: unknown[] = [];
    for (const settings of rows) {
      const driver = createClaudeCodeDriver({
        agentId: "agent-resume-cost",
        createQuery: () =>
          createScriptedClaudeQuery(async (emit) => {
            await emit({
              is_error: false,
              stop_reason: "end_turn",
              subtype: "success",
              total_cost_usd: 0.25,
              type: "result",
              usage: { input_tokens: 3, output_tokens: 2 },
            } as never);
          }).query,
        cwd: "/workspace",
        modelId: "sonnet",
        settings,
        spawnClaudeCodeProcess: () => {
          throw new Error("unused");
        },
      });
      try {
        const parts = await collect(await driver.run(runOptions()));
        const finish = parts.find(
          (part) => (part as { type: string }).type === "finish"
        ) as
          | { providerMetadata?: Record<string, Record<string, unknown>> }
          | undefined;
        costs.push(claudeCodeCallCost(finish?.providerMetadata));
      } finally {
        await driver.close?.();
      }
    }
    expect(costs).toEqual(rows.map(() => undefined));
  });

  it("refuses configuration and discovery it cannot do safely", async () => {
    const dead = cli({ exitAtOnce: true });
    const plain = cli({ models: [{ value: "sonnet" }, { value: "haiku" }] });
    expect(
      (await claudeCodeModels({ binPath: plain.bin, env: machine(plain) })).map(
        ({ id }) => id
      ),
      "a listing without a default"
    ).toEqual(["sonnet", "haiku"]);
    const nameless = cli({ models: [{ displayName: "No id" }] });
    const attempt = (work: () => unknown) => {
      try {
        work();
        return "accepted";
      } catch (error) {
        return (error as Error).message;
      }
    };
    const settings = [
      { env: { ANTHROPIC_API_KEY: "x" } },
      { sdkOptions: { env: { ANTHROPIC_API_KEY: "x" } } },
      { sdkOptions: { spawnClaudeCodeProcess: () => undefined } },
      { spawnClaudeCodeProcess: () => undefined },
    ];
    expect(
      settings.map((defaultSettings) =>
        attempt(() =>
          claudeCodeProvider({
            config: { defaultSettings: defaultSettings as never },
            env: {},
          })
        )
      ),
      "settings that bypass the environment"
    ).toEqual(
      settings.map(
        () =>
          "Claude Code takes its environment only from the provider's env option"
      )
    );
    const provider = claudeCodeProvider({ env: {} });
    expect(
      [provider.available, provider.models, provider.defaults],
      "unconfigured"
    ).toEqual([false, [], undefined]);

    const controller = new AbortController();
    const listings = [
      claudeCodeModels({ binPath: dead.bin, env: {} }),
      claudeCodeModels({ binPath: nameless.bin, env: machine(nameless) }),
      claudeCodeModels({ binPath: dead.bin, env: machine(dead) }),
      claudeCodeModels({
        binPath: dead.bin,
        env: machine(dead),
        signal: AbortSignal.abort(new Error("early")),
      }),
      claudeCodeModels({
        binPath: dead.bin,
        env: machine(dead),
        signal: controller.signal,
      }),
    ];
    controller.abort(new Error("listing cancelled"));
    expect(
      await Promise.all(
        listings.map((listing) =>
          listing.then(
            () => "listed",
            (error: Error) => error.message
          )
        )
      ),
      "discovery"
    ).toEqual([
      "Claude Code discovery requires HOME or CLAUDE_CONFIG_DIR in the provider environment",
      "Claude Code SDK could not list models",
      "Claude Code SDK could not list models",
      "early",
      "listing cancelled",
    ]);
  });
});
