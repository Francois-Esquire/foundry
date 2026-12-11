import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  type Capability,
  type HarnessPermissionRequest,
  type HarnessToolEvent,
  SessionExpiredError,
} from "@foundry/core/agents";
import { Models } from "@foundry/models";
import { createPiDriver as createPortablePiDriver } from "@foundry/models/drivers/pi";
import {
  createPiDriver,
  PI_DEFAULT_MODEL,
  PI_DEFAULT_MODELS,
  type PiDriverOptions,
  piProvider,
} from "@foundry/models/providers/pi";
import { jsonSchema, tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  CliLineChannel,
  type CliLineChannelCloseReason,
  type CliProcess,
} from "../providers/harness/cli-process";
import { nodeCliProcess } from "../providers/harness/node-cli-process";
import { PiRpc } from "../providers/pi/rpc";
import { collect, runOptions } from "./helpers/fake-app-server";
import { FakePi } from "./helpers/fake-pi";
import { createTestQuestionTool } from "./helpers/question-tool";

const TOOL_META = Symbol.for("foundry.tool-meta");
const SHA256 = /^[0-9a-f]{64}$/;

const PROFILE = {
  allowedTools: [],
  disallowedTools: [],
  maxSteps: 10,
  mode: "scheduled",
  unresolved: "deny",
} as const;

function setup(
  options: Partial<PiDriverOptions> = {},
  child: FakePi = new FakePi()
) {
  const launches: { argv: readonly string[]; env: unknown }[] = [];
  const extensions: string[] = [];
  const driver = createPiDriver({
    agentId: "agent",
    binPath: "/opt/pi",
    cwd: "/workspace",
    modelId: "anthropic/test",
    spawn: async (argv, spawnOptions) => {
      launches.push({ argv, env: spawnOptions.env });
      return child;
    },
    writeExtension: async (source) => {
      extensions.push(source);
      return "/state/host.mjs";
    },
    ...options,
  });
  const request = (id: string, title: string, call: Record<string, unknown>) =>
    child.send({
      id,
      method: "input",
      placeholder: JSON.stringify(call),
      title,
      type: "extension_ui_request",
    });
  const reply = (id: string) =>
    vi.waitFor(() => {
      const message = child.messages.find(
        (entry) => entry.id === id && entry.type === "extension_ui_response"
      );
      if (!message) {
        throw new Error(`no reply to ${id}`);
      }
      return message.canceled ? "canceled" : JSON.parse(String(message.value));
    });
  return { child, driver, extensions, launches, reply, request };
}

type Handler = (event: Record<string, unknown>, context: unknown) => unknown;

function loadExtension(source: string, apiKey?: string) {
  const handlers = new Map<string, Handler>();
  const providers: unknown[] = [];
  const registered: {
    name: string;
    execute: (...args: unknown[]) => Promise<unknown>;
  }[] = [];
  vi.stubEnv("FOUNDRY_PI_API_KEY", apiKey || undefined);
  try {
    const factory = new Function(
      source.replace("export default ", "return ")
    )() as (pi: unknown) => void;
    factory({
      on: (event: string, handler: Handler) => handlers.set(event, handler),
      registerProvider: (...args: unknown[]) => providers.push(args),
      registerTool: (definition: (typeof registered)[number]) =>
        registered.push(definition),
    });
  } finally {
    vi.unstubAllEnvs();
  }
  return { handlers, providers, registered };
}

describe("the Pi native driver", () => {
  it("runs a turn over Pi's RPC protocol with host and native tools", async () => {
    const events: HarnessToolEvent[] = [];
    const permissions: HarnessPermissionRequest[] = [];
    const sessions: string[] = [];
    const capability: Capability = {
      kind: "mcp.tool",
      serverId: "linear",
      tool: "list_issues",
    };
    const pi = setup({
      env: { FOUNDRY_PI_API_KEY: "key" },
      instructions: "Be brief",
      nativeTools: ["read", "bash"],
      sessionDirectory: "/state/sessions",
    });
    const asked = vi.fn(async () => ({
      answers: { db: ["SQLite"] },
      outcome: "answered" as const,
    }));
    const stream = await pi.driver.run(
      runOptions({
        nativeSessionId: "resume-1",
        onSessionId: async (id) => {
          sessions.push(id);
        },
        onToolEvent: async (event) => {
          events.push(event);
        },
        permission: async (request) => {
          permissions.push(request);
          if (request.toolName === "bash" || request.toolName === "secret") {
            return { behavior: "deny", message: `No ${request.toolName}` };
          }
          const replaced: Record<string, string> = {
            "host-replaced": "approved",
            "native-edit": "other",
          };
          const path = replaced[request.toolCallId];
          return path === undefined
            ? { behavior: "allow" }
            : { behavior: "allow", updatedInput: { path } };
        },
        profile: PROFILE,
        responseFormat: { schema: { type: "object" }, type: "json" },
        tools: {
          ask_user: createTestQuestionTool({
            question: asked,
            sessionId: "session-1",
          }),
          linear__list_issues: Object.assign(
            tool({
              description: "List issues",
              execute: async ({ team }: { team: string }) => ({ team }),
              inputSchema: z.object({ team: z.string() }),
            }),
            {
              [TOOL_META]: {
                capability: () => capability,
                source: "mcp" as const,
              },
            }
          ),
          read_file: tool({
            execute: async ({ path }: { path: string }) => path,
            inputSchema: jsonSchema<{ path: string }>({
              properties: { path: { type: "string" } },
              required: ["path"],
              type: "object",
            }),
          }),
          secret: tool({
            execute: async () => "never",
            inputSchema: z.object({}),
          }),
          stream_tool: tool({
            async *execute() {
              yield "part";
            },
            inputSchema: z.object({}),
          }),
          undefined_tool: tool({
            execute: async () => undefined,
            inputSchema: z.object({}),
          }),
        },
      })
    );
    const parts = collect(stream);
    expect(pi.launches[0], "launch").toEqual({
      argv: [
        "/opt/pi",
        "--mode",
        "rpc",
        "--model",
        "anthropic/test",
        "--no-extensions",
        "--no-mcp",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--no-themes",
        "--no-approve",
        "--extension",
        "/state/host.mjs",
        "--tools",
        "ask_user,linear__list_issues,read_file,secret,stream_tool,undefined_tool,read,bash",
        "--session-id",
        "resume-1",
        "--session-dir",
        "/state/sessions",
      ],
      env: { FOUNDRY_PI_API_KEY: "key" },
    });
    expect(
      [
        sessions,
        pi.child.messages
          .filter((message) => message.type === "prompt")
          .map((message) => message.message),
      ],
      "session and prompt"
    ).toEqual([
      ["native-1"],
      [
        'new input only\n\nReturn only JSON matching this schema: {"type":"object"}',
      ],
    ]);

    await pi.driver.steer?.("next instruction");
    pi.request("t1", "foundry.execute", {
      input: { team: "ENG" },
      toolCallId: "host-1",
      toolName: "linear__list_issues",
    });
    pi.request("t2", "foundry.execute", {
      input: { path: 123 },
      toolCallId: "host-invalid",
      toolName: "read_file",
    });
    pi.request("t3", "foundry.execute", {
      input: { path: "original" },
      toolCallId: "host-replaced",
      toolName: "read_file",
    });
    pi.request("t4", "foundry.execute", {
      input: {},
      toolCallId: "host-denied",
      toolName: "secret",
    });
    pi.request("t5", "foundry.execute", {
      input: {},
      toolCallId: "host-stream",
      toolName: "stream_tool",
    });
    pi.request("t6", "foundry.execute", {
      input: {},
      toolCallId: "host-unknown",
      toolName: "missing",
    });
    pi.request("t7", "foundry.execute", {
      input: { questions: [{ id: "db", question: "Which?" }] },
      toolCallId: "host-question",
      toolName: "ask_user",
    });
    pi.request("t8", "foundry.execute", {
      input: {},
      toolCallId: "host-undefined",
      toolName: "undefined_tool",
    });
    pi.request("p1", "foundry.permission", {
      input: { path: "README.md" },
      toolCallId: "native-read",
      toolName: "read",
    });
    pi.request("p2", "foundry.permission", {
      input: { command: "id" },
      toolCallId: "native-bash",
      toolName: "bash",
    });
    pi.request("p3", "foundry.permission", {
      input: { path: "a" },
      toolCallId: "native-unknown",
      toolName: "edit",
    });
    pi.child.send({
      id: "p4",
      method: "input",
      placeholder: JSON.stringify({
        input: {},
        toolCallId: "native-edit",
        toolName: "read",
      }),
      title: "foundry.permission",
      type: "extension_ui_request",
    });
    pi.child.send({ id: "x1", method: "select", type: "extension_ui_request" });
    pi.child.send({
      id: "x2",
      method: "input",
      title: "foundry.execute",
      type: "extension_ui_request",
    });
    pi.child.send({
      isError: false,
      toolCallId: "native-read",
      type: "tool_execution_end",
    });
    pi.child.send({
      isError: true,
      toolCallId: "native-read",
      type: "tool_execution_end",
    });
    pi.child.send({ type: "turn_start" });
    pi.child.send({ type: "message_start" });
    for (const update of [
      { contentIndex: 0, delta: "plan", type: "thinking_delta" },
      { contentIndex: 0, type: "thinking_end" },
      { contentIndex: 1, delta: "hello world", type: "text_delta" },
      { delta: 7, type: "text_delta" },
      { contentIndex: 1, type: "text_end" },
      { type: "toolcall_delta" },
    ]) {
      pi.child.send({ assistantMessageEvent: update, type: "message_update" });
    }
    pi.child.send({ message: { role: "user" }, type: "message_end" });
    pi.child.send({
      message: {
        role: "assistant",
        stopReason: "length",
        usage: { cacheRead: 4, cacheWrite: 5, input: 2, output: 3 },
      },
      type: "message_end",
    });
    pi.child.send({
      message: { role: "assistant", usage: { input: -1, output: Number.NaN } },
      type: "message_end",
    });
    pi.child.send({
      message: { role: "assistant", stopReason: "length" },
      type: "message_end",
    });
    pi.child.send({ type: "agent_end" });
    pi.child.send({ type: "something_else" });
    const replies = Object.fromEntries(
      await Promise.all(
        [
          "t1",
          "t2",
          "t3",
          "t4",
          "t5",
          "t6",
          "t7",
          "t8",
          "p1",
          "p2",
          "p3",
          "p4",
          "x1",
          "x2",
        ].map(async (id) => [id, await pi.reply(id)])
      )
    );
    pi.child.send({ type: "agent_settled" });

    expect(await parts, "stream").toEqual([
      { id: "1:0", text: "plan", type: "reasoning-delta" },
      { id: "1:0", type: "reasoning-end" },
      { id: "1:1", text: "hello world", type: "text-delta" },
      { id: "1:1", type: "text-end" },
      {
        finishReason: "length",
        rawFinishReason: "length",
        totalUsage: {
          inputTokenDetails: {
            cacheReadTokens: 4,
            cacheWriteTokens: 5,
            noCacheTokens: 2,
          },
          inputTokens: 11,
          outputTokenDetails: { reasoningTokens: undefined, textTokens: 3 },
          outputTokens: 3,
          totalTokens: 14,
        },
        type: "finish",
      },
    ]);
    const ok = (text: string) => ({ success: true, text });
    const failed = (text: string) => ({ success: false, text });
    expect(replies, "replies to Pi").toEqual({
      p1: ok("approved"),
      p2: failed("No bash"),
      p3: failed("Unknown Pi tool"),
      p4: failed("Use a host tool when approval changes the input."),
      t1: ok('{"team":"ENG"}'),
      t2: failed("Host tool failed"),
      t3: ok("approved"),
      t4: failed("No secret"),
      t5: failed("Host tool failed"),
      t6: failed("Unknown host tool"),
      t7: ok(
        JSON.stringify({ answers: { db: ["SQLite"] }, outcome: "answered" })
      ),
      t8: ok("null"),
      x1: "canceled",
      x2: "canceled",
    });
    expect(
      events.map(({ outcome, reason, toolCallId }) =>
        [toolCallId, outcome, reason].filter(Boolean).join(" ")
      ),
      "tool events"
    ).toEqual([
      "host-1 started",
      "host-1 ran",
      "host-invalid started",
      "host-invalid failed Host tool failed",
      "host-replaced started",
      "host-replaced ran",
      "host-denied started",
      "host-denied denied No secret",
      "host-stream started",
      "host-stream failed Host tool failed",
      "host-unknown started",
      "host-unknown failed Unknown host tool",
      "host-question started",
      "host-question ran",
      "host-undefined started",
      "host-undefined ran",
      "native-read started",
      "native-bash started",
      "native-bash denied No bash",
      "native-unknown started",
      "native-unknown denied Unknown Pi tool",
      "native-edit started",
      "native-edit denied Native Pi tools cannot replace approved input.",
      "native-read ran",
    ]);
    expect(
      permissions.map(({ capability: cap, toolCallId, toolName }) =>
        cap ? [toolCallId, toolName, cap] : [toolCallId, toolName]
      ),
      "permission requests"
    ).toEqual([
      ["host-1", "linear__list_issues", capability],
      ["host-invalid", "read_file"],
      ["host-replaced", "read_file"],
      ["host-denied", "secret"],
      ["host-stream", "stream_tool"],
      ["host-undefined", "undefined_tool"],
      ["native-read", "read"],
      ["native-bash", "bash"],
      ["native-edit", "read"],
    ]);
    expect(
      [
        pi.child.messages.find((message) => message.type === "steer")?.message,
        pi.child.killed,
      ],
      "steered, then closed"
    ).toEqual(["next instruction", true]);

    const extension = loadExtension(pi.extensions[0] ?? "", "provider-key");
    expect(
      [
        extension.providers,
        extension.registered.map(({ name }) => name),
        await extension.handlers.get("before_agent_start")?.({}, {}),
      ],
      "the extension Pi loads"
    ).toEqual([
      [["anthropic", { apiKey: "provider-key" }]],
      [
        "ask_user",
        "linear__list_issues",
        "read_file",
        "secret",
        "stream_tool",
        "undefined_tool",
      ],
      { systemPrompt: "Be brief" },
    ]);
    const answers: (string | undefined)[] = [
      JSON.stringify({ success: true, text: "ok" }),
      undefined,
      JSON.stringify({ success: false, text: "No" }),
      JSON.stringify({ success: true, text: "ok" }),
      undefined,
      JSON.stringify({ success: false, text: "No" }),
    ];
    const asks: unknown[] = [];
    const ui = {
      input: async (...args: unknown[]) => {
        asks.push(args[0]);
        return answers.shift();
      },
    };
    const onToolCall = extension.handlers.get("tool_call") as Handler;
    const outcomes = [
      await onToolCall(
        { input: {}, toolCallId: "c0", toolName: "secret" },
        { signal: undefined, ui }
      ),
      await onToolCall({ input: {}, toolCallId: "c1", toolName: "rm" }, { ui }),
      await onToolCall(
        { input: {}, toolCallId: "c2", toolName: "read" },
        { ui }
      ),
      await onToolCall(
        { input: {}, toolCallId: "c3", toolName: "read" },
        { ui }
      ),
      await onToolCall(
        { input: {}, toolCallId: "c4", toolName: "bash" },
        { ui }
      ),
    ];
    const execute = extension.registered[0]?.execute as (
      ...args: unknown[]
    ) => Promise<unknown>;
    outcomes.push(await execute("c5", {}, undefined, undefined, { ui }));
    outcomes.push(
      await execute("c6", {}, undefined, undefined, { ui }).catch(
        (error: Error) => error.message
      )
    );
    outcomes.push(
      await execute("c7", {}, undefined, undefined, { ui }).catch(
        (error: Error) => error.message
      )
    );
    expect([outcomes, asks], "the extension's tool gate").toEqual([
      [
        undefined,
        { block: true, reason: "Unknown Pi tool" },
        undefined,
        { block: true, reason: "Host permission canceled" },
        { block: true, reason: "No" },
        { content: [{ text: "ok", type: "text" }], details: undefined },
        "Host tool canceled",
        "No",
      ],
      Array.from({ length: 3 }, () => "foundry.permission").concat(
        Array.from({ length: 3 }, () => "foundry.execute")
      ),
    ]);
  });

  it("ends a turn by interrupt, failure, retry, abort and the turn limit", async () => {
    const rows: [
      string,
      (pi: ReturnType<typeof setup>) => Promise<void> | void,
      unknown[],
      boolean?,
    ][] = [
      [
        "interrupt",
        (pi) => pi.driver.interrupt?.(),
        [{ reason: "Pi turn interrupted.", type: "abort" }],
      ],
      [
        "failed",
        (pi) => {
          pi.child.send({
            message: {
              errorMessage: "secret",
              role: "assistant",
              stopReason: "error",
            },
            type: "message_end",
          });
          pi.child.send({ type: "agent_settled" });
        },
        [
          {
            error: new Error(
              "Pi turn failed; raw provider diagnostics are withheld."
            ),
            type: "error",
          },
        ],
      ],
      [
        "retried",
        (pi) => {
          pi.child.send({
            message: {
              errorMessage: "secret",
              role: "assistant",
              stopReason: "error",
            },
            type: "message_end",
          });
          pi.child.send({ type: "agent_end", willRetry: true });
          pi.child.send({
            message: { role: "assistant", stopReason: "stop" },
            type: "message_end",
          });
          pi.child.send({ type: "agent_settled" });
        },
        [expect.objectContaining({ finishReason: "stop", type: "finish" })],
      ],
      [
        "aborted by Pi",
        (pi) => {
          pi.child.send({
            message: { role: "assistant", stopReason: "aborted" },
            type: "message_end",
          });
          pi.child.send({ type: "agent_settled" });
        },
        [{ reason: "Pi turn interrupted.", type: "abort" }],
      ],
      [
        "settled aborted",
        (pi) => pi.child.send({ aborted: true, type: "agent_settled" }),
        [{ reason: "Pi turn interrupted.", type: "abort" }],
      ],
      [
        "turn limit",
        (pi) => {
          pi.child.send({ type: "turn_start" });
          pi.child.send({ type: "turn_start" });
          pi.request("late", "foundry.execute", {
            input: {},
            toolCallId: "late",
            toolName: "probe",
          });
        },
        [
          {
            error: new Error("Pi exceeded the harness turn limit."),
            type: "error",
          },
        ],
      ],
      [
        "invalid record",
        (pi) => pi.child.sendRaw("invalid-secret-json\n"),
        [
          {
            error: new Error("Pi returned an invalid protocol record."),
            type: "error",
          },
        ],
        true,
      ],
      [
        "untyped record",
        (pi) => pi.child.sendRaw('{"id":1}\n\n'),
        [
          {
            error: new Error("Pi returned an invalid protocol record."),
            type: "error",
          },
        ],
        true,
      ],
      [
        "bad tool request",
        (pi) =>
          pi.child.send({
            id: "bad",
            method: "input",
            placeholder: "{}",
            title: "foundry.execute",
            type: "extension_ui_request",
          }),
        [{ error: new Error("Pi event handling failed."), type: "error" }],
        true,
      ],
      [
        "oversized",
        (pi) =>
          pi.child.sendBytes(new Uint8Array(16 * 1024 * 1024 + 1).fill(0x78)),
        [
          {
            error: new Error("Pi protocol line exceeded size limit."),
            type: "error",
          },
        ],
        true,
      ],
      [
        "exit",
        (pi) => {
          pi.child.emitExit(1, null);
          pi.child.closeStdout();
        },
        [{ error: new Error("Pi process exited."), type: "error" }],
        false,
      ],
      [
        "process error",
        (pi) => {
          pi.child.emitError(new Error("secret"));
        },
        [{ error: new Error("Pi transport failed."), type: "error" }],
        false,
      ],
      [
        "stdin error",
        (pi) => {
          pi.child.failNextWrite(new Error("secret"));
          pi.driver.steer?.("trigger").catch(() => undefined);
        },
        [{ error: new Error("Pi stdin transport failed."), type: "error" }],
        true,
      ],
      [
        "stdout error",
        (pi) => {
          pi.child.errorStdout(new Error("secret"));
        },
        [{ error: new Error("Pi stdout transport failed."), type: "error" }],
        true,
      ],
      [
        "close",
        (pi) => pi.driver.close?.(),
        [{ reason: "Pi turn interrupted.", type: "abort" }],
        true,
      ],
    ];
    const outcomes: unknown[] = [];
    for (const [, end] of rows) {
      const execute = vi.fn();
      const pi = setup();
      const stream = await pi.driver.run(
        runOptions({
          profile: { ...PROFILE, maxSteps: 1 },
          tools: { probe: tool({ execute, inputSchema: z.object({}) }) },
        })
      );
      const parts = collect(stream);
      await end(pi);
      outcomes.push([await parts, execute.mock.calls.length, pi.child.killed]);
    }
    expect(outcomes).toEqual(
      rows.map(([, , parts, killed = true]) => [parts, 0, killed])
    );
    expect(JSON.stringify(outcomes)).not.toContain("secret");
  });

  it("refuses turns it cannot start, before launching where it can", async () => {
    class Quiet extends FakePi {
      private readonly answer: Record<string, unknown>;
      constructor(answer: Record<string, unknown>) {
        super();
        this.answer = answer;
      }
      override send(event: Record<string, unknown>) {
        super.send(
          event.type === "response" && String(event.command) in this.answer
            ? { ...event, ...(this.answer[String(event.command)] as object) }
            : event
        );
      }
    }
    const rows: [
      string,
      Partial<PiDriverOptions>,
      Parameters<typeof runOptions>[0],
      FakePi | undefined,
      string,
    ][] = [
      [
        "pattern",
        {},
        {
          tools: {
            "read*": tool({
              execute: async () => "",
              inputSchema: z.object({}),
            }),
          },
        },
        undefined,
        "Pi host tool names cannot contain selection patterns.",
      ],
      [
        "no execute",
        {},
        { tools: { probe: tool({ inputSchema: z.object({}) }) } },
        undefined,
        "Pi host tool probe requires an execute function.",
      ],
      [
        "unknown native",
        { nativeTools: ["*"] },
        {},
        undefined,
        "Pi native tools must be known built-ins without host-tool name conflicts.",
      ],
      [
        "conflicting native",
        { nativeTools: ["read"] },
        {
          tools: {
            read: tool({ execute: async () => "", inputSchema: z.object({}) }),
          },
        },
        undefined,
        "Pi native tools must be known built-ins without host-tool name conflicts.",
      ],
      [
        "bare model",
        { modelId: "test" },
        {},
        undefined,
        "Pi requires a provider/model id.",
      ],
      [
        "session id",
        {},
        { nativeSessionId: "../escape" },
        undefined,
        "Invalid Pi session id.",
      ],
      [
        "aborted",
        {},
        { signal: AbortSignal.abort(new Error("gone")) },
        undefined,
        "gone",
      ],
      [
        "no native session",
        {},
        {},
        new Quiet({ get_state: { data: {} } }),
        "Pi did not return a native session id.",
      ],
      [
        "handled",
        {},
        {},
        new Quiet({ prompt: { data: { disposition: "handled" } } }),
        "Pi handled the input without starting an agent run.",
      ],
      [
        "command failed",
        {},
        {},
        new Quiet({ prompt: { success: false } }),
        "Pi command prompt failed; diagnostics are withheld.",
      ],
    ];
    const outcomes: string[] = [];
    for (const [, options, run, child] of rows) {
      const pi = setup(options, child);
      outcomes.push(
        await pi.driver.run(runOptions({ profile: PROFILE, ...run })).then(
          () => "ran",
          (error: Error) => error.message
        )
      );
    }
    expect(outcomes, "refused").toEqual(
      rows.map(([, , , , message]) => message)
    );

    const pi = setup({ persist: false });
    const active = await pi.driver.run(runOptions({ profile: PROFILE }));
    expect(pi.launches[0]?.argv.slice(-2), "an unpersisted session").toEqual([
      "--no-tools",
      "--no-session",
    ]);
    await expect(
      pi.driver.run(runOptions({ profile: PROFILE })),
      "one turn at a time"
    ).rejects.toThrow("Pi driver already has an active turn.");
    pi.child.send({ type: "agent_settled" });
    await collect(active);
    await expect(pi.driver.steer?.("late"), "no turn to steer").rejects.toThrow(
      "Pi has no active turn to steer."
    );
    const hashed = setup();
    await hashed.driver.run(
      runOptions({ profile: PROFILE, sessionId: "session/with spaces" })
    );
    expect(hashed.launches[0]?.argv.at(-1), "a hashed session id").toMatch(
      SHA256
    );
    await hashed.driver.close?.();

    const expiredRpcPi = setup(
      {},
      new Quiet({
        get_state: {
          error: "Session not found: /state/sessions/stale-pi-1 (secret=sk)",
          success: false,
        },
      })
    );
    const expiredRpcErr = await expiredRpcPi.driver
      .run(runOptions({ nativeSessionId: "stale-pi-1", profile: PROFILE }))
      .catch((error: unknown) => error);
    expect(
      SessionExpiredError.is(expiredRpcErr),
      "Pi RPC missing-session error on resume throws SessionExpiredError"
    ).toBe(true);
    expect((expiredRpcErr as SessionExpiredError).nativeSessionId).toBe(
      "stale-pi-1"
    );
    expect((expiredRpcErr as Error).message).not.toContain("secret=sk");

    const stderrChild = new FakePi();
    const expiredStderrPi = setup(
      {
        spawn: async () => {
          queueMicrotask(() => {
            stderrChild.emitStderr(
              "Error: failed to read session file stale-pi-2: ENOENT\n"
            );
            stderrChild.emitExit(1, null);
            stderrChild.closeStdout();
          });
          return stderrChild;
        },
      },
      stderrChild
    );
    const expiredStderrErr = await expiredStderrPi.driver
      .run(runOptions({ nativeSessionId: "stale-pi-2", profile: PROFILE }))
      .catch((error: unknown) => error);
    expect(
      SessionExpiredError.is(expiredStderrErr),
      "Pi startup exit with unreadable session stderr throws SessionExpiredError"
    ).toBe(true);
    expect((expiredStderrErr as SessionExpiredError).nativeSessionId).toBe(
      "stale-pi-2"
    );

    const freshMissingPi = setup(
      {},
      new Quiet({
        get_state: { error: "Session not found", success: false },
      })
    );
    await expect(
      freshMissingPi.driver.run(runOptions({ profile: PROFILE })),
      "non-resumed Pi turn does not emit SessionExpiredError"
    ).rejects.not.toSatisfy(SessionExpiredError.is);

    const warnChild = new FakePi();
    const warnSessions: string[] = [];
    const warnFallbackPi = setup(
      {
        spawn: async () => {
          warnChild.emitStderr(
            "Warning: No project session found with id 'stale-pi-warn'; creating a new session with that id.\n"
          );
          return warnChild;
        },
      },
      warnChild
    );
    const warnFallbackErr = await warnFallbackPi.driver
      .run(
        runOptions({
          nativeSessionId: "stale-pi-warn",
          onSessionId: async (id) => {
            warnSessions.push(id);
          },
          profile: PROFILE,
        })
      )
      .catch((error: unknown) => error);
    expect(
      SessionExpiredError.is(warnFallbackErr),
      "Pi missing-session stderr warning before get_state throws SessionExpiredError instead of silently starting fresh"
    ).toBe(true);
    expect((warnFallbackErr as SessionExpiredError).nativeSessionId).toBe(
      "stale-pi-warn"
    );
    expect(warnSessions, "onSessionId not called on expired Pi resume").toEqual(
      []
    );
    expect(
      warnChild.messages.filter((msg) => msg.type === "prompt"),
      "prompt not sent when Pi warned session was missing"
    ).toEqual([]);

    const negativePiCases: readonly [string, FakePi, string][] = [
      [
        "corrupt session file",
        new Quiet({
          get_state: {
            error: "Corrupt session file: unexpected token in JSON",
            success: false,
          },
        }),
        "Pi command get_state failed; diagnostics are withheld.",
      ],
      [
        "permission denied on session file",
        new Quiet({
          get_state: {
            error: "Failed to open session file: EACCES permission denied",
            success: false,
          },
        }),
        "Pi command get_state failed; diagnostics are withheld.",
      ],
      [
        "auth invalid session token",
        new Quiet({
          get_state: {
            error: "Invalid session token (401 Unauthorized)",
            success: false,
          },
        }),
        "Pi command get_state failed; diagnostics are withheld.",
      ],
      [
        "post-get_state prompt failure",
        new Quiet({
          prompt: {
            error: "Session not found in downstream MCP tool",
            success: false,
          },
        }),
        "Pi command prompt failed; diagnostics are withheld.",
      ],
    ];
    for (const [label, child, expectedMessage] of negativePiCases) {
      const negativePi = setup({}, child);
      const err = await negativePi.driver
        .run(runOptions({ nativeSessionId: "live-pi-id", profile: PROFILE }))
        .catch((error: unknown) => error);
      expect(
        SessionExpiredError.is(err),
        `${label} does not emit SessionExpiredError`
      ).toBe(false);
      expect((err as Error).message, `${label} keeps normal error`).toBe(
        expectedMessage
      );
    }

    const mismatchedWarnChild = new FakePi();
    const mismatchedWarnPi = setup(
      {
        spawn: async () => {
          mismatchedWarnChild.emitStderr(
            "Warning: No project session found with id 'other-pi-id'; creating a new session with that id.\n"
          );
          return mismatchedWarnChild;
        },
      },
      mismatchedWarnChild
    );
    const mismatchedStream = await mismatchedWarnPi.driver.run(
      runOptions({ nativeSessionId: "expected-pi-id", profile: PROFILE })
    );
    mismatchedWarnChild.send({ type: "agent_settled" });
    await collect(mismatchedStream);

    const postStartupPromptFailChild = new Quiet({
      prompt: { error: "downstream failure", success: false },
    });
    postStartupPromptFailChild.emitStderr(
      "Warning: No project session found with id 'other'; ignored\n"
    );
    const postStartupPi = setup({}, postStartupPromptFailChild);
    const postStartupErr = await postStartupPi.driver
      .run(
        runOptions({ nativeSessionId: "live-post-startup", profile: PROFILE })
      )
      .catch((error: unknown) => error);
    expect(
      SessionExpiredError.is(postStartupErr),
      "post-get_state prompt failure does not turn into SessionExpiredError"
    ).toBe(false);
    expect((postStartupErr as Error).message).toBe(
      "Pi command prompt failed; diagnostics are withheld."
    );

    vi.useFakeTimers();
    try {
      const silentChild = new FakePi();
      silentChild.send = () => undefined;
      const timeoutPi = setup(
        {
          spawn: async () => {
            silentChild.emitStderr(
              "Warning: No project session found with id 'timeout-pi-id'; creating a new session with that id.\n"
            );
            return silentChild;
          },
        },
        silentChild
      );
      const timeoutPromise = timeoutPi.driver
        .run(runOptions({ nativeSessionId: "timeout-pi-id", profile: PROFILE }))
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(30_000);
      const timeoutErr = await timeoutPromise;
      expect(
        SessionExpiredError.is(timeoutErr),
        "get_state timeout stays a timeout error and is not converted to SessionExpiredError"
      ).toBe(false);
      expect((timeoutErr as Error).message).toBe(
        "Pi command get_state timed out."
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("decodes split UTF-8 frames, drains queued frames on early exit, and handles rejecting EOF callbacks", async () => {
    const encoder = new TextEncoder();

    const splitChild = new FakePi();
    const splitDriver = createPortablePiDriver({
      agentId: "agent-1",
      binPath: "/opt/pi",
      cwd: "/workspace",
      modelId: "anthropic/test",
      spawn: async () => splitChild,
      writeExtension: async () => "/tmp/ext.mjs",
    });
    const splitStream = await splitDriver.run(runOptions());
    const splitCollected = collect(splitStream);
    const frame = encoder.encode(
      `${JSON.stringify({
        assistantMessageEvent: {
          contentIndex: 0,
          delta: "pi 🌍",
          type: "text_delta",
        },
        type: "message_update",
      })}\n`
    );
    const splitAt = frame.indexOf(0xf0) + 2;
    splitChild.sendBytes(frame.slice(0, splitAt));
    splitChild.sendBytes(frame.slice(splitAt));
    splitChild.send({
      message: { role: "assistant", stopReason: "stop" },
      type: "message_end",
    });
    splitChild.send({ type: "agent_settled" });
    expect(await splitCollected, "split UTF-8 frame").toContainEqual({
      id: "0:0",
      text: "pi 🌍",
      type: "text-delta",
    });

    const drainChild = new FakePi();
    const drainDriver = createPortablePiDriver({
      agentId: "agent-1",
      binPath: "/opt/pi",
      cwd: "/workspace",
      modelId: "anthropic/test",
      spawn: async () => drainChild,
      writeExtension: async () => "/tmp/ext.mjs",
    });
    const drainStream = await drainDriver.run(runOptions());
    const drainCollected = collect(drainStream);
    drainChild.send({
      assistantMessageEvent: {
        contentIndex: 0,
        delta: "final pi",
        type: "text_delta",
      },
      type: "message_update",
    });
    drainChild.send({
      message: { role: "assistant", stopReason: "stop" },
      type: "message_end",
    });
    drainChild.send({ type: "agent_settled" });
    drainChild.emitExit(0, null);
    drainChild.closeStdout();
    const drainParts = await drainCollected;
    expect(drainParts, "queued delta delivered on exit").toContainEqual({
      id: "0:0",
      text: "final pi",
      type: "text-delta",
    });
    expect(drainParts, "finish delivered on exit").toContainEqual(
      expect.objectContaining({ type: "finish" })
    );
    expect(drainParts, "no error part on clean exit").not.toContainEqual(
      expect.objectContaining({ type: "error" })
    );

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const closed = Promise.withResolvers<Error>();
      const eofChild: CliProcess = {
        exited: Promise.resolve({ exitCode: 0 }),
        kill: vi.fn(),
        stdin: new WritableStream<Uint8Array>(),
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(`${JSON.stringify({ type: "extension_ui" })}\n`)
            );
            controller.close();
          },
        }),
      };

      const rpc = new PiRpc(
        eofChild,
        new AbortController().signal,
        () => Promise.reject(new Error("receive boom")),
        (error) => closed.resolve(error)
      );

      await closed.promise;
      expect(rpc).toBeDefined();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(
        unhandled,
        "no unhandled rejection on EOF callback failure"
      ).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("closes idle channels on stdin error, drains queued frames on write failure and early exit, and honors pre-spawn aborts", async () => {
    const encoder = new TextEncoder();

    let stdinController!: WritableStreamDefaultController;
    const idleClosed = Promise.withResolvers<
      CliLineChannelCloseReason | undefined
    >();
    const idleChannel = new CliLineChannel(
      {
        exited: new Promise(() => undefined),
        kill: vi.fn(),
        stdin: new WritableStream<Uint8Array>({
          start(controller) {
            stdinController = controller;
          },
        }),
        stdout: new ReadableStream<Uint8Array>(),
      },
      {
        label: "Test",
        maxLineBytes: 1024,
        onClose: (_error, reason) => idleClosed.resolve(reason),
        onLine: () => undefined,
        signal: new AbortController().signal,
      }
    );
    stdinController.error(new Error("broken pipe"));
    expect(await idleClosed.promise, "idle stdin error reason").toBe("stdin");
    await idleChannel.settled;

    const exitDeferred = Promise.withResolvers<{
      readonly exitCode: number | null;
    }>();
    let drainStdoutController!: ReadableStreamDefaultController<Uint8Array>;
    const drainLines: string[] = [];
    const drainClosed = Promise.withResolvers<
      CliLineChannelCloseReason | undefined
    >();
    const drainChannel = new CliLineChannel(
      {
        exited: exitDeferred.promise,
        kill: vi.fn(),
        stdin: new WritableStream<Uint8Array>({
          write() {
            return Promise.reject(new Error("EPIPE"));
          },
        }),
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            drainStdoutController = controller;
          },
        }),
      },
      {
        label: "Test",
        maxLineBytes: 1024,
        onClose: (_error, reason) => drainClosed.resolve(reason),
        onLine: (line) => drainLines.push(line),
        signal: new AbortController().signal,
      }
    );
    exitDeferred.resolve({ exitCode: 0 });
    await Promise.resolve();
    await expect(drainChannel.writeLine("late")).rejects.toThrow("EPIPE");
    drainStdoutController.enqueue(encoder.encode("queued-after-exit\n"));
    drainStdoutController.close();
    expect(await drainClosed.promise, "drain close reason").toBe("exited");
    expect(drainLines, "queued stdout preserved").toEqual([
      "queued-after-exit",
    ]);
    await drainChannel.settled;

    const orphanChild = new EventEmitter() as unknown as ChildProcess;
    expect(() => nodeCliProcess(orphanChild)).toThrow(
      "CLI child process must expose piped stdin and stdout."
    );
    expect(orphanChild.listenerCount("error")).toBe(1);
    expect(() => orphanChild.emit("error", new Error("EMFILE"))).not.toThrow();

    const listenedChild = new EventEmitter() as unknown as ChildProcess;
    const existingListener = vi.fn();
    listenedChild.on("error", existingListener);
    expect(() => nodeCliProcess(listenedChild)).toThrow();
    expect(listenedChild.listenerCount("error")).toBe(1);

    const abortController = new AbortController();
    const spawnSpy = vi.fn(async () => new FakePi());
    const abortDriver = createPortablePiDriver({
      agentId: "agent-abort",
      binPath: "/opt/pi",
      cwd: "/workspace",
      modelId: "anthropic/test",
      spawn: spawnSpy,
      writeExtension: async () => {
        queueMicrotask(() =>
          abortController.abort(new Error("aborted-mid-hash"))
        );
        return "/tmp/ext.mjs";
      },
    });
    await expect(
      abortDriver.run(
        runOptions({
          profile: PROFILE,
          sessionId: "needs-hashing",
          signal: abortController.signal,
        })
      )
    ).rejects.toThrow("aborted-mid-hash");
    expect(spawnSpy).not.toHaveBeenCalled();

    const deliverGate = Promise.withResolvers<void>();
    const closeNotifications: Error[] = [];
    const rpcExitChild: CliProcess = {
      exited: Promise.resolve({ exitCode: 0 }),
      kill: vi.fn(),
      stdin: new WritableStream<Uint8Array>({
        write() {
          return Promise.reject(new Error("EPIPE"));
        },
      }),
      stdout: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(`${JSON.stringify({ type: "first_event" })}\n`)
          );
          controller.enqueue(
            encoder.encode(`${JSON.stringify({ type: "second_event" })}\n`)
          );
          controller.close();
        },
      }),
    };
    const seenEvents: string[] = [];
    const rpc = new PiRpc(
      rpcExitChild,
      new AbortController().signal,
      async (event) => {
        seenEvents.push(String(event.type));
        if (event.type === "first_event") {
          await deliverGate.promise;
          throw new Error("handler failed during drain");
        }
      },
      (error) => {
        closeNotifications.push(error);
      }
    );
    await vi.waitFor(() => expect(seenEvents).toEqual(["first_event"]));
    expect(closeNotifications, "still draining").toEqual([]);
    deliverGate.resolve();
    await vi.waitFor(() => expect(closeNotifications).toHaveLength(1));
    expect(closeNotifications[0]?.message).toBe("Pi process exited.");
    rpc.close();
    expect(closeNotifications, "notified only once").toHaveLength(1);

    const explicitCloseGate = Promise.withResolvers<void>();
    const explicitCloseNotifications: Error[] = [];
    const explicitRpc = new PiRpc(
      {
        exited: Promise.resolve({ exitCode: 0 }),
        kill: vi.fn(),
        stdin: new WritableStream<Uint8Array>(),
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(`${JSON.stringify({ type: "slow_event" })}\n`)
            );
            controller.close();
          },
        }),
      },
      new AbortController().signal,
      async () => {
        await explicitCloseGate.promise;
      },
      (error) => {
        explicitCloseNotifications.push(error);
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(explicitCloseNotifications).toEqual([]);
    explicitRpc.close();
    expect(explicitCloseNotifications).toHaveLength(1);
    expect(explicitCloseNotifications[0]?.message).toBe(
      "Pi connection closed."
    );
    explicitCloseGate.resolve();
  });
});

describe("the Pi provider", () => {
  it("serves Pi models through the registry without a LanguageModelV4 shim", async () => {
    const provider = piProvider({
      config: { available: true, defaultSettings: { agentDir: "/state/pi" } },
    });
    const models = new Models({ providers: [provider] });
    const route = models.resolve("text");
    expect(
      [
        route.model,
        route.turnLimit,
        PI_DEFAULT_MODELS.map(({ id }) => id),
        provider.languageModel,
        provider.textGenerator,
      ],
      "resolved"
    ).toEqual([
      PI_DEFAULT_MODEL,
      "unsupported",
      [PI_DEFAULT_MODEL],
      undefined,
      undefined,
    ]);
    route.release();
    await models.dispose();

    const rows = [
      { id: "other", kind: "text" as const, modelId: "other" },
      ...PI_DEFAULT_MODELS,
    ];
    for (const [defaults, expected] of [
      [undefined, PI_DEFAULT_MODEL],
      [{ text: "other" }, "other"],
    ] as const) {
      const named = piProvider({
        config: { available: true },
        defaults,
        id: "team",
        models: rows,
      });
      const registry = new Models({ providers: [named] });
      expect(registry.resolve("text").model).toBe(expected);
      await registry.dispose();
    }

    const unused = piProvider({
      defaults: { text: "x" },
      id: "pi-2",
      models: [],
    });
    expect(
      [unused.available, unused.id, unused.defaults, unused.models],
      "unconfigured"
    ).toEqual([false, "pi-2", { text: "x" }, []]);
    await unused.dispose?.();
  });
});
