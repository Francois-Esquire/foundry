import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Capability,
  type HarnessActivity,
  type HarnessPermissionProfile,
  type HarnessPermissionRequest,
  type HarnessPermissionResult,
  type HarnessQuestionRequest,
  type HarnessToolEvent,
  type RuntimeMode,
  SessionExpiredError,
  TOOL_META,
} from "@foundry/core/agents";
import {
  lookProcesses,
  nodeStartedAt,
  processAlive,
} from "@foundry/lib/node/process-identity";
import { Models } from "@foundry/models";
import { createClaudeCodeTextGenerator } from "@foundry/models/providers/claude-code";
import {
  type CodexDriverOptions,
  codexModels,
  codexProvider,
  createCodexDriver,
  createCodexTextGenerator,
} from "@foundry/models/providers/codex";
import { tool } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { collect, FakeAppServer, runOptions } from "./helpers/fake-app-server";
import {
  createManagedCliScript,
  type ManagedCliScript,
  type ManagedCliWatchdog,
} from "./helpers/fake-cli";
import { createTestQuestionTool } from "./helpers/question-tool";

const PROFILE: HarnessPermissionProfile = {
  allowedTools: [],
  disallowedTools: [],
  maxSteps: 20,
  mode: "attended",
  unresolved: "ask",
};

type Message = Record<string, unknown>;

function harness(options: Partial<CodexDriverOptions> = {}) {
  const children: FakeAppServer[] = [];
  const spawned: { argv: readonly string[]; env: unknown }[] = [];
  const driver = createCodexDriver({
    agentId: "agent-1",
    binPath: "/opt/codex",
    cwd: "/workspace",
    modelId: "gpt-5.5",
    spawn: async (argv, spawnOptions) => {
      spawned.push({ argv, env: spawnOptions.env });
      const child = new FakeAppServer();
      children.push(child);
      return child;
    },
    ...options,
  });
  const child = () => children.at(-1) as FakeAppServer;
  const sent = (method: string) =>
    child().messages.filter((message) => message.method === method);
  const reply = (id: string) =>
    vi.waitFor(() => {
      const message = child().messages.find(
        (entry) => entry.id === id && !("method" in entry)
      );
      if (!message) {
        throw new Error(`no reply to ${id}`);
      }
      return message;
    });
  const request = (id: string, method: string, params: Message) =>
    child().send({ id, method, params });
  const notify = (method: string, params: Message) =>
    child().send({ method, params });
  const completeTurn = (
    turn: Message = { id: "turn-1", status: "completed" },
    threadId = "thread-1"
  ) => notify("turn/completed", { threadId, turn });
  return {
    child,
    children,
    completeTurn,
    driver,
    notify,
    reply,
    request,
    sent,
    spawned,
  };
}

const collabCompleted = (
  item: Record<string, unknown>,
  threadId = "thread-1"
) => ({
  item: {
    senderThreadId: threadId,
    status: "completed",
    type: "collabAgentToolCall",
    ...item,
  },
  threadId,
});

const finishUsage = (
  inputTokens: number,
  outputTokens: number,
  options: {
    readonly cacheReadTokens?: number;
    readonly cacheWriteTokens?: number;
    readonly finishReason?: "stop" | "error";
    readonly noCacheTokens?: number;
    readonly rawFinishReason?: string;
    readonly reasoningTokens?: number;
  } = {}
) => ({
  finishReason: options.finishReason ?? "stop",
  rawFinishReason: options.rawFinishReason ?? "completed",
  totalUsage: {
    inputTokenDetails: {
      cacheReadTokens: options.cacheReadTokens,
      cacheWriteTokens: options.cacheWriteTokens,
      noCacheTokens: options.noCacheTokens,
    },
    inputTokens,
    outputTokenDetails: {
      reasoningTokens: options.reasoningTokens,
      textTokens: undefined,
    },
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  },
  type: "finish",
});

describe("the Codex native driver", () => {
  it("runs native turns end to end through the app-server protocol", async () => {
    const tools: HarnessToolEvent[] = [];
    const permissions: HarnessPermissionRequest[] = [];
    const questions: HarnessQuestionRequest[] = [];
    const sessions: string[] = [];
    const capability: Capability = {
      kind: "mcp.tool",
      serverId: "docs",
      tool: "lookup",
    };
    const codex = harness({
      env: { OPENAI_API_KEY: "env-key" },
      instructions: "Follow the agent instructions",
      networkAccess: true,
    });
    const asked = vi.fn(async () => ({
      answers: { db: ["SQLite"] },
      outcome: "answered" as const,
    }));
    const first = await codex.driver.run(
      runOptions({
        onSessionId: async (id) => {
          sessions.push(id);
        },
        onToolEvent: async (event) => {
          tools.push(event);
        },
        permission: async (request) => {
          permissions.push(request);
          return ["Edit", "host_secret"].includes(request.toolName)
            ? { behavior: "deny", message: `No ${request.toolName}` }
            : { behavior: "allow" };
        },
        profile: { ...PROFILE, allowedTools: ["Edit"] },
        question: async (request) => {
          questions.push(request);
          return { answers: { db: ["Postgres"] }, outcome: "answered" };
        },
        responseFormat: {
          schema: {
            $defs: {
              Address: {
                additionalProperties: false,
                properties: {
                  city: { pattern: "^[A-Z]", title: "City", type: "string" },
                },
                required: ["city"],
                type: "object",
              },
            },
            $schema: "http://json-schema.org/draft-07/schema#",
            definitions: {
              title: { default: "fallback", format: "uri", type: "string" },
            },
            properties: {
              external: { $ref: "https://example.com/schema.json" },
              format: { format: "uri", title: "Format", type: "string" },
              home: { $ref: "#/$defs/Address" },
              items: {
                items: [{ pattern: "x", type: "string" }],
                type: "array",
              },
              label: { $ref: "#/definitions/title" },
              literal: { const: { format: "json", title: "keep" } },
              mode: { enum: [{ format: "raw" }] },
              parent: { $ref: "#" },
            },
            required: ["format"],
            type: "object",
          },
          type: "json",
        },
        tools: {
          ask_user: createTestQuestionTool({
            question: asked,
            sessionId: "session-1",
          }),
          host_json: tool({
            execute: async () => ({ rows: 2 }),
            inputSchema: z.object({}),
          }),
          host_null: tool({
            description: "Returns nothing",
            execute: async () => undefined,
            inputSchema: z.object({}),
          }),
          host_probe: Object.assign(
            tool({
              execute: async ({ value }: { value: string }) => `host:${value}`,
              inputSchema: z.object({ value: z.string() }),
            }),
            {
              [TOOL_META]: {
                capability: () => capability,
                source: "mcp" as const,
              },
            }
          ),
          host_secret: tool({
            execute: async () => "never",
            inputSchema: z.object({}),
          }),
          host_stream: tool({
            async *execute() {
              yield "part";
            },
            inputSchema: z.object({}),
          }),
        },
      })
    );
    const parts = collect(first);

    const [threadStart] = codex.sent("thread/start");
    expect(threadStart?.params, "thread started").toMatchObject({
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      cwd: "/workspace",
      developerInstructions: "Follow the agent instructions",
      ephemeral: false,
      experimentalRawEvents: false,
      model: "gpt-5.5",
      persistExtendedHistory: true,
      sandbox: "workspace-write",
    });
    expect(
      (
        (threadStart?.params ?? { dynamicTools: [] }) as {
          dynamicTools: { name: string; description: string }[];
        }
      ).dynamicTools.map(({ description, name }) => [name, description]),
      "dynamic tools"
    ).toEqual([
      ["ask_user", "Ask the user for information."],
      ["host_json", "host_json"],
      ["host_null", "Returns nothing"],
      ["host_probe", "host_probe"],
      ["host_secret", "host_secret"],
      ["host_stream", "host_stream"],
    ]);
    const turnStartParams = codex.sent("turn/start")[0]?.params as
      | Record<string, unknown>
      | undefined;
    expect(turnStartParams, "turn started").toMatchObject({
      input: [{ text: "new input only", text_elements: [], type: "text" }],
      sandboxPolicy: {
        networkAccess: true,
        type: "workspaceWrite",
        writableRoots: ["/workspace"],
      },
      threadId: "thread-1",
    });
    expect(
      turnStartParams?.outputSchema,
      "Codex schema sanitizer preserves $defs, definitions, local $ref, and const/enum literals while stripping unsupported keywords and external refs"
    ).toEqual({
      $defs: {
        Address: {
          additionalProperties: false,
          properties: { city: { type: "string" } },
          required: ["city"],
          type: "object",
        },
      },
      definitions: { title: { type: "string" } },
      properties: {
        external: {},
        format: { type: "string" },
        home: { $ref: "#/$defs/Address" },
        items: { items: [{ type: "string" }], type: "array" },
        label: { $ref: "#/definitions/title" },
        literal: { const: { format: "json", title: "keep" } },
        mode: { enum: [{ format: "raw" }] },
        parent: { $ref: "#" },
      },
      required: ["format"],
      type: "object",
    });
    expect(
      [
        codex.spawned[0],
        codex.sent("account/login/start")[0]?.params,
        sessions,
      ],
      "process, login and session"
    ).toEqual([
      {
        argv: ["/opt/codex", "app-server"],
        env: { OPENAI_API_KEY: "env-key" },
      },
      { apiKey: "env-key", type: "apiKey" },
      ["thread-1"],
    ]);

    codex.notify("item/started", {
      item: {
        command: "TOKEN=secret ls",
        id: "cmd-1",
        type: "commandExecution",
      },
    });
    codex.request("approve-cmd", "item/commandExecution/requestApproval", {
      command: "TOKEN=secret ls",
      itemId: "cmd-1",
    });
    codex.notify("item/completed", {
      item: { id: "cmd-1", status: "completed", type: "commandExecution" },
    });
    codex.request("approve-edit", "item/fileChange/requestApproval", {
      itemId: "edit-1",
    });
    await codex.reply("approve-edit");
    codex.request("approve-perm", "item/permissions/requestApproval", {
      itemId: "perm-1",
      permissions: { network: true },
    });
    codex.request("approve-denied", "item/permissions/requestApproval", {
      permissions: { network: true },
    });
    for (const item of [
      { id: "edit-2", status: "failed", type: "fileChange" },
      { id: "edit-3", status: "declined", type: "fileChange" },
      {
        id: "mcp-1",
        success: false,
        tool: "docs__search",
        type: "mcpToolCall",
      },
      { id: "note", type: "agentMessage" },
      { type: "webSearch" },
    ]) {
      codex.notify("item/completed", { item });
    }
    const calls: [string, string, unknown][] = [
      ["call-ok", "host_probe", { value: "ok" }],
      ["call-bad", "host_probe", { value: 42 }],
      ["call-json", "host_json", {}],
      ["call-null", "host_null", {}],
      ["call-stream", "host_stream", {}],
      ["call-missing", "nope", {}],
      ["call-denied", "host_secret", {}],
      [
        "call-question",
        "ask_user",
        { questions: [{ id: "db", question: "Which?" }] },
      ],
    ];
    for (const [callId, name, args] of calls) {
      codex.request(callId, "item/tool/call", {
        arguments: args,
        callId,
        tool: name,
      });
      await codex.reply(callId);
    }
    codex.request("no-call-id", "item/tool/call", {
      arguments: {},
      tool: "host_json",
    });
    await codex.reply("no-call-id");
    codex.request("ask", "item/tool/requestUserInput", {
      itemId: "ask-1",
      questions: [{ id: "db", question: "Which database?" }],
    });
    await codex.reply("ask");
    codex.request("elicit", "mcpServer/elicitation/request", {});
    codex.request("other", "something/unknown", {});
    codex.notify("turn/started", {
      turn: { id: "turn-9", status: "inProgress" },
    });
    codex.notify("item/agentMessage/delta", { delta: "done", itemId: "m1" });
    codex.notify("item/agentMessage/delta", {});
    codex.notify("item/reasoning/textDelta", { delta: "think", itemId: "r1" });
    codex.notify("item/reasoning/summaryTextDelta", {
      delta: "sum",
      itemId: "r1",
    });
    codex.notify("thread/tokenUsage/updated", {
      tokenUsage: {
        last: {
          cachedInputTokens: 1,
          inputTokens: 2,
          outputTokens: 1,
          totalTokens: 3,
        },
      },
    });
    codex.notify("thread/tokenUsage/updated", {
      tokenUsage: {
        last: {
          cachedInputTokens: 3,
          inputTokens: 5,
          outputTokens: 2,
          totalTokens: 7,
        },
      },
    });
    codex.notify("error", {});
    codex.notify("thread/unknown", {});
    await codex.reply("other");
    await codex.driver.steer?.("also this");
    expect(codex.sent("turn/steer")[0]?.params, "steered").toEqual({
      expectedTurnId: "turn-9",
      input: [{ text: "also this", text_elements: [], type: "text" }],
      threadId: "thread-1",
    });
    codex.completeTurn({ id: "turn-9", status: "completed" });

    expect(await parts, "first turn").toEqual([
      { id: "m1", text: "done", type: "text-delta" },
      { id: "", text: "", type: "text-delta" },
      { id: "r1", text: "think", type: "reasoning-delta" },
      { id: "r1", text: "sum", type: "reasoning-delta" },
      {
        error: new Error(
          "Codex turn failed; raw CLI diagnostics are withheld."
        ),
        type: "error",
      },
      finishUsage(5, 2, { cacheReadTokens: 3, noCacheTokens: 2 }),
    ]);
    const replies = Object.fromEntries(
      await Promise.all(
        [
          "approve-cmd",
          "approve-edit",
          "approve-perm",
          "approve-denied",
          ...calls.map(([id]) => id),
          "no-call-id",
          "ask",
          "elicit",
          "other",
        ].map(async (id) => {
          const { result, error } = await codex.reply(id);
          return [id, result ?? error];
        })
      )
    );
    const text = (value: string, success: boolean) => ({
      contentItems: [{ text: value, type: "inputText" }],
      success,
    });
    expect(replies, "replies to the app-server").toEqual({
      "approve-cmd": { decision: "accept" },
      "approve-denied": { permissions: { network: true }, scope: "turn" },
      "approve-edit": { decision: "decline" },
      "approve-perm": { permissions: { network: true }, scope: "turn" },
      ask: { answers: { db: { answers: ["Postgres"] } } },
      "call-bad": text("Host tool failed", false),
      "call-denied": text("No host_secret", false),
      "call-json": text('{"rows":2}', true),
      "call-missing": text("Unknown host tool", false),
      "call-null": text("null", true),
      "call-ok": text("host:ok", true),
      "call-question": text(
        JSON.stringify({ answers: { db: ["SQLite"] }, outcome: "answered" }),
        true
      ),
      "call-stream": text("Host tool failed", false),
      elicit: { action: "decline", content: null },
      "no-call-id": text('{"rows":2}', true),
      other: { code: -32_601, message: "Unsupported host request" },
    });
    expect(
      tools.map(({ outcome, reason, toolCallId, toolName }) =>
        [toolCallId, toolName, outcome, reason].filter(Boolean).join(" ")
      ),
      "tool events"
    ).toEqual([
      "cmd-1 Bash started",
      "cmd-1 Bash ran",
      "edit-1 Edit denied No Edit",
      "edit-2 Edit failed CLI tool failed",
      "edit-3 Edit denied CLI tool denied",
      "mcp-1 docs__search failed CLI tool failed",
      "unknown webSearch ran",
      "call-ok host_probe started",
      "call-ok host_probe ran",
      "call-bad host_probe started",
      "call-bad host_probe failed Host tool failed",
      "call-json host_json started",
      "call-json host_json ran",
      "call-null host_null started",
      "call-null host_null ran",
      "call-stream host_stream started",
      "call-stream host_stream failed Host tool failed",
      "call-missing nope started",
      "call-missing nope failed Unknown host tool",
      "call-denied host_secret started",
      "call-denied host_secret denied No host_secret",
      "call-question ask_user started",
      "call-question ask_user ran",
      "no-call-id host_json started",
      "no-call-id host_json ran",
      "ask-1 requestUserInput started",
      "ask-1 requestUserInput ran",
    ]);
    expect(JSON.stringify(tools), "tool events withhold inputs").not.toContain(
      "secret ls"
    );
    expect(
      permissions.map(({ capability: cap, source, toolCallId, toolName }) => ({
        ...(cap ? { cap } : {}),
        ...(source ? { source } : {}),
        toolCallId,
        toolName,
      })),
      "permission requests"
    ).toEqual([
      { toolCallId: "cmd-1", toolName: "Bash" },
      { toolCallId: "edit-1", toolName: "Edit" },
      { toolCallId: "perm-1", toolName: "item/permissions/requestApproval" },
      {
        toolCallId: "approve-denied",
        toolName: "item/permissions/requestApproval",
      },
      {
        cap: capability,
        source: "mcp",
        toolCallId: "call-ok",
        toolName: "host_probe",
      },
      {
        cap: capability,
        source: "mcp",
        toolCallId: "call-bad",
        toolName: "host_probe",
      },
      { toolCallId: "call-json", toolName: "host_json" },
      { toolCallId: "call-null", toolName: "host_null" },
      { toolCallId: "call-stream", toolName: "host_stream" },
      { toolCallId: "call-denied", toolName: "host_secret" },
      { toolCallId: "no-call-id", toolName: "host_json" },
    ]);
    expect(
      [questions.map((request) => request.toolCallId), asked.mock.calls.length],
      "questions"
    ).toEqual([["ask-1"], 1]);

    const second = await codex.driver.run(
      runOptions({ nativeSessionId: "ignored", profile: PROFILE })
    );
    expect(
      codex.sent("thread/resume")[0]?.params,
      "resumed thread"
    ).toMatchObject({
      excludeTurns: true,
      sandbox: "read-only",
      threadId: "thread-1",
    });
    expect(codex.sent("turn/start")[1]?.params, "read-only turn").toMatchObject(
      { sandboxPolicy: { type: "readOnly" } }
    );
    codex.completeTurn({ status: "failed" });
    expect(await collect(second), "failed turn").toEqual([
      { error: new Error("Codex turn failed."), type: "error" },
    ]);

    const third = await codex.driver.run(runOptions({ profile: PROFILE }));
    codex.notify("turn/started", { turn: { id: "turn-3" } });
    codex.completeTurn({});
    expect(await collect(third), "turn without a status").toEqual([
      { error: new Error("Codex turn failed."), type: "error" },
    ]);

    const lateTurn = await codex.driver.run(runOptions({ profile: PROFILE }));
    await vi.waitFor(() => expect(codex.sent("turn/start")).toHaveLength(4));
    const heldReply = codex.child().holdNextInterrupt();
    const lateInterrupt = codex.driver.interrupt?.();
    const releaseInterrupt = await heldReply;
    codex.completeTurn();
    await collect(lateTurn);
    const replacement = await codex.driver.run(
      runOptions({ profile: PROFILE })
    );
    await vi.waitFor(() => expect(codex.sent("turn/start")).toHaveLength(5));
    expect(
      codex.children,
      "replacement turn reuses the live app-server connection"
    ).toHaveLength(1);
    releaseInterrupt();
    await lateInterrupt;
    expect(
      codex.child().killed,
      "late interrupt reply does not close the reused connection"
    ).toBe(false);
    codex.notify("item/agentMessage/delta", {
      delta: "survived",
      threadId: "thread-1",
    });
    codex.completeTurn();
    expect(
      await collect(replacement),
      "replacement turn completes cleanly after late interrupt resolves"
    ).toContainEqual({
      id: expect.any(String),
      text: "survived",
      type: "text-delta",
    });

    const fourth = await codex.driver.run(runOptions({ profile: PROFILE }));
    await vi.waitFor(() => expect(codex.sent("turn/start")).toHaveLength(6));
    await codex.driver.interrupt?.();
    expect(codex.sent("turn/interrupt").at(-1)?.params, "interrupted").toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
    });
    expect(await collect(fourth), "interrupted turn").toEqual([
      { error: new Error("Codex turn interrupted."), type: "error" },
    ]);
    expect(
      codex.children.map((child) => child.killed),
      "killed"
    ).toEqual([true]);

    const fifth = await codex.driver.run(runOptions({ profile: PROFILE }));
    expect(
      codex.children,
      "a new app-server after the old one closed"
    ).toHaveLength(2);
    await codex.driver.close?.();
    expect(await collect(fifth), "closed").toEqual([
      { error: new Error("Codex connection closed."), type: "error" },
    ]);
    expect(codex.child().killed, "killed on close").toBe(true);
  });

  it("maps RuntimeModes, exposes capabilities, and enforces Write denial on fileChange", async () => {
    const modeExpectations: readonly [
      RuntimeMode,
      Record<string, unknown>,
      Record<string, unknown>,
    ][] = [
      [
        "approval-required",
        {
          approvalPolicy: "untrusted",
          approvalsReviewer: "user",
          sandbox: "read-only",
        },
        { type: "readOnly" },
      ],
      [
        "auto-accept-edits",
        {
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          sandbox: "workspace-write",
        },
        { type: "workspaceWrite" },
      ],
      [
        "auto",
        {
          approvalPolicy: "on-request",
          approvalsReviewer: "auto_review",
          sandbox: "workspace-write",
        },
        { type: "workspaceWrite" },
      ],
      [
        "full-access",
        {
          approvalPolicy: {
            granular: {
              mcp_elicitations: true,
              request_permissions: false,
              rules: false,
              sandbox_approval: false,
              skill_approval: false,
            },
          },
          sandbox: "danger-full-access",
        },
        { type: "dangerFullAccess" },
      ],
    ];
    expect(harness().driver.capabilities, "Codex capabilities").toEqual({
      deferredApprovals: true,
      interruption: true,
      nativeAutoReview: true,
      nativeCodingTools: true,
      nativeQuestions: true,
      nativeTools: ["Bash", "shell", "Write", "Edit", "fileChange"],
      resume: true,
      steering: true,
      structuredOutput: true,
      supportedRuntimeModes: [
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ],
    });
    for (const [runtimeMode, threadPatch, sandboxPolicy] of modeExpectations) {
      const codex = harness();
      const parts = collect(
        await codex.driver.run(
          runOptions({ profile: { ...PROFILE, runtimeMode } })
        )
      );
      expect(
        codex.sent("thread/start")[0]?.params,
        `Codex thread/start for ${runtimeMode}`
      ).toMatchObject(threadPatch);
      expect(
        codex.sent("turn/start")[0]?.params,
        `Codex turn/start for ${runtimeMode}`
      ).toMatchObject({ sandboxPolicy });
      codex.completeTurn();
      await parts;
      await codex.driver.close?.();
    }

    const denied = harness();
    const deniedEvents: HarnessToolEvent[] = [];
    const permission = vi.fn(
      async (): Promise<HarnessPermissionResult> => ({ behavior: "allow" })
    );
    const stream = await denied.driver.run(
      runOptions({
        onToolEvent: async (event) => {
          deniedEvents.push(event);
        },
        permission,
        profile: {
          ...PROFILE,
          allowedTools: ["Edit"],
          disallowedTools: ["Write"],
        },
      })
    );
    const parts = collect(stream);
    denied.request("fc-denied", "item/fileChange/requestApproval", {
      itemId: "fc-1",
      path: "README.md",
    });
    expect(await denied.reply("fc-denied")).toEqual({
      id: "fc-denied",
      result: { decision: "decline" },
    });
    denied.completeTurn();
    await parts;
    expect(
      permission,
      "disallowedTools Write declines fileChange without calling run.permission"
    ).not.toHaveBeenCalled();
    expect(
      deniedEvents,
      "disallowedTools Write emits denied outcome for fileChange"
    ).toContainEqual(
      expect.objectContaining({
        outcome: "denied",
        reason: "Denied by harness profile.",
        toolCallId: "fc-1",
        toolName: "Edit",
      })
    );
  });

  it("refuses turns it cannot run, mostly before launching anything", async () => {
    const rows: [
      string,
      Partial<CodexDriverOptions>,
      Parameters<typeof runOptions>[0],
      string,
    ][] = [
      [
        "deny restriction",
        {},
        { profile: { ...PROFILE, disallowedTools: ["Bash(git push*)"] } },
        "Codex cannot enforce deny restriction Bash(git push*) through app-server. Remove this restriction or use Claude Code; unsupported deny restrictions fail before launch.",
      ],
      [
        "step limit",
        {},
        { profile: { ...PROFILE, maxSteps: 0 } },
        "Harness maxSteps must be a positive safe integer.",
      ],
      [
        "file input",
        {},
        {
          input: {
            parts: [{ data: "x", mediaType: "image/png", type: "file" }],
          } as never,
          profile: PROFILE,
        },
        "CLI harness input currently supports text parts only.",
      ],
      [
        "tool without execute",
        {},
        {
          profile: PROFILE,
          tools: { bare: tool({ inputSchema: z.object({}) }) },
        },
        "Codex host tool bare requires an execute function.",
      ],
      [
        "no thread id",
        {},
        { nativeSessionId: "lost", profile: PROFILE },
        "Codex app-server did not return a thread id.",
      ],
    ];
    const outcomes: string[] = [];
    for (const [, options, run] of rows) {
      const codex = harness(options);
      const pending = codex.driver.run(runOptions(run));
      await Promise.resolve();
      codex.children[0]?.resumeResponses.set("lost", { thread: {} });
      outcomes.push(
        await pending.then(
          () => "ran",
          (error: Error) => error.message
        )
      );
      expect(
        codex.children.every((child) => child.killed),
        "no app-server left running"
      ).toBe(true);
    }
    expect(outcomes).toEqual(rows.map(([, , , message]) => message));
  });

  it("chooses the narrowest sandbox the profile allows", async () => {
    const rows: [
      Partial<HarnessPermissionProfile>,
      CodexDriverOptions["sandboxPolicy"],
      string,
    ][] = [
      [{}, undefined, "read-only"],
      [{ allowedTools: ["Write"] }, undefined, "workspace-write"],
      [{ allowedTools: ["fileChange"] }, undefined, "workspace-write"],
      [
        { allowedTools: ["Edit"], disallowedTools: ["Write"] },
        undefined,
        "read-only",
      ],
      [{ allowedTools: ["Edit"] }, "read-only", "read-only"],
      [{ allowedTools: ["Edit"] }, "workspace-write", "workspace-write"],
    ];
    const chosen: unknown[] = [];
    for (const [profile, sandboxPolicy] of rows) {
      const codex = harness(sandboxPolicy ? { sandboxPolicy } : {});
      const stream = await codex.driver.run(
        runOptions({ profile: { ...PROFILE, ...profile } })
      );
      chosen.push(codex.sent("thread/start")[0]?.params?.["sandbox" as never]);
      await codex.driver.close?.();
      await collect(stream);
    }
    expect(chosen).toEqual(rows.map(([, , sandbox]) => sandbox));
  });

  it("signs in with subscription tokens ahead of API keys and refreshes them on the host", async () => {
    const refresh = vi.fn(
      async (request: { reason: string; previousAccountId?: string }) => ({
        accessToken: `fresh-${request.reason}`,
        chatgptAccountId: request.previousAccountId ?? "none",
      })
    );
    const subscribed = harness({
      apiKey: "unused-api-key",
      chatgptAuthTokens: {
        accessToken: "subscription",
        chatgptAccountId: "account-1",
      },
      refreshChatgptAuthTokens: refresh,
    });
    const stream = await subscribed.driver.run(
      runOptions({ profile: PROFILE })
    );
    subscribed.request("refresh-1", "account/chatgptAuthTokens/refresh", {
      previousAccountId: "account-1",
      reason: "unauthorized",
    });
    subscribed.request("refresh-2", "account/chatgptAuthTokens/refresh", {});
    expect(
      [
        subscribed.sent("account/login/start")[0]?.params,
        (await subscribed.reply("refresh-1")).result,
        (await subscribed.reply("refresh-2")).result,
      ],
      "subscription"
    ).toEqual([
      {
        accessToken: "subscription",
        chatgptAccountId: "account-1",
        type: "chatgptAuthTokens",
      },
      { accessToken: "fresh-unauthorized", chatgptAccountId: "account-1" },
      { accessToken: "fresh-expired", chatgptAccountId: "none" },
    ]);
    expect(JSON.stringify(subscribed.child().messages)).not.toContain(
      "unused-api-key"
    );
    subscribed.completeTurn({ status: "completed" });
    await collect(stream);

    const unrefreshable = harness({
      chatgptAuthTokens: {
        accessToken: "subscription",
        chatgptAccountId: "account-1",
      },
    });
    const second = await unrefreshable.driver.run(
      runOptions({ profile: PROFILE })
    );
    unrefreshable.request("refresh", "account/chatgptAuthTokens/refresh", {});
    expect(
      (await unrefreshable.reply("refresh")).error,
      "no refresher"
    ).toEqual({
      code: -32_000,
      message:
        "Codex subscription access token expired. Refresh the host login and start a new turn.",
    });
    unrefreshable.completeTurn({ status: "completed" });
    await collect(second);

    const anonymous = harness();
    const third = await anonymous.driver.run(runOptions({ profile: PROFILE }));
    expect(
      anonymous.sent("account/login/start"),
      "no credentials, no login"
    ).toEqual([]);
    anonymous.completeTurn({ status: "completed" });
    await collect(third);
  });

  it("stops a turn that exceeds its step limit through tools or approvals", async () => {
    const outcomes: unknown[] = [];
    for (const kind of ["tool", "command", "permissions"]) {
      const codex = harness();
      const execute = vi.fn(async () => "ok");
      const stream = await codex.driver.run(
        runOptions({
          permission: async () => ({ behavior: "allow" }),
          profile: { ...PROFILE, maxSteps: 1 },
          tools: { probe: tool({ execute, inputSchema: z.object({}) }) },
        })
      );
      const send = (id: string) =>
        kind === "tool"
          ? codex.request(id, "item/tool/call", {
              arguments: {},
              callId: id,
              tool: "probe",
            })
          : codex.request(
              id,
              kind === "command"
                ? "item/commandExecution/requestApproval"
                : "item/permissions/requestApproval",
              { itemId: id, permissions: { network: true } }
            );
      send("step-1");
      await codex.reply("step-1");
      send("step-2");
      const parts = await collect(stream);
      outcomes.push([
        parts,
        (await codex.reply("step-1")).result,
        codex.child().killed,
      ]);
    }
    const limit = {
      error: new Error("Codex exceeded the harness tool step limit."),
      type: "error",
    };
    expect(outcomes).toEqual([
      [
        [limit],
        { contentItems: [{ text: "ok", type: "inputText" }], success: true },
        true,
      ],
      [[limit], { decision: "accept" }, true],
      [[limit], { permissions: { network: true }, scope: "turn" }, true],
    ]);
  });

  it("fails the turn when the app-server misbehaves, withholding its diagnostics", async () => {
    const rows: [
      string,
      (codex: ReturnType<typeof harness>) => void,
      string,
    ][] = [
      [
        "invalid JSON",
        (codex) => codex.child().sendRaw("secret{\n"),
        "Codex app-server emitted invalid JSON.",
      ],
      [
        "oversized frame",
        (codex) => codex.child().sendRaw("x".repeat(8 * 1024 * 1024 + 1)),
        "Codex app-server protocol line exceeded size limit.",
      ],
      [
        "exit",
        (codex) => {
          codex.child().emitExit(1, null);
          codex.child().closeStdout();
        },
        "Codex app-server process exited.",
      ],
      [
        "process error",
        (codex) => codex.child().emitError(new Error("secret")),
        "Codex app-server transport failed.",
      ],
      [
        "stdin error",
        (codex) => {
          codex.child().failNextWrite(new Error("secret"));
          codex.driver.steer?.("trigger").catch(() => undefined);
        },
        "Codex app-server stdin transport failed.",
      ],
      [
        "stdout error",
        (codex) => codex.child().errorStdout(new Error("secret")),
        "Codex app-server stdout transport failed.",
      ],
      [
        "host failure",
        (codex) =>
          codex.request("boom", "item/commandExecution/requestApproval", {
            itemId: "x",
          }),
        "Codex host request failed.",
      ],
      ["turn aborted", () => undefined, "Codex turn canceled."],
    ];
    const outcomes: unknown[] = [];
    for (const [name, misbehave] of rows) {
      const codex = harness();
      const abort = new AbortController();
      const stream = await codex.driver.run(
        runOptions({
          permission: async () => {
            throw new Error("secret");
          },
          profile: PROFILE,
          signal: abort.signal,
        })
      );
      codex.child().sendRaw("\n");
      misbehave(codex);
      if (name === "turn aborted") {
        abort.abort();
      }
      outcomes.push(await collect(stream));
    }
    expect(outcomes).toEqual(
      rows.map(([, , message]) => [
        { error: new Error(message), type: "error" },
      ])
    );
    expect(JSON.stringify(outcomes)).not.toContain("secret");

    class RefusingAppServer extends FakeAppServer {
      override send(message: Message): void {
        super.send(
          message.id === 2 ? { error: { message: "secret" }, id: 2 } : message
        );
      }
    }
    const refusing = harness({
      spawn: async () => {
        const child = new RefusingAppServer();
        child.send({ id: 999, result: {} });
        child.send({ result: {} });
        return child;
      },
    });
    await expect(
      refusing.driver.run(runOptions({ profile: PROFILE })),
      "a rejected request"
    ).rejects.toThrow("Codex app-server rejected a request.");
  });

  it("asks native questions and refuses answers it cannot use", async () => {
    const dbQ = [{ id: "db", question: "Which?" }];
    const invalidMsg = "Question answer is missing or invalid.";
    const rows: [
      string,
      HarnessQuestionRequest["questions"] | unknown,
      unknown,
      unknown,
    ][] = [
      [
        "answered",
        dbQ,
        { answers: { db: ["SQLite"] }, outcome: "answered" },
        { answers: { db: { answers: ["SQLite"] } } },
      ],
      [
        "multi",
        [{ id: "db", multiSelect: true, options: null, question: "Which?" }],
        { answers: { db: ["a", "b"] }, outcome: "answered" },
        { answers: { db: { answers: ["a", "b"] } } },
      ],
      [
        "declined",
        dbQ,
        { outcome: "declined", reason: "User declined" },
        { code: -32_000, message: "User declined" },
      ],
      [
        "empty",
        dbQ,
        { answers: {}, outcome: "answered" },
        { code: -32_000, message: invalidMsg },
      ],
      [
        "blank",
        dbQ,
        { answers: { db: [" "] }, outcome: "answered" },
        { code: -32_000, message: invalidMsg },
      ],
      [
        "too many",
        dbQ,
        { answers: { db: ["a", "b"] }, outcome: "answered" },
        { code: -32_000, message: invalidMsg },
      ],
      ["no id", [{ question: "Which?" }], undefined, undefined],
      [
        "duplicate ids",
        [
          { id: "a", question: "One?" },
          { id: "a", question: "Two?" },
        ],
        undefined,
        undefined,
      ],
      [
        "four questions",
        [1, 2, 3, 4].map((n) => ({ id: `q${n}`, question: "?" })),
        undefined,
        undefined,
      ],
    ];
    const outcomes: unknown[] = [];
    for (const [, questions, answer] of rows) {
      const codex = harness();
      const events: string[] = [];
      const stream = await codex.driver.run(
        runOptions({
          onToolEvent: async (event) => {
            events.push(event.outcome);
          },
          profile: PROFILE,
          question: async () => answer as never,
        })
      );
      codex.request("q", "item/tool/requestUserInput", {
        itemId: "ask-1",
        questions,
      });
      const reply = answer === undefined ? undefined : await codex.reply("q");
      if (answer !== undefined) {
        codex.completeTurn({ status: "completed" });
      }
      await collect(stream);
      outcomes.push([reply?.result ?? reply?.error, events]);
    }
    expect(outcomes).toEqual(
      rows.map(([, , answer, reply]) => [
        reply,
        answer === undefined
          ? ["started", "failed"]
          : ["started", (reply as { code?: number }).code ? "refused" : "ran"],
      ])
    );
  });

  it.each(["abort", "interrupt", "close"] as const)(
    "drops a pending question without answering when the turn ends by %s",
    async (kind) => {
      const codex = harness();
      const abort = new AbortController();
      let asked: HarnessQuestionRequest | undefined;
      const stream = await codex.driver.run(
        runOptions({
          profile: PROFILE,
          question: (request) => {
            asked = request;
            return new Promise(() => undefined);
          },
          signal: abort.signal,
        })
      );
      codex.request("q", "item/tool/requestUserInput", {
        itemId: "ask-1",
        questions: [{ id: "db", question: "Which?" }],
      });
      await vi.waitFor(() => expect(asked).toBeDefined());
      await {
        abort: () => abort.abort(),
        close: () => codex.driver.close?.(),
        interrupt: () => codex.driver.interrupt?.(),
      }[kind]?.();
      expect(await collect(stream), "ended").toEqual([
        expect.objectContaining({ type: "error" }),
      ]);
      expect(
        [
          asked?.signal.aborted,
          codex.child().killed,
          codex.child().messages.some((m) => m.id === "q"),
        ],
        "dropped"
      ).toEqual([true, true, false]);
    }
  );

  it("observes native subagents without letting them finish the parent turn", async () => {
    const codex = harness();
    const activities: HarnessActivity[] = [];
    const approvals: HarnessPermissionRequest[] = [];
    const childQuestions: HarnessQuestionRequest[] = [];
    let pendingQuestion: HarnessQuestionRequest | undefined;
    const parentAbort = new AbortController();
    const shared = createTestQuestionTool({
      question: async (request) => {
        childQuestions.push(request);
        return { answers: { choice: ["yes"] }, outcome: "answered" };
      },
      sessionId: "session-1",
    });
    const input = runOptions({
      onActivity: async (activity) => {
        activities.push(activity);
      },
      permission: async (request) => {
        request.signal.throwIfAborted();
        approvals.push(request);
        return { behavior: "allow" };
      },
      profile: PROFILE,
      question: (request) => {
        if (request.toolCallId === "stuck") {
          pendingQuestion = request;
          return new Promise(() => undefined);
        }
        childQuestions.push(request);
        return Promise.resolve({
          answers: { choice: ["yes"] },
          outcome: "answered",
        });
      },
      signal: parentAbort.signal,
      tools: { ask_user: shared },
    });
    const latest = (nativeId: string) =>
      activities.findLast((activity) => activity.nativeId === nativeId);
    const first = await codex.driver.run(input);
    codex.children[0]?.resumeResponses.set("snap", {
      initialTurnsPage: {
        data: [
          { id: "already", startedAt: 1_700_000_000, status: "inProgress" },
          { status: "completed" },
        ],
      },
      thread: {
        createdAt: 1_699_999_900,
        id: "snap",
        name: "Inspect snapshot diffs",
        preview: "Inspect snapshot diffs in full",
      },
    });
    codex.children[0]?.resumeResponses.set("flat", {
      thread: { agentRole: "reviewer", id: "flat" },
    });
    codex.notify(
      "item/completed",
      collabCompleted({
        agentsStates: {
          child: { message: "Exploring", status: "running" },
          done: { status: "completed" },
          snap: { status: "pendingInit" },
        },
        id: "spawn",
        prompt: "Audit authentication flow\nCheck edge cases",
        receiverThreadIds: ["child", 7],
        tool: "spawnAgent",
      })
    );
    codex.notify(
      "item/completed",
      collabCompleted({
        agentsStates: { flat: {} },
        id: "wait-flat",
        tool: "wait",
      })
    );
    codex.notify(
      "item/completed",
      collabCompleted(
        {
          agentsStates: { grandchild: { status: "errored" } },
          id: "spawn-2",
          prompt: "Verify migration SQL",
          tool: "spawnAgent",
        },
        "child"
      )
    );
    codex.notify(
      "item/completed",
      collabCompleted({
        agentsStates: { child: { message: "Exploring", status: "running" } },
        id: "send-1",
        prompt: "Follow-up instruction that must not replace spawn prompt",
        receiverThreadIds: ["child"],
        tool: "sendInput",
      })
    );
    codex.notify("item/agentMessage/delta", {
      delta: "private child",
      threadId: "child",
    });
    codex.notify("turn/started", {
      threadId: "child",
      turn: {
        id: "child-turn",
        startedAt: 1_700_000_010,
        status: "inProgress",
      },
    });
    await vi.waitFor(() =>
      expect(latest("snap")?.actions, "snapshot turn").toEqual(["stop"])
    );
    await vi.waitFor(() =>
      expect(latest("child")?.actions, "child turn").toEqual(["stop"])
    );
    expect(
      ["child", "done", "snap", "flat", "grandchild"].map((id) => [
        latest(id)?.status,
        latest(id)?.title,
        latest(id)?.summary,
        latest(id)?.parentId === undefined,
      ]),
      "subagents"
    ).toEqual([
      ["running", "Audit authentication flow", "Exploring", true],
      ["complete", "Audit authentication flow", undefined, true],
      ["running", "Inspect snapshot diffs", undefined, true],
      ["unknown", "reviewer", undefined, true],
      ["failed", "Verify migration SQL", undefined, false],
    ]);
    expect(latest("child"), "child typed fields").toMatchObject({
      prompt: "Audit authentication flow\nCheck edge cases",
      startedAt: 1_700_000_010_000,
      stop: { available: true },
    });
    expect(latest("snap"), "snap thread metadata").toMatchObject({
      prompt: "Inspect snapshot diffs in full",
      startedAt: 1_699_999_900_000,
      stop: { available: true },
    });
    expect(
      codex
        .sent("thread/resume")
        .map((message) => (message.params as { threadId: string }).threadId)
        .sort(),
      "subscribed children"
    ).toEqual(["child", "flat", "snap"]);

    const childId = latest("child")?.id ?? "";
    await codex.driver.stopActivity?.(latest("snap")?.id ?? "");
    codex.request("stuck", "item/tool/requestUserInput", {
      itemId: "stuck",
      questions: [{ id: "choice", question: "Continue?" }],
      threadId: "child",
    });
    await vi.waitFor(() => expect(pendingQuestion).toBeDefined());
    await codex.driver.stopActivity?.(childId);
    expect(
      [pendingQuestion?.signal.aborted, (await codex.reply("stuck")).error],
      "a stopped child's question"
    ).toEqual([
      true,
      { code: -32_000, message: "Codex subagent turn interrupted." },
    ]);
    expect(
      codex.sent("turn/interrupt").map((message) => message.params),
      "stopped child turns"
    ).toEqual([
      { threadId: "snap", turnId: "already" },
      { threadId: "child", turnId: "child-turn" },
    ]);
    await expect(
      codex.driver.stopActivity?.("unobserved"),
      "unknown activity"
    ).rejects.toThrow("Codex subagent has no controllable active turn.");
    codex.notify("turn/completed", {
      threadId: "child",
      turn: {
        completedAt: 1_700_000_050,
        id: "child-turn",
        status: "interrupted",
      },
    });
    await vi.waitFor(() =>
      expect(latest("child"), "interrupted child").toMatchObject({
        actions: [],
        status: "waiting",
        stop: {
          available: false,
          reason: "Codex subagent has no active turn to interrupt.",
        },
        title: "Audit authentication flow",
      })
    );
    codex.notify("item/agentMessage/delta", {
      delta: "parent",
      threadId: "thread-1",
    });
    codex.completeTurn({ status: "completed" });
    expect(await collect(first), "parent turn").toEqual([
      { id: "", text: "parent", type: "text-delta" },
      finishUsage(0, 0),
    ]);

    parentAbort.abort();
    codex.request("approval", "item/commandExecution/requestApproval", {
      itemId: "command",
      threadId: "child",
    });
    codex.request("native-question", "item/tool/requestUserInput", {
      itemId: "native-ask",
      questions: [{ id: "choice", question: "Continue?" }],
      threadId: "child",
    });
    codex.request("shared-question", "item/tool/call", {
      arguments: { questions: [{ id: "choice", question: "Continue?" }] },
      callId: "shared-ask",
      threadId: "child",
      tool: "ask_user",
    });
    await codex.reply("shared-question");
    expect(
      [
        approvals.at(-1)?.activityId,
        ...childQuestions.map((request) => request.activityId),
      ],
      "idle child requests keep their activity"
    ).toEqual([childId, childId, childId]);
    expect(
      codex.child().killed,
      "the app-server outlives the parent turn"
    ).toBe(false);

    const second = await codex.driver.run({
      ...input,
      signal: new AbortController().signal,
    });
    codex.notify("turn/started", {
      threadId: "child",
      turn: { id: "again", status: "inProgress" },
    });
    codex.completeTurn({ status: "completed" });
    await collect(second);
    expect(
      [latest("child")?.id, latest("child")?.status],
      "same activity next turn"
    ).toEqual([childId, "running"]);
    expect(codex.children, "one app-server").toHaveLength(1);
    await codex.driver.close?.();
    expect(latest("child")?.status, "unknown once closed").toBe("unknown");

    const restarted = harness();
    const restartedActivities: HarnessActivity[] = [];
    const resumedTurn = await restarted.driver.run(
      runOptions({
        onActivity: async (activity) => {
          restartedActivities.push(activity);
        },
        profile: PROFILE,
      })
    );
    restarted.notify("turn/started", {
      threadId: "child",
      turn: { id: "after-restart", status: "inProgress" },
    });
    restarted.completeTurn({ status: "completed" });
    await collect(resumedTurn);
    expect(
      restartedActivities.find((activity) => activity.nativeId === "child")?.id,
      "stable activity identity across driver restarts for the same session"
    ).toBe(childId);
    await restarted.driver.close?.();
  });

  it("reopens a completed Codex child subagent on a subsequent turn, keeps it stoppable, rejects stale earlier turns, and preserves long prompt titles unclipped for downstream redaction", async () => {
    const codex = harness();
    const observations: {
      readonly activity: HarnessActivity;
      readonly executionOrder?: string;
    }[] = [];
    const turn = await codex.driver.run(
      runOptions({
        onActivity: async (activity, options) => {
          observations.push({
            activity,
            executionOrder: options?.executionOrder,
          });
        },
        profile: PROFILE,
      })
    );
    const longPrompt = `${"Audit deploy script ".repeat(6)}API_KEY="sk-live-secret-123" https://user:pw@example.com`;
    codex.notify(
      "item/completed",
      collabCompleted({
        agentsStates: { worker: { status: "running" } },
        id: "spawn-worker",
        prompt: longPrompt,
        receiverThreadIds: ["worker"],
        tool: "spawnAgent",
      })
    );
    codex.notify("item/started", {
      item: {
        agentsStates: { worker: { status: "running" } },
        id: "wait-t1",
        receiverThreadIds: ["worker"],
        senderThreadId: "thread-1",
        status: "inProgress",
        tool: "wait",
        type: "collabAgentToolCall",
      },
      threadId: "thread-1",
    });
    codex.notify("turn/started", {
      threadId: "worker",
      turn: { id: "t1", startedAt: 1_700_000_010, status: "inProgress" },
    });
    codex.notify("turn/completed", {
      threadId: "worker",
      turn: { completedAt: 1_700_000_020, id: "t1", status: "completed" },
    });
    await vi.waitFor(() =>
      expect(observations.at(-1)?.activity.status, "t1 completed").toBe(
        "complete"
      )
    );
    const orderAfterT1 = observations.at(-1)?.executionOrder;
    expect(orderAfterT1, "t1 carries execution order").toBeDefined();
    expect(
      observations.find((entry) => entry.activity.nativeId === "worker")
        ?.activity.title,
      "long prompt first line is not pre-clipped before downstream redaction"
    ).toBe(longPrompt);

    codex.notify("turn/started", {
      threadId: "worker",
      turn: { id: "t2", startedAt: 1_700_000_030, status: "inProgress" },
    });
    await vi.waitFor(() =>
      expect(observations.at(-1)?.activity.status, "t2 reopens child").toBe(
        "running"
      )
    );
    const t2Observation = observations.at(-1);
    expect(t2Observation?.activity, "t2 is active and stoppable").toMatchObject(
      {
        actions: ["stop"],
        startedAt: 1_700_000_030_000,
        status: "running",
        stop: { available: true },
      }
    );
    expect(
      t2Observation?.activity.endedAt,
      "endedAt cleared on t2 reopen"
    ).toBeUndefined();
    expect(
      (t2Observation?.executionOrder ?? "") > (orderAfterT1 ?? ""),
      "t2 advances executionOrder strictly past t1"
    ).toBe(true);

    const countBeforeStale = observations.length;
    codex.notify("turn/completed", {
      threadId: "worker",
      turn: { completedAt: 1_700_000_025, id: "t1", status: "failed" },
    });
    codex.notify(
      "item/completed",
      collabCompleted({
        agentsStates: {
          worker: { message: "Delayed turn 1 completion", status: "completed" },
        },
        id: "wait-t1",
        receiverThreadIds: ["worker"],
        tool: "wait",
      })
    );
    await codex.driver.stopActivity?.(t2Observation?.activity.id ?? "");
    expect(
      codex.sent("turn/interrupt").map((message) => message.params),
      "stopActivity interrupts t2"
    ).toContainEqual({ threadId: "worker", turnId: "t2" });
    expect(
      observations.length,
      "stale t1 turn completion and delayed t1 collab item completion dropped after t2 started"
    ).toBe(countBeforeStale);

    codex.completeTurn({ status: "completed" });
    await collect(turn);
    await codex.driver.close?.();
  });

  it("classifies thread/resume expiry, computes cumulative turn usage deltas, and rejects unenforceable write denials", async () => {
    class ResumeErrorAppServer extends FakeAppServer {
      private readonly rpcError: {
        readonly code: number;
        readonly message: string;
      };
      constructor(rpcError: {
        readonly code: number;
        readonly message: string;
      }) {
        super();
        this.rpcError = rpcError;
      }
      override send(message: Message): void {
        const req = this.messages.find((entry) => entry.id === message.id);
        super.send(
          req?.method === "thread/resume"
            ? { error: this.rpcError, id: message.id }
            : message
        );
      }
    }

    for (const [label, sessionId, rpcMsg, expectExpired] of [
      [
        "thread/resume no-rollout throws SessionExpiredError",
        "stale-codex-1",
        "no rollout found for thread id stale-codex-1 (secret=sk-leak)",
        true,
      ],
      [
        "auth session error on thread/resume stays generic and redacted",
        "busy-codex-1",
        "OAuth session expired (secret=sk-other-leak)",
        false,
      ],
    ] as const) {
      const server = new ResumeErrorAppServer({
        code: -32_600,
        message: rpcMsg,
      });
      const err = await harness({ spawn: async () => server })
        .driver.run(
          runOptions({ nativeSessionId: sessionId, profile: PROFILE })
        )
        .catch((error: unknown) => error);
      expect(SessionExpiredError.is(err), label).toBe(expectExpired);
      if (expectExpired) {
        expect((err as SessionExpiredError).nativeSessionId, label).toBe(
          sessionId
        );
      } else {
        expect((err as Error).message, label).toBe(
          "Codex app-server rejected a request."
        );
      }
      expect((err as Error).message, label).not.toContain("sk-");
    }

    const tokenCounts = (
      inputTokens: number,
      outputTokens: number,
      cachedInputTokens: number,
      cacheWriteInputTokens?: number,
      reasoningOutputTokens?: number
    ) => ({
      cachedInputTokens,
      ...(cacheWriteInputTokens === undefined ? {} : { cacheWriteInputTokens }),
      inputTokens,
      outputTokens,
      ...(reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens }),
      totalTokens: inputTokens + outputTokens,
    });

    const cumulative = harness();
    const firstMultiParts = collect(
      await cumulative.driver.run(
        runOptions({ nativeSessionId: "resumed-usage-1", profile: PROFILE })
      )
    );
    cumulative.notify("thread/tokenUsage/updated", {
      tokenUsage: {
        last: tokenCounts(100, 20, 20, 10, 5),
        total: tokenCounts(600, 120, 120, 60, 25),
      },
    });
    cumulative.notify("thread/tokenUsage/updated", {
      tokenUsage: {
        last: tokenCounts(200, 30, 30, 15, 10),
        total: tokenCounts(800, 150, 150, 75, 35),
      },
    });
    cumulative.notify("turn/completed", {
      turn: { id: "turn-1", status: "completed" },
    });
    expect(
      await firstMultiParts,
      "resumed multi-request Codex turn computes exact turn delta from total minus inferred baseline"
    ).toEqual([
      finishUsage(300, 50, {
        cacheReadTokens: 50,
        cacheWriteTokens: 25,
        noCacheTokens: 225,
        reasoningTokens: 15,
      }),
    ]);

    const secondFailedParts = collect(
      await cumulative.driver.run(runOptions({ profile: PROFILE }))
    );
    cumulative.notify("thread/tokenUsage/updated", {
      tokenUsage: {
        last: tokenCounts(90, 30, 10, 5, 4),
        total: tokenCounts(890, 180, 160, 80, 39),
      },
    });
    cumulative.notify("turn/completed", {
      turn: { id: "turn-2", status: "failed" },
    });
    expect(
      await secondFailedParts,
      "failed Codex turn preserves reported usage with finishReason error before error part"
    ).toEqual([
      finishUsage(90, 30, {
        cacheReadTokens: 10,
        cacheWriteTokens: 5,
        finishReason: "error",
        noCacheTokens: 75,
        rawFinishReason: "failed",
        reasoningTokens: 4,
      }),
      { error: new Error("Codex turn failed."), type: "error" },
    ]);
    await cumulative.driver.close?.();

    const replayChild = new FakeAppServer();
    replayChild.resumeResponses.set("thr-replay", {
      thread: { id: "thr-replay" },
    });
    const sendDirect = replayChild.send.bind(replayChild);
    const sendReplayUsage = (
      turnId: string,
      last: ReturnType<typeof tokenCounts>,
      total: ReturnType<typeof tokenCounts>
    ) =>
      sendDirect({
        method: "thread/tokenUsage/updated",
        params: { threadId: "thr-replay", tokenUsage: { last, total }, turnId },
      });
    replayChild.send = (message) => {
      if (
        typeof message === "object" &&
        message !== null &&
        "result" in message &&
        typeof (message.result as { turn?: { id?: unknown } }).turn?.id ===
          "string"
      ) {
        sendReplayUsage(
          "turn-prior",
          tokenCounts(200, 50, 20),
          tokenCounts(500, 100, 100)
        );
        sendReplayUsage(
          "turn-1",
          tokenCounts(120, 30, 10),
          tokenCounts(620, 130, 110)
        );
      }
      sendDirect(message);
    };
    const replayHarness = harness({ spawn: async () => replayChild });
    const replayParts = collect(
      await replayHarness.driver.run(
        runOptions({ nativeSessionId: "thr-replay", profile: PROFILE })
      )
    );
    sendReplayUsage(
      "turn-1",
      tokenCounts(80, 20, 5),
      tokenCounts(700, 150, 115)
    );
    sendDirect({
      method: "turn/completed",
      params: {
        threadId: "thr-replay",
        turn: { id: "turn-1", status: "completed" },
      },
    });
    expect(
      await replayParts,
      "delayed historical thread/tokenUsage/updated replay seeds baseline without counting prior turn tokens"
    ).toEqual([
      finishUsage(200, 50, { cacheReadTokens: 15, noCacheTokens: 185 }),
    ]);
    await replayHarness.driver.close?.();

    for (const mode of ["auto", "full-access"] as const) {
      const directCodex = harness();
      await expect(
        directCodex.driver.run(
          runOptions({
            profile: {
              ...PROFILE,
              disallowedTools: ["Edit"],
              runtimeMode: mode,
            },
          })
        ),
        `direct Codex driver rejects ${mode} with disallowed write tools`
      ).rejects.toThrow("cannot enforce disallowed write tools");
      expect(
        directCodex.spawned,
        `rejected ${mode} posture fails before spawning app-server`
      ).toHaveLength(0);
    }
  });
});

describe("the Codex provider", () => {
  const made: ManagedCliScript[] = [];
  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const script of made.splice(0)) {
      await script.remove();
    }
  });
  const createRealCodexAppServer = (options: {
    readonly listHang?: boolean;
    readonly name: string;
  }) => {
    const script = createManagedCliScript({
      exitOnStdinEnd: true,
      name: options.name,
      script: (watchdog: ManagedCliWatchdog) => {
        const watchdogConfig = JSON.stringify({
          closedFile: watchdog.closedFile,
          exitOnParentChange: false,
          fixtureId: watchdog.fixtureId,
          ledgerFile: watchdog.ledgerFile,
          maxLifetimeMs: watchdog.maxLifetimeMs,
          ownerPid: watchdog.ownerPid,
          pollMs: watchdog.pollMs,
        });
        const grandSource = `import { installTestChildWatchdog } from ${JSON.stringify(watchdog.watchdogUrl)};\ninstallTestChildWatchdog(${watchdogConfig});\nsetInterval(() => {}, 60_000);`;
        return `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
const grand = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(grandSource)}], { stdio: "ignore" });
const envPath = process.env.CODEX_HOME ? join(process.env.CODEX_HOME, "env.json") : "";
if (envPath) {
  writeFileSync(envPath, JSON.stringify({
    CODEX_HOME: process.env.CODEX_HOME ?? "",
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? "",
    childPid: process.pid,
    grandchildPid: grand.pid,
  }), "utf8");
}
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let end = buffer.indexOf("\\n");
  while (end >= 0) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    if (line.trim()) {
      const message = JSON.parse(line);
      if (message.method === "initialize") {
        send({ id: message.id, result: { capabilities: {}, userAgent: "codex_cli_rs/0.999.0" } });
      } else if (message.method === "model/list") {
        if (${JSON.stringify(options.listHang === true)}) {
          if (process.env.CODEX_HOME) writeFileSync(join(process.env.CODEX_HOME, "hanging"), "1", "utf8");
        } else {
          send({ id: message.id, result: { data: [{ id: "gpt-5.6-sol", isDefault: true, model: "gpt-5.6-sol" }] } });
        }
      } else if (message.id !== undefined && message.method) {
        send({ id: message.id, result: {} });
      }
    }
    end = buffer.indexOf("\\n");
  }
});
`;
      },
    });
    made.push(script);
    return script;
  };
  const processGone = (pid: number): boolean =>
    !processAlive(pid) ||
    (nodeStartedAt(pid) === null &&
      lookProcesses([pid])?.get(pid)?.exited === true);
  const account = (script: ManagedCliScript) => ({
    CODEX_HOME: script.root,
    PATH: process.env.PATH ?? "",
  });

  it("discovers models, sorts defaults, builds family aliases, and serves them through the registry", async () => {
    const catalog = [
      { id: "gpt-6.2-sol", model: "gpt-6.2-sol" },
      { id: "gpt-6.10-sol", model: "gpt-6.10-sol", name: "GPT 6.10 Sol" },
      { id: "gpt-5.6-sol", isDefault: true, model: "gpt-5.6-sol" },
      { hidden: true, id: "gpt-9.0-sol", model: "gpt-9.0-sol" },
      { id: "gpt-8-sol", model: "other-model" },
      { id: "gpt-7-sol-fast", model: "gpt-7-sol-fast" },
      { id: "gpt-7-preview", model: "gpt-7-preview" },
      { id: "gpt-6.10-terra", model: "gpt-6.10-terra" },
      { id: "gpt-6.10.0-terra", model: "gpt-6.10.0-terra" },
      { id: "gpt-6.2-luna", model: "gpt-6.2-luna" },
      { id: "luna", model: "luna" },
      {
        description: "Custom",
        id: "custom",
        model: "custom",
        modelProvider: "acme",
      },
      { id: "", model: "" },
    ];
    let server: FakeAppServer | undefined;
    const rows = await codexModels({
      binPath: "/opt/codex",
      env: { CODEX_HOME: "/codex-home" },
      spawn: async () => {
        server = new FakeAppServer();
        server.onModelList = (message) => {
          server?.send({ id: message.id, result: { data: catalog } });
        };
        return server;
      },
    });
    expect(
      rows.map(({ id, label, modelId, vendor }) => [
        id,
        modelId,
        label,
        vendor,
      ]),
      "discovered rows"
    ).toEqual([
      ["gpt-5.6-sol", "gpt-5.6-sol", "gpt-5.6-sol", "openai"],
      ["gpt-6.2-sol", "gpt-6.2-sol", "gpt-6.2-sol", "openai"],
      ["gpt-6.10-sol", "gpt-6.10-sol", "GPT 6.10 Sol", "openai"],
      ["gpt-9.0-sol", "gpt-9.0-sol", "gpt-9.0-sol", "openai"],
      ["gpt-8-sol", "gpt-8-sol", "gpt-8-sol", "openai"],
      ["gpt-7-sol-fast", "gpt-7-sol-fast", "gpt-7-sol-fast", "openai"],
      ["gpt-7-preview", "gpt-7-preview", "gpt-7-preview", "openai"],
      ["gpt-6.10-terra", "gpt-6.10-terra", "gpt-6.10-terra", "openai"],
      ["gpt-6.10.0-terra", "gpt-6.10.0-terra", "gpt-6.10.0-terra", "openai"],
      ["gpt-6.2-luna", "gpt-6.2-luna", "gpt-6.2-luna", "openai"],
      ["luna", "luna", "luna", "openai"],
      ["custom", "custom", "custom", "acme"],
      ["sol", "gpt-6.10-sol", "GPT 6.10 Sol", "openai"],
    ]);
    expect(
      [rows.every((row) => row.capabilities?.functionCalling), server?.killed],
      "capabilities populated and server closed"
    ).toEqual([true, true]);

    const provider = codexProvider({
      config: { available: true, binPath: "/opt/codex" },
      env: { CODEX_HOME: "/codex-home" },
      models: [...rows],
    });
    const models = new Models({ providers: [provider] });
    expect(
      [
        provider.id,
        provider.turnLimit,
        provider.languageModel,
        typeof provider.textGenerator?.generate,
        models.resolve("text").model,
        models.resolve("text", "codex/sol").definition.modelId,
      ],
      "registered"
    ).toEqual([
      "codex",
      "unsupported",
      undefined,
      "function",
      "gpt-5.6-sol",
      "gpt-6.10-sol",
    ]);
    await models.dispose();
  });

  it("refuses discovery it cannot do safely", async () => {
    const failingSpawn = async () => {
      const server = new FakeAppServer();
      server.onModelList = (message) => {
        server.send({
          error: { code: -32_000, message: "secret in CLI stderr" },
          id: message.id,
        });
      };
      return server;
    };

    const hangingReady = Promise.withResolvers<void>();
    let hangingServer: FakeAppServer | undefined;
    const hangingSpawn = async () => {
      hangingServer = new FakeAppServer();
      hangingServer.onModelList = () => {
        hangingReady.resolve();
      };
      return hangingServer;
    };

    const controller = new AbortController();
    const cancelled = codexModels({
      binPath: "/opt/codex",
      env: { CODEX_HOME: "/codex-home" },
      signal: controller.signal,
      spawn: hangingSpawn,
    });
    await hangingReady.promise;
    controller.abort(new Error("listing cancelled"));

    const outcomes = await Promise.all(
      [
        codexModels({ binPath: "/opt/codex", env: {}, spawn: failingSpawn }),
        codexModels({
          binPath: "/opt/codex",
          env: { CODEX_HOME: "/codex-home" },
          spawn: failingSpawn,
        }),
        codexModels({
          binPath: "/opt/codex",
          env: { CODEX_HOME: "/codex-home" },
          signal: AbortSignal.abort(new Error("early")),
          spawn: failingSpawn,
        }),
        cancelled,
      ].map((listing) =>
        listing.then(
          () => "listed",
          (error: Error) => error.message
        )
      )
    );
    expect(outcomes).toEqual([
      "Codex discovery requires HOME or CODEX_HOME in the provider environment",
      "Codex app-server could not list models",
      "early",
      "listing cancelled",
    ]);
    expect(hangingServer?.killed, "aborted app-server killed").toBe(true);
  });

  it("spawns a real Codex app-server with isolated env overlay and tears down the entire process group on completion and abort", async () => {
    const listScript = createRealCodexAppServer({ name: "codex-real-list" });
    vi.stubEnv("OPENAI_API_KEY", "ambient-key");
    const rows = await codexModels({
      binPath: listScript.bin,
      env: account(listScript),
    });
    const listRecorded = JSON.parse(
      readFileSync(join(listScript.root, "env.json"), "utf8")
    ) as {
      readonly CODEX_HOME: string;
      readonly OPENAI_API_KEY: string;
      readonly childPid: number;
      readonly grandchildPid: number;
    };
    expect(
      [
        rows.map(({ id }) => id),
        listRecorded.OPENAI_API_KEY,
        listRecorded.CODEX_HOME,
      ],
      "real OS app-server listed with isolated account env"
    ).toEqual([["gpt-5.6-sol", "sol"], "", listScript.root]);
    await vi.waitFor(() => {
      expect(
        [
          processGone(listRecorded.childPid),
          processGone(listRecorded.grandchildPid),
        ],
        "both leader and same-group grandchild torn down by recordGroup after listing"
      ).toEqual([true, true]);
    });

    const hangScript = createRealCodexAppServer({
      listHang: true,
      name: "codex-real-hang",
    });
    const controller = new AbortController();
    const abortedOutcome = codexModels({
      binPath: hangScript.bin,
      env: account(hangScript),
      signal: controller.signal,
    }).then(
      () => "listed",
      (error: Error) => error.message
    );
    const hangingFile = join(hangScript.root, "hanging");
    await vi.waitFor(() => {
      expect(existsSync(hangingFile)).toBe(true);
    });
    const hangRecorded = JSON.parse(
      readFileSync(join(hangScript.root, "env.json"), "utf8")
    ) as {
      readonly childPid: number;
      readonly grandchildPid: number;
    };
    expect(
      [
        processAlive(hangRecorded.childPid),
        processAlive(hangRecorded.grandchildPid),
      ],
      "both hanging leader and same-group grandchild alive before abort"
    ).toEqual([true, true]);

    controller.abort(new Error("listing cancelled"));
    expect(await abortedOutcome, "aborted real-OS listing rejects").toBe(
      "listing cancelled"
    );
    await vi.waitFor(() => {
      expect(
        [
          processGone(hangRecorded.childPid),
          processGone(hangRecorded.grandchildPid),
        ],
        "both leader and same-group grandchild torn down by recordGroup on abort"
      ).toEqual([true, true]);
    });
  }, 30_000);

  it("is unavailable until the host says so and starts with no catalog", async () => {
    const provider = codexProvider({ env: {} });
    expect([provider.available, provider.models, provider.defaults]).toEqual([
      false,
      [],
      undefined,
    ]);
    expect(
      codexProvider({
        config: { available: true },
        defaults: { text: "x" },
        env: {},
        id: "work",
      })
    ).toMatchObject({
      available: true,
      defaults: { text: "x" },
      id: "work",
    });
    await provider.dispose?.();
  });

  it("authenticates with CODEX_API_KEY, bounds hanging interrupt(), and enforces env hygiene without empty-string overlays", async () => {
    // 1. CODEX_API_KEY authenticates via account/login/start when OPENAI_API_KEY is absent
    const authServer = new FakeAppServer();
    const authDriver = createCodexDriver({
      agentId: "agent-codex-key",
      binPath: "/opt/codex",
      cwd: "/workspace",
      env: { CODEX_API_KEY: "sk-codex-only" },
      modelId: "gpt-5.5",
      spawn: async () => authServer,
    });
    const authStream = await authDriver.run(runOptions({ profile: PROFILE }));
    expect(
      authServer.messages.find((msg) => msg.method === "account/login/start")
        ?.params,
      "CODEX_API_KEY authenticates when OPENAI_API_KEY is absent"
    ).toEqual({ apiKey: "sk-codex-only", type: "apiKey" });
    await authStream[Symbol.asyncIterator]().return?.();
    await authDriver.close?.();

    // 2. interrupt() bounds a hanging turn/interrupt request and frees driver
    vi.useFakeTimers();
    try {
      const children: FakeAppServer[] = [];
      const hangDriver = createCodexDriver({
        agentId: "agent-codex-hang-interrupt",
        binPath: "/opt/codex",
        cwd: "/workspace",
        modelId: "gpt-5.5",
        spawn: async () => {
          const child = new FakeAppServer();
          child.holdNextInterrupt().catch(() => undefined);
          children.push(child);
          return child;
        },
      });
      const stream = await hangDriver.run(runOptions({ profile: PROFILE }));
      const partsPromise = collect(stream);
      const interruptPromise = hangDriver.interrupt?.();
      await vi.advanceTimersByTimeAsync(1100);
      await interruptPromise;
      await partsPromise;
      expect(
        children[0]?.killed,
        "hanging turn/interrupt closes connection after timeout"
      ).toBe(true);
      await hangDriver.close?.();
    } finally {
      vi.useRealTimers();
    }

    // 3. Env hygiene: codexModels does not inject VAR="" for ambient process.env keys,
    //    and Claude/Codex text generators strip ambient NODE_OPTIONS/secrets when env is omitted
    vi.stubEnv("FOUNDRY_AMBIENT_SECRET", "must-not-leak");
    vi.stubEnv("NODE_OPTIONS", "--require=/nonexistent/preload.js");
    vi.stubEnv("AWS_ACCESS_KEY_ID", "AKIA-TEST");
    vi.stubEnv("AWS_REGION", "us-east-1");
    vi.stubEnv("ANTHROPIC_VERTEX_PROJECT_ID", "vertex-proj");
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "/tmp/gcp.json");
    vi.stubEnv("ANTHROPIC_FOUNDRY_API_KEY", "foundry-key");
    try {
      const capturedAccountEnv: Record<string, string>[] = [];
      await codexModels({
        binPath: "/opt/codex",
        env: { HOME: "/tmp/codex-home" },
        spawn: async (_argv, opts) => {
          capturedAccountEnv.push({ ...opts.env });
          const server = new FakeAppServer();
          server.onModelList = (message) => {
            server.send({ id: message.id, result: { data: [] } });
          };
          return server;
        },
      });
      expect(
        Object.hasOwn(capturedAccountEnv[0] ?? {}, "FOUNDRY_AMBIENT_SECRET"),
        "openCodexAppServer does not inject empty-string ambient env vars"
      ).toBe(false);
      expect(
        Object.hasOwn(capturedAccountEnv[0] ?? {}, "NODE_OPTIONS"),
        "openCodexAppServer does not inject empty-string NODE_OPTIONS"
      ).toBe(false);

      const claudeProbe = createManagedCliScript({
        name: "claude-env-hygiene",
        script: `
process.stdout.write(JSON.stringify({
  result: JSON.stringify({
    awsKey: process.env.AWS_ACCESS_KEY_ID ?? null,
    awsRegion: process.env.AWS_REGION ?? null,
    foundryKey: process.env.ANTHROPIC_FOUNDRY_API_KEY ?? null,
    gcpCreds: process.env.GOOGLE_APPLICATION_CREDENTIALS ?? null,
    hasNodeOptions: Object.hasOwn(process.env, "NODE_OPTIONS"),
    hasSecret: Object.hasOwn(process.env, "FOUNDRY_AMBIENT_SECRET"),
    vertexProject: process.env.ANTHROPIC_VERTEX_PROJECT_ID ?? null,
  }),
  type: "result",
}));
`,
      });
      const codexProbe = createManagedCliScript({
        name: "codex-env-hygiene",
        script: `
import { writeFileSync } from "node:fs";
const outIdx = process.argv.indexOf("--output-last-message");
const payload = JSON.stringify({
  hasNodeOptions: Object.hasOwn(process.env, "NODE_OPTIONS"),
  hasSecret: Object.hasOwn(process.env, "FOUNDRY_AMBIENT_SECRET"),
});
if (outIdx >= 0 && process.argv[outIdx + 1]) writeFileSync(process.argv[outIdx + 1], payload, "utf8");
else process.stdout.write(payload);
`,
      });
      try {
        const claudeOut = JSON.parse(
          (
            await createClaudeCodeTextGenerator({
              binPath: claudeProbe.bin,
            }).generate({ prompt: "check" })
          ).text
        );
        expect(
          claudeOut,
          "Claude text generator preserves cloud credentials while omitting NODE_OPTIONS and unrelated secrets"
        ).toEqual({
          awsKey: "AKIA-TEST",
          awsRegion: "us-east-1",
          foundryKey: "foundry-key",
          gcpCreds: "/tmp/gcp.json",
          hasNodeOptions: false,
          hasSecret: false,
          vertexProject: "vertex-proj",
        });

        const codexOut = JSON.parse(
          (
            await createCodexTextGenerator({
              binPath: codexProbe.bin,
            }).generate({ prompt: "check" })
          ).text
        );
        expect(
          codexOut,
          "Codex text generator omits ambient NODE_OPTIONS and secrets"
        ).toEqual({ hasNodeOptions: false, hasSecret: false });
      } finally {
        await claudeProbe.remove();
        await codexProbe.remove();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
