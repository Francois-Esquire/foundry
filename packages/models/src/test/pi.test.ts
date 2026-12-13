import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  type Capability,
  type HarnessPermissionRequest,
  type HarnessToolEvent,
  SessionExpiredError,
  TOOL_META,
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
} from "../providers/harness/cli-process";
import { nodeCliProcess } from "../providers/harness/node-cli-process";
import { collect, runOptions } from "./helpers/fake-app-server";
import { FakePi } from "./helpers/fake-pi";
import { createTestQuestionTool } from "./helpers/question-tool";

const SHA256 = /^[0-9a-f]{64}$/;

const PROFILE = {
  allowedTools: [],
  disallowedTools: [],
  maxSteps: 10,
  mode: "scheduled",
  unresolved: "deny",
} as const;

class QuietPi extends FakePi {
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
    expect(pi.driver.capabilities, "Pi capabilities with nativeTools").toEqual({
      deferredApprovals: true,
      enforcesApprovalHook: true,
      interruption: true,
      nativeAutoReview: false,
      nativeCodingTools: true,
      nativeQuestions: false,
      resume: true,
      steering: true,
      supportedRuntimeModes: [
        "approval-required",
        "auto-accept-edits",
        "full-access",
      ],
    });
    expect(
      setup().driver.capabilities.nativeCodingTools,
      "Pi capabilities without nativeTools report nativeCodingTools=false"
    ).toBe(false);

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
    const uiRequests: readonly [string, string, Record<string, unknown>][] = [
      [
        "t1",
        "foundry.execute",
        {
          input: { team: "ENG" },
          toolCallId: "host-1",
          toolName: "linear__list_issues",
        },
      ],
      [
        "t2",
        "foundry.execute",
        {
          input: { path: 123 },
          toolCallId: "host-invalid",
          toolName: "read_file",
        },
      ],
      [
        "t3",
        "foundry.execute",
        {
          input: { path: "original" },
          toolCallId: "host-replaced",
          toolName: "read_file",
        },
      ],
      [
        "t4",
        "foundry.execute",
        { input: {}, toolCallId: "host-denied", toolName: "secret" },
      ],
      [
        "t5",
        "foundry.execute",
        { input: {}, toolCallId: "host-stream", toolName: "stream_tool" },
      ],
      [
        "t6",
        "foundry.execute",
        { input: {}, toolCallId: "host-unknown", toolName: "missing" },
      ],
      [
        "t7",
        "foundry.execute",
        {
          input: { questions: [{ id: "db", question: "Which?" }] },
          toolCallId: "host-question",
          toolName: "ask_user",
        },
      ],
      [
        "t8",
        "foundry.execute",
        { input: {}, toolCallId: "host-undefined", toolName: "undefined_tool" },
      ],
      [
        "p1",
        "foundry.permission",
        {
          input: { path: "README.md" },
          toolCallId: "native-read",
          toolName: "read",
        },
      ],
      [
        "p2",
        "foundry.permission",
        {
          input: { command: "id" },
          toolCallId: "native-bash",
          toolName: "bash",
        },
      ],
      [
        "p3",
        "foundry.permission",
        {
          input: { path: "a" },
          toolCallId: "native-unknown",
          toolName: "edit",
        },
      ],
      [
        "p4",
        "foundry.permission",
        { input: {}, toolCallId: "native-edit", toolName: "read" },
      ],
    ];
    for (const [id, title, payload] of uiRequests) {
      pi.request(id, title, payload);
    }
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
      { contentIndex: 1, delta: "hello\u2028world", type: "text_delta" },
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
        [...uiRequests.map(([id]) => id), "x1", "x2"].map(async (id) => [
          id,
          await pi.reply(id),
        ])
      )
    );
    pi.child.send({ type: "agent_settled" });

    expect(await parts, "stream").toEqual([
      { id: "1:0", text: "plan", type: "reasoning-delta" },
      { id: "1:0", type: "reasoning-end" },
      { id: "1:1", text: "hello\u2028world", type: "text-delta" },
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
    const execute = extension.registered[0]?.execute as (
      ...args: unknown[]
    ) => Promise<unknown>;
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
      await execute("c5", {}, undefined, undefined, { ui }),
      await execute("c6", {}, undefined, undefined, { ui }).catch(
        (error: Error) => error.message
      ),
      await execute("c7", {}, undefined, undefined, { ui }).catch(
        (error: Error) => error.message
      ),
    ];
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
    const errPart = (message: string) => [
      { error: new Error(message), type: "error" },
    ];
    const abortPart = [{ reason: "Pi turn interrupted.", type: "abort" }];
    const rows: [
      string,
      (pi: ReturnType<typeof setup>) => Promise<void> | void,
      unknown[],
      boolean?,
    ][] = [
      ["interrupt", (pi) => pi.driver.interrupt?.(), abortPart],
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
        errPart("Pi turn failed; raw provider diagnostics are withheld."),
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
        abortPart,
      ],
      [
        "settled aborted",
        (pi) => pi.child.send({ aborted: true, type: "agent_settled" }),
        abortPart,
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
        errPart("Pi exceeded the harness turn limit."),
      ],
      [
        "invalid record",
        (pi) => pi.child.sendRaw("invalid-secret-json\n"),
        errPart("Pi returned an invalid protocol record."),
        true,
      ],
      [
        "untyped record",
        (pi) => pi.child.sendRaw('{"id":1}\n\n'),
        errPart("Pi returned an invalid protocol record."),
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
        errPart("Pi event handling failed."),
        true,
      ],
      [
        "oversized",
        (pi) =>
          pi.child.sendBytes(new Uint8Array(16 * 1024 * 1024 + 1).fill(0x78)),
        errPart("Pi protocol line exceeded size limit."),
        true,
      ],
      [
        "exit",
        (pi) => {
          pi.child.emitExit(1, null);
          pi.child.closeStdout();
        },
        errPart("Pi process exited."),
        true,
      ],
      [
        "process error",
        (pi) => pi.child.emitError(new Error("secret")),
        errPart("Pi transport failed."),
        true,
      ],
      [
        "stdin error",
        (pi) => {
          pi.child.failNextWrite(new Error("secret"));
          pi.driver.steer?.("trigger").catch(() => undefined);
        },
        errPart("Pi stdin transport failed."),
        true,
      ],
      [
        "stdout error",
        (pi) => pi.child.errorStdout(new Error("secret")),
        errPart("Pi stdout transport failed."),
        true,
      ],
      ["close", (pi) => pi.driver.close?.(), abortPart, true],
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

  it("refuses turns it cannot start and classifies Pi session expiry accurately", async () => {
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
        "no native session",
        {},
        {},
        new QuietPi({ get_state: { data: {} } }),
        "Pi did not return a native session id.",
      ],
      [
        "handled",
        {},
        {},
        new QuietPi({ prompt: { data: { disposition: "handled" } } }),
        "Pi handled the input without starting an agent run.",
      ],
      [
        "command failed",
        {},
        {},
        new QuietPi({ prompt: { success: false } }),
        "Pi command prompt failed; diagnostics are withheld.",
      ],
    ];
    const outcomes: string[] = [];
    for (const [, options, run, child] of rows) {
      outcomes.push(
        await setup(options, child)
          .driver.run(runOptions({ profile: PROFILE, ...run }))
          .then(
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
    pi.child.send({ type: "agent_settled" });
    await collect(active);
    const hashed = setup();
    await hashed.driver.run(
      runOptions({ profile: PROFILE, sessionId: "session/with spaces" })
    );
    expect(hashed.launches[0]?.argv.at(-1), "a hashed session id").toMatch(
      SHA256
    );
    await hashed.driver.close?.();

    const warnSessions: string[] = [];
    const warnChild = new FakePi();
    const expiredCases: readonly [
      string,
      string,
      () => ReturnType<typeof setup>,
    ][] = [
      [
        "RPC missing-session error",
        "stale-pi-1",
        () =>
          setup(
            {},
            new QuietPi({
              get_state: {
                error:
                  "Session not found: /state/sessions/stale-pi-1 (secret=sk)",
                success: false,
              },
            })
          ),
      ],
      [
        "startup exit with unreadable session stderr",
        "stale-pi-2",
        () => {
          const child = new FakePi();
          return setup(
            {
              spawn: async () => {
                queueMicrotask(() => {
                  child.emitStderr(
                    "Error: failed to read session file stale-pi-2: ENOENT\n"
                  );
                  child.emitExit(1, null);
                  child.closeStdout();
                });
                return child;
              },
            },
            child
          );
        },
      ],
      [
        "missing-session stderr warning before get_state",
        "stale-pi-warn",
        () =>
          setup(
            {
              spawn: async () => {
                warnChild.emitStderr(
                  "Warning: No project session found with id 'stale-pi-warn'; creating a new session with that id.\n"
                );
                return warnChild;
              },
            },
            warnChild
          ),
      ],
    ];
    for (const [label, sessionId, make] of expiredCases) {
      const err = await make()
        .driver.run(
          runOptions({
            nativeSessionId: sessionId,
            onSessionId: async (id) => {
              if (sessionId === "stale-pi-warn") {
                warnSessions.push(id);
              }
            },
            profile: PROFILE,
          })
        )
        .catch((error: unknown) => error);
      expect(SessionExpiredError.is(err), label).toBe(true);
      expect((err as SessionExpiredError).nativeSessionId, label).toBe(
        sessionId
      );
      expect((err as Error).message, label).not.toContain("secret=sk");
    }
    expect(warnSessions, "onSessionId not called on expired Pi resume").toEqual(
      []
    );
    expect(
      warnChild.messages.filter((msg) => msg.type === "prompt"),
      "prompt not sent when Pi warned session was missing"
    ).toEqual([]);

    await expect(
      setup(
        {},
        new QuietPi({
          get_state: { error: "Session not found", success: false },
        })
      ).driver.run(runOptions({ profile: PROFILE })),
      "non-resumed Pi turn does not emit SessionExpiredError"
    ).rejects.not.toSatisfy(SessionExpiredError.is);

    const quietErr = (command: string, error: string) =>
      new QuietPi({ [command]: { error, success: false } });
    const negativePiCases: readonly [string, FakePi, string][] = [
      [
        "corrupt session file",
        quietErr("get_state", "Corrupt session file: unexpected token in JSON"),
        "Pi command get_state failed; diagnostics are withheld.",
      ],
      [
        "permission denied on session file",
        quietErr(
          "get_state",
          "Failed to open session file: EACCES permission denied"
        ),
        "Pi command get_state failed; diagnostics are withheld.",
      ],
      [
        "auth invalid session token",
        quietErr("get_state", "Invalid session token (401 Unauthorized)"),
        "Pi command get_state failed; diagnostics are withheld.",
      ],
      [
        "post-get_state prompt failure",
        quietErr("prompt", "Session not found in downstream MCP tool"),
        "Pi command prompt failed; diagnostics are withheld.",
      ],
      [
        "post-startup prompt failure after unrelated stderr warning",
        (() => {
          const child = quietErr("prompt", "downstream failure");
          child.emitStderr(
            "Warning: No project session found with id 'other'; ignored\n"
          );
          return child;
        })(),
        "Pi command prompt failed; diagnostics are withheld.",
      ],
    ];
    for (const [label, child, expectedMessage] of negativePiCases) {
      const err = await setup({}, child)
        .driver.run(
          runOptions({ nativeSessionId: "live-pi-id", profile: PROFILE })
        )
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
    const mismatchedStream = await setup(
      {
        spawn: async () => {
          mismatchedWarnChild.emitStderr(
            "Warning: No project session found with id 'other-pi-id'; creating a new session with that id.\n"
          );
          return mismatchedWarnChild;
        },
      },
      mismatchedWarnChild
    ).driver.run(
      runOptions({ nativeSessionId: "expected-pi-id", profile: PROFILE })
    );
    mismatchedWarnChild.send({ type: "agent_settled" });
    await collect(mismatchedStream);

    vi.useFakeTimers();
    try {
      const silentChild = new FakePi();
      silentChild.send = () => undefined;
      const timeoutPromise = setup(
        {
          spawn: async () => {
            silentChild.emitStderr(
              "Warning: No project session found with id 'timeout-pi-id'; creating a new session with that id.\n"
            );
            return silentChild;
          },
        },
        silentChild
      )
        .driver.run(
          runOptions({ nativeSessionId: "timeout-pi-id", profile: PROFILE })
        )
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

  it("handles EOF callback errors, close during pending handlers, idle channel errors, and pre-spawn aborts", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const eofChild = new FakePi();
      const eofDriver = createPortablePiDriver({
        agentId: "agent-eof",
        binPath: "/opt/pi",
        cwd: "/workspace",
        modelId: "anthropic/test",
        spawn: async () => eofChild,
        writeExtension: async () => "/tmp/ext.mjs",
      });
      const eofParts = collect(await eofDriver.run(runOptions()));
      eofChild.send({
        id: "bad-eof",
        method: "input",
        placeholder: "{}",
        title: "foundry.execute",
        type: "extension_ui_request",
      });
      eofChild.emitExit(0, null);
      eofChild.closeStdout();
      expect(
        await eofParts,
        "EOF drain handler failure closes with process exited"
      ).toEqual([{ error: new Error("Pi process exited."), type: "error" }]);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(
        unhandled,
        "no unhandled rejection on EOF callback failure"
      ).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    const blockedPerm = Promise.withResolvers<void>();
    const blockedChild = new FakePi();
    const blockedDriver = createPortablePiDriver({
      agentId: "agent-blocked",
      binPath: "/opt/pi",
      cwd: "/workspace",
      modelId: "anthropic/test",
      nativeTools: ["read"],
      spawn: async () => blockedChild,
      writeExtension: async () => "/tmp/ext.mjs",
    });
    const permEntered = Promise.withResolvers<void>();
    const blockedParts = collect(
      await blockedDriver.run(
        runOptions({
          permission: async () => {
            permEntered.resolve();
            await blockedPerm.promise;
            return { behavior: "allow" };
          },
          profile: PROFILE,
        })
      )
    );
    blockedChild.send({
      id: "slow-p",
      method: "input",
      placeholder: JSON.stringify({
        input: {},
        toolCallId: "slow-1",
        toolName: "read",
      }),
      title: "foundry.permission",
      type: "extension_ui_request",
    });
    await permEntered.promise;
    await blockedDriver.close?.();
    expect(
      await blockedParts,
      "explicit close settles immediately while event handler is pending"
    ).toEqual([{ reason: "Pi turn interrupted.", type: "abort" }]);
    blockedPerm.resolve();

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

    const encoder = new TextEncoder();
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

    const drainGate = Promise.withResolvers<void>();
    const drainPermEntered = Promise.withResolvers<void>();
    const drainRejectChild = new FakePi();
    const drainDriver = createPortablePiDriver({
      agentId: "agent-drain-reject",
      binPath: "/opt/pi",
      cwd: "/workspace",
      modelId: "anthropic/test",
      nativeTools: ["read"],
      spawn: async () => drainRejectChild,
      writeExtension: async () => "/tmp/ext.mjs",
    });
    let drainSettled = false;
    const drainParts = collect(
      await drainDriver.run(
        runOptions({
          permission: async () => {
            drainPermEntered.resolve();
            await drainGate.promise;
            throw new Error("handler failed during drain");
          },
          profile: PROFILE,
        })
      )
    ).then((parts) => {
      drainSettled = true;
      return parts;
    });
    drainRejectChild.send({
      id: "drain-perm",
      method: "input",
      placeholder: JSON.stringify({
        input: {},
        toolCallId: "drain-1",
        toolName: "read",
      }),
      title: "foundry.permission",
      type: "extension_ui_request",
    });
    await drainPermEntered.promise;
    drainRejectChild.emitExit(0, null);
    drainRejectChild.closeStdout();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(drainSettled, "still draining while handler is pending").toBe(false);
    drainGate.resolve();
    expect(
      await drainParts,
      "rejected handler during EOF drain settles once with process exited"
    ).toEqual([{ error: new Error("Pi process exited."), type: "error" }]);
    await drainDriver.close?.();

    const orphanChild = new EventEmitter() as unknown as ChildProcess;
    expect(() => nodeCliProcess(orphanChild)).toThrow(
      "CLI child process must expose piped stdin and stdout."
    );
    expect(orphanChild.listenerCount("error")).toBe(1);
    expect(() => orphanChild.emit("error", new Error("EMFILE"))).not.toThrow();

    const listenedChild = new EventEmitter() as unknown as ChildProcess;
    listenedChild.on("error", vi.fn());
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
