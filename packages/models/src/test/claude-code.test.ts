import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import type {
  Capability,
  HarnessActivity,
  HarnessPermissionRequest,
  HarnessQuestionRequest,
  HarnessToolEvent,
} from "@foundry/core/agents";
import { policyDenial } from "@foundry/core/agents";
import { claudeCodeCallCost, Models } from "@foundry/models";
import {
  CLAUDE_CODE_DEFAULT_MODELS,
  type ClaudeCodeDriverOptions,
  claudeCodeModels,
  claudeCodeProvider,
  createClaudeCodeDriver,
} from "@foundry/models/providers/claude-code";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { ToolSet } from "ai";
import { generateText, jsonSchema, streamText, tool } from "ai";
import {
  type ClaudeCodeSettings,
  createClaudeCodeQueryController,
  type McpSdkServerConfigWithInstance,
  type MessageInjector,
} from "ai-sdk-provider-claude-code";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { collect, runOptions } from "./helpers/fake-app-server";
import { type FakeCli, fakeClaudeCli } from "./helpers/fake-cli";
import { createTestQuestionTool } from "./helpers/question-tool";

const TOOL_META = Symbol.for("foundry.tool-meta");
const REFUSED_INPUT = /^error add: .*expected number/is;
const unregistered = () => Promise.reject(new Error("hook not registered"));

type Script = (
  settings: ClaudeCodeSettings,
  options: LanguageModelV4CallOptions
) => Promise<LanguageModelV4StreamPart[] | undefined> | undefined;

function scripted(
  script: Script,
  options: Partial<ClaudeCodeDriverOptions> = {}
) {
  const seen: {
    modelId?: string;
    options?: LanguageModelV4CallOptions;
    settings?: ClaudeCodeSettings;
  } = {};
  const driver = createClaudeCodeDriver({
    agentId: "agent-1",
    createModel: (modelId, settings) => {
      seen.modelId = modelId;
      seen.settings = settings;
      const model: LanguageModelV4 = {
        doGenerate: () => Promise.reject(new Error("unused")),
        async doStream(callOptions) {
          seen.options = callOptions;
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
    ...options,
  });
  return { driver, seen };
}

const hook = (
  settings: ClaudeCodeSettings,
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
  settings: ClaudeCodeSettings,
  toolName: string,
  input: Record<string, unknown>,
  context: Record<string, unknown>
) =>
  settings.canUseTool?.(toolName, input, {
    requestId: "request",
    signal: new AbortController().signal,
    ...context,
  } as never);

const USAGE = {
  inputTokens: { cacheRead: 8, cacheWrite: undefined, noCache: 2, total: 10 },
  outputTokens: { reasoning: 2, text: 3, total: 5 },
};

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
    const query = {
      interrupt: async () => undefined,
      stopTask: async (id: string) => {
        stopped.push(id);
      },
    };
    const { driver, seen } = scripted(
      async (settings) => {
        settings.onQueryControllerCreated?.(
          createClaudeCodeQueryController(query as never)
        );
        settings.onStreamStart?.({
          inject: (content: string, done?: (delivered: boolean) => void) => {
            injected.push(content);
            done?.(content !== "too late");
          },
        } as MessageInjector);
        const message = (data: Record<string, unknown>) =>
          settings.onSdkMessage?.(data as never);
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
        await message({
          permission_denials: [
            {
              tool_input: { command: "TOKEN=secret rm" },
              tool_name: "Bash",
              tool_use_id: "denied-1",
            },
            {},
          ],
          type: "result",
        });
        await message({
          subtype: "permission_denied",
          tool_input: {},
          tool_name: "Write",
          tool_use_id: "denied-2",
          type: "system",
        });

        const taskActivity =
          activities.find((activity) => activity.nativeId === "task-1")?.id ??
          "";
        await driver.stopActivity?.(taskActivity);
        await driver.steer?.("also this");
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
            { toolUseID: "tool-9" }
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
        return [
          { delta: "plan", id: "r-1", type: "reasoning-delta" },
          { id: "r-1", type: "reasoning-end" },
          { delta: "done", id: "text-1", type: "text-delta" },
          { id: "text-1", type: "text-end" },
          {
            input: "TOKEN=secret",
            toolCallId: "tool-1",
            toolName: "Bash",
            type: "tool-call",
          },
          { error: new Error("raw secret diagnostics"), type: "error" },
          {
            finishReason: { raw: "end_turn", unified: "stop" },
            type: "finish",
            usage: USAGE,
          },
          {
            finishReason: { raw: undefined, unified: "other" },
            type: "finish",
            usage: {
              inputTokens: {
                cacheRead: undefined,
                cacheWrite: undefined,
                noCache: undefined,
                total: undefined,
              },
              outputTokens: {
                reasoning: undefined,
                text: undefined,
                total: undefined,
              },
            },
          },
        ] as LanguageModelV4StreamPart[];
      },
      {
        settings: {
          permissionMode: "bypassPermissions",
          sdkOptions: { permissionMode: "bypassPermissions" },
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
          github__issues: tool({
            execute: ({ label }: { label: string }) => [`#1 ${label}`],
            inputSchema: jsonSchema<{ label: string }>({
              properties: { label: { type: "string" } },
              required: ["label"],
              type: "object",
            }),
          }),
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
      { id: "r-1", text: "plan", type: "reasoning-delta" },
      { id: "r-1", type: "reasoning-end" },
      { id: "text-1", text: "done", type: "text-delta" },
      { id: "text-1", type: "text-end" },
      {
        error: new Error(
          "Claude Code turn failed; raw CLI diagnostics are withheld."
        ),
        type: "error",
      },
      {
        finishReason: "stop",
        rawFinishReason: "end_turn",
        totalUsage: {
          inputTokenDetails: {
            cacheReadTokens: 8,
            cacheWriteTokens: undefined,
            noCacheTokens: 2,
          },
          inputTokens: 10,
          outputTokenDetails: { reasoningTokens: 2, textTokens: 3 },
          outputTokens: 5,
          raw: undefined,
          totalTokens: 15,
        },
        type: "finish",
      },
      {
        finishReason: "other",
        rawFinishReason: undefined,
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
          raw: undefined,
          totalTokens: undefined,
        },
        type: "finish",
      },
    ]);
    expect(seen.settings, "settings").toMatchObject({
      allowedTools: ["Read"],
      continue: false,
      cwd: "/workspace",
      disallowedTools: ["Bash(git push*)"],
      logger: false,
      maxTurns: 4,
      permissionMode: "default",
      resume: "native-1",
      settingSources: [],
      streamingInput: "always",
    });
    expect(
      [
        seen.modelId,
        seen.settings?.sdkOptions,
        Object.keys(seen.settings?.mcpServers ?? {}),
        seen.options?.prompt,
        seen.options?.responseFormat,
      ],
      "call"
    ).toEqual([
      "sonnet",
      undefined,
      ["foundry"],
      [{ content: [{ text: "new input only", type: "text" }], role: "user" }],
      { schema: { type: "object" }, type: "json" },
    ]);
    const served = new Client({ name: "cli", version: "0.0.0" });
    const [near, far] = InMemoryTransport.createLinkedPair();
    const foundry = seen.settings?.mcpServers?.foundry as
      | McpSdkServerConfigWithInstance
      | undefined;
    await foundry?.instance.connect(far);
    await served.connect(near);
    expect(
      [
        (await served.listTools()).tools.map(({ name }) => name),
        await served.callTool({
          arguments: { label: "bug" },
          name: "github__issues",
        }),
      ],
      "host tools served to the CLI, JSON Schema inputs included"
    ).toEqual([
      ["github__issues", "github__search", "question_alias"],
      { content: [{ text: '["#1 bug"]', type: "text" }] },
    ]);
    await served.close();
    expect(
      [sessions, stopped, injected],
      "session, stops and steering"
    ).toEqual([["native-2"], ["task-1"], ["also this", "too late"]]);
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
      "denied-1 Bash refused CLI permission policy refused the tool call",
      "unknown unknown refused CLI permission policy refused the tool call",
      "denied-2 Write refused CLI permission policy refused the tool call",
      "tool-1 Bash started @",
      "tool-1 Bash refused No Bash @",
      "tool-2 Read started",
      "tool-3 Edit started",
      "tool-3 Edit refused No Edit",
      "tool-4 mcp__foundry__question_alias started",
      "tool-5 mcp__foundry__missing started",
      "ask-1 AskUserQuestion started",
      "tool-6 Bash refused No Bash @",
      "tool-8 Edit refused No Edit",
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
      return [];
    });
    const active = driver.run(runOptions());
    await vi.waitFor(() => expect(gate).toBeDefined());
    const failing = createClaudeCodeDriver({
      agentId: "agent-1",
      createModel: () => {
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
        scripted(async () => []).driver.run(
          runOptions({ signal: AbortSignal.abort(new Error("gone")) })
        ),
        scripted(async () => []).driver.run(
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
    expect(await collect(await active), "the first turn still ends").toEqual(
      []
    );
    await expect(
      failing.run(runOptions()),
      "freed after a failure"
    ).rejects.toThrow("model refused");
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
        return [];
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
      ["started", `refused ${reason}`],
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
    const { driver } = scripted(async (settings, options) => {
      parent = options.abortSignal;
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
      return [];
    });
    const events: string[] = [];
    const turn = driver.run(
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
    await collect(await turn);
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
    const { driver } = scripted(async (settings, options) => {
      signal = options.abortSignal;
      settings.onQueryControllerCreated?.(
        createClaudeCodeQueryController({
          interrupt: async () => {
            interrupted.push("interrupt");
          },
        } as never)
      );
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return [];
    });
    const turn = driver.run(runOptions());
    await vi.waitFor(() => expect(signal).toBeDefined());
    await driver.interrupt?.();
    expect([interrupted, signal?.aborted], "interrupted").toEqual([
      ["interrupt"],
      true,
    ]);
    finish();
    await collect(await turn);
    await driver.close?.();
    await driver.interrupt?.();
    expect(interrupted, "nothing left to interrupt").toEqual(["interrupt"]);
  });

  it("runs a real turn through the Claude Code SDK and CLI", async () => {
    const fake = fakeClaudeCli({ reply: "native answer" });
    try {
      const driver = createClaudeCodeDriver({
        agentId: "agent-1",
        cwd: fake.root,
        modelId: "sonnet",
        settings: { pathToClaudeCodeExecutable: fake.bin },
        spawnClaudeCodeProcess: (options) =>
          spawn(options.command, options.args, {
            cwd: options.cwd,
            env: options.env,
            stdio: ["pipe", "pipe", "pipe"],
          }),
      });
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
      fake.remove();
    }
  });
});

describe("the Claude Code provider", () => {
  const made: FakeCli[] = [];
  const cli = (config?: Record<string, unknown>) => {
    const fake = fakeClaudeCli(config);
    made.push(fake);
    return fake;
  };
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const fake of made.splice(0)) {
      fake.remove();
    }
  });
  const machine = (fake: FakeCli) => ({
    CLAUDE_CONFIG_DIR: fake.root,
    CLAUDE_TEST_ACCOUNT: "machine",
    HOME: fake.root,
    PATH: process.env.PATH ?? "",
  });
  const CALL = {
    prompt: [{ content: [{ text: "hi", type: "text" }], role: "user" }],
  } as LanguageModelV4CallOptions;

  it("discovers models and serves them with the provider's own environment and cost", async () => {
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

    vi.stubEnv("FOUNDRY_ROOT", fake.root);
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
        models.resolve("text").model,
        CLAUDE_CODE_DEFAULT_MODELS.map(({ id }) => id),
      ],
      "registered"
    ).toEqual([
      "claude-code",
      "native",
      "sonnet",
      ["sonnet", "opus", "haiku", "fable"],
    ]);
    const model = models
      .resolve("text", "opus")
      .open({ nativeMaxTurns: 7, workingDirectory: fake.root });
    vi.stubEnv("ANTHROPIC_LATE_TOKEN", "late");
    const first = await generateText({ model, prompt: "hi" });
    const second = await generateText({ model, prompt: "again" });
    const streamed = streamText({
      model: models.resolve("text").open(),
      prompt: "hi",
    });
    expect(
      [
        first.text,
        claudeCodeCallCost(first.providerMetadata),
        claudeCodeCallCost(second.providerMetadata),
        await streamed.text,
        claudeCodeCallCost(await streamed.providerMetadata),
      ],
      "answered, with the cost of each fresh call"
    ).toEqual([
      "hello from claude",
      0.25,
      undefined,
      "hello from claude",
      0.25,
    ]);
    const seen = fake.env() ?? {};
    expect(
      [
        seen.ANTHROPIC_API_KEY,
        seen.ANTHROPIC_LATE_TOKEN,
        seen.CLAUDE_TEST_ACCOUNT,
      ],
      "the CLI sees only the provider's environment"
    ).toEqual([undefined, undefined, "machine"]);
    expect(
      readArgv(fake).some((argv) => argv.join(" ").includes("--max-turns")),
      "native turn limit"
    ).toBe(true);
    expect(
      readArgv(fake).some((argv) => argv.join(" ").includes("mcp__foundry")),
      "no tool server without tools"
    ).toBe(false);
    await vi.waitFor(() =>
      expect(fake.records(), "finished calls are forgotten").toEqual([])
    );
  }, 30_000);

  it("serves a session's tools to the CLI and reports its calls by their own names", async () => {
    const fake = cli({
      toolCalls: [
        { input: { a: 2, b: 3 }, name: "add" },
        { input: { text: "hello" }, name: "notes__echo" },
        { input: { a: "two" }, name: "add" },
        { input: {}, name: "guarded" },
        { input: {}, name: "denied" },
        { input: {}, name: "missing" },
      ],
    });
    const ran: string[] = [];
    const sessionTools: ToolSet = {
      add: tool({
        description: "Add two numbers.",
        execute: ({ a, b }) => {
          ran.push("add");
          return { sum: a + b };
        },
        inputSchema: z.object({ a: z.number(), b: z.number() }),
      }),
      denied: tool({
        execute: () => {
          ran.push("denied");
          return policyDenial("Blocked by policy.");
        },
        inputSchema: z.object({}),
      }),
      guarded: tool({
        execute: () => {
          ran.push("guarded");
          return "ran";
        },
        inputSchema: z.object({}),
        needsApproval: () => Promise.resolve(true),
      }),
      notes__echo: tool({
        async *execute({ text }: { text: string }) {
          ran.push("notes__echo");
          yield "partial";
          yield text;
        },
        inputSchema: jsonSchema<{ text: string }>({
          properties: { text: { type: "string" } },
          required: ["text"],
          type: "object",
        }),
      }),
      remote: tool({ inputSchema: z.object({}) }),
    };
    let offered: ToolSet = {};
    const provider = claudeCodeProvider({
      config: {
        available: true,
        defaultSettings: {
          allowedTools: ["Read"],
          mcpServers: { issues: { command: "issues-mcp" } },
          pathToClaudeCodeExecutable: fake.bin,
        },
      },
      env: machine(fake),
      models: CLAUDE_CODE_DEFAULT_MODELS,
    });
    const model = new Models({ providers: [provider] })
      .resolve("text", "sonnet")
      .open({ tools: () => offered });
    offered = sessionTools;

    const streamed = streamText({ model, prompt: "hi", tools: offered });
    const parts: string[] = [];
    for await (const part of streamed.fullStream) {
      if (part.type === "tool-call") {
        parts.push(`call ${part.toolName}`);
      } else if (part.type === "tool-result" || part.type === "tool-error") {
        const shown = part.type === "tool-error" ? part.error : part.output;
        parts.push(
          `${part.type === "tool-error" ? "error" : "result"} ${part.toolName}: ${typeof shown === "string" ? shown : JSON.stringify(shown)}`
        );
      } else if (part.type === "tool-approval-request") {
        parts.push(`approval ${part.toolCall.toolName}`);
      }
    }
    expect(parts, "calls and results").toEqual([
      "call add",
      'result add: {"sum":5}',
      "call notes__echo",
      "result notes__echo: hello",
      "call add",
      expect.stringMatching(REFUSED_INPUT),
      "call mcp__foundry__guarded",
      'error mcp__foundry__guarded: Tool "guarded" needs approval, and no one can approve it in this Claude Code session.',
      "call denied",
      'error denied: Tool "denied" was refused: Blocked by policy.',
      "call mcp__foundry__missing",
      'error mcp__foundry__missing: No tool named "missing".',
    ]);
    expect(ran, "each tool ran once, in the CLI's turn only").toEqual([
      "add",
      "notes__echo",
      "denied",
    ]);

    const again = await generateText({ model, prompt: "again" });
    expect(
      again.content.flatMap((part) =>
        part.type === "tool-call" ? [part.toolName] : []
      ),
      "a later turn reaches the same tools"
    ).toEqual([
      "add",
      "notes__echo",
      "add",
      "mcp__foundry__guarded",
      "denied",
      "mcp__foundry__missing",
    ]);
    expect(
      readFileSync(join(fake.root, "listed"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
      "listed on each turn"
    ).toEqual([
      ["add", "denied", "guarded", "notes__echo"],
      ["add", "denied", "guarded", "notes__echo"],
    ]);
    const argv = readArgv(fake).map((each) => each.join(" "));
    expect(argv.every((line) => line.includes("Read,mcp__foundry"))).toBe(true);
    expect(
      argv.every((line) => line.includes("issues") && line.includes("foundry"))
    ).toBe(true);
  }, 30_000);

  it("never marks a call that may resume a session", async () => {
    const fake = cli();
    const rows: object[] = [
      { resume: "earlier" },
      { continue: true },
      { sessionId: "11111111-1111-4111-8111-111111111111" },
      { sdkOptions: { resume: "earlier" } },
      { continue: false, sdkOptions: { continue: true } },
      { extraArgs: { verbose: null } },
      { sdkOptions: { extraArgs: { verbose: null } } },
    ];
    const costs: unknown[] = [];
    for (const settings of rows) {
      const provider = claudeCodeProvider({
        config: {
          defaultSettings: {
            pathToClaudeCodeExecutable: fake.bin,
            ...settings,
          },
        },
        env: machine(fake),
      });
      const result = await provider.languageModel("sonnet").doGenerate(CALL);
      costs.push(claudeCodeCallCost(result.providerMetadata));
    }
    expect(costs).toEqual(rows.map(() => undefined));
  }, 30_000);

  it("records a failing CLI while it runs and explains the failure with its stderr", async () => {
    const fake = cli();
    const go = join(fake.root, "go");
    fake.configure({ failAfter: go, stderr: "the CLI could not sign in" });
    vi.stubEnv("FOUNDRY_ROOT", fake.root);
    const provider = claudeCodeProvider({
      config: { defaultSettings: { pathToClaudeCodeExecutable: fake.bin } },
      env: machine(fake),
    });
    const generated = Promise.resolve(
      provider.languageModel("sonnet").doGenerate(CALL)
    );
    generated.catch(() => undefined);
    await vi.waitFor(
      () => expect(fake.records(), "recorded while running").toHaveLength(1),
      { timeout: 10_000 }
    );
    writeFileSync(go, "");
    await expect(generated, "explained").rejects.toThrow(
      "stderr (tail): the CLI could not sign in"
    );
    expect(fake.records(), "forgotten after exit").toEqual([]);

    const streamed = await provider.languageModel("sonnet").doStream(CALL);
    const errors: string[] = [];
    for await (const part of streamed.stream as unknown as AsyncIterable<{
      type: string;
      error?: Error;
    }>) {
      if (part.type === "error") {
        errors.push(String(part.error?.message));
      }
    }
    expect(errors, "stream errors carry the stderr").toEqual([
      expect.stringContaining("stderr (tail): the CLI could not sign in"),
    ]);
  }, 30_000);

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
          claudeCodeProvider({ config: { defaultSettings }, env: {} })
        )
      ),
      "settings that bypass the environment"
    ).toEqual(
      settings.map(
        () =>
          "Claude Code takes its environment only from the provider's env option"
      )
    );
    const limits = [0, -1, 1.5, 101, Number.MAX_SAFE_INTEGER + 1];
    expect(
      limits.map((nativeMaxTurns) =>
        attempt(() =>
          claudeCodeProvider({ env: {} }).languageModel("sonnet", {
            nativeMaxTurns,
          })
        )
      ),
      "native limits out of range"
    ).toEqual(
      limits.map(
        () => "Claude Code maxTurns must be an integer between 1 and 100"
      )
    );
    expect(
      [1, 100].map((nativeMaxTurns) =>
        attempt(() =>
          claudeCodeProvider({ env: {} }).languageModel("sonnet", {
            nativeMaxTurns,
          })
        )
      ),
      "native limit boundaries"
    ).toEqual(["accepted", "accepted"]);
    const toolServers = [
      { mcpServers: { foundry: { command: "foundry-mcp" } } },
      { sdkOptions: { mcpServers: {} } },
      { sdkOptions: { allowedTools: ["Read"] } },
    ];
    expect(
      toolServers.flatMap((defaultSettings) => {
        const configured = claudeCodeProvider({
          config: { defaultSettings },
          env: {},
        });
        return [
          attempt(() => configured.languageModel("sonnet")),
          attempt(() =>
            configured.languageModel("sonnet", { tools: () => ({}) })
          ),
        ];
      }),
      "settings that would drop the session's tools"
    ).toEqual(
      toolServers.flatMap(() => [
        "accepted",
        'Claude Code settings already define MCP server "foundry" or replace mcpServers or allowedTools through sdkOptions, which would drop the session\'s tools',
      ])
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

function readArgv(fake: FakeCli): string[][] {
  return readFileSync(join(fake.root, "argv"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}
