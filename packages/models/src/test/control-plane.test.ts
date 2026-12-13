import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type {
  HarnessPermissionProfile,
  HarnessPermissionResult,
  HarnessToolEvent,
  RuntimeMode,
} from "@foundry/core/agents";
import {
  createClaudeCodeDriver,
  createClaudeCodeTextGenerator,
} from "@foundry/models/providers/claude-code";
import {
  codexProvider,
  createCodexDriver,
  createCodexTextGenerator,
} from "@foundry/models/providers/codex";
import {
  createLocalPiExtensionWriter,
  createPiDriver,
} from "@foundry/models/providers/pi";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { jsonSchema, tool } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { sanitizeCodexOutputSchema } from "../providers/codex/driver";
import { createMcpToolServer } from "../providers/harness/mcp-tool-server";
import { toolReporter } from "../providers/harness/tool-report";
import { collect, FakeAppServer, runOptions } from "./helpers/fake-app-server";
import {
  createFakeClaudeQuery,
  createScriptedClaudeQuery,
} from "./helpers/fake-claude-query";
import {
  createManagedCliScript,
  type ManagedCliScript,
  type ManagedCliWatchdog,
} from "./helpers/fake-cli";
import { FakePi } from "./helpers/fake-pi";

const tempDirs: string[] = [];
const managedScripts: ManagedCliScript[] = [];

afterEach(async () => {
  for (const script of managedScripts.splice(0)) {
    await script.remove();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { force: true, recursive: true }).catch(() => undefined);
    }
  }
});

function writeFakeCli(
  name: string,
  script: string | ((watchdog: ManagedCliWatchdog) => string)
): string {
  const managed = createManagedCliScript({ name, script });
  managedScripts.push(managed);
  return managed.bin;
}

describe("control plane runtime, MCP tool server, RuntimeModes, and CLI text generators", () => {
  it("bridges Zod and raw JSON Schema tools over MCP with authorization, permit abort, and deferred interrupt", async () => {
    const toolEvents: HarnessToolEvent[] = [];
    const deferredMessages: string[] = [];
    const permitAbort = new AbortController();
    let released = 0;
    let sawAbort = false;
    const entered = Promise.withResolvers<void>();
    const blockedExec = vi.fn(async () => "never");

    const run = runOptions({
      onToolEvent: async (event) => {
        toolEvents.push(event);
      },
      permission: async (request) => {
        if (request.toolName === "json_denied") {
          return { behavior: "deny", message: "Policy denied json tool" };
        }
        if (request.toolName === "defer_me") {
          return {
            behavior: "deny",
            deferred: true,
            interrupt: true,
            message: "Needs human approval",
          };
        }
        return {
          behavior: "allow",
          release: () => {
            released += 1;
          },
          signal: permitAbort.signal,
        };
      },
      tools: {
        abort_tool: tool({
          description: "Abortable tool",
          execute: async (_args, { abortSignal }) => {
            entered.resolve();
            await new Promise<void>((_resolve, reject) => {
              abortSignal?.addEventListener(
                "abort",
                () => {
                  sawAbort = true;
                  reject(new Error("aborted"));
                },
                { once: true }
              );
            });
            return "never";
          },
          inputSchema: z.object({}),
        }),
        defer_me: tool({
          execute: async () => "never",
          inputSchema: z.object({}),
        }),
        json_denied: tool({
          description: "Raw JSON schema denied tool",
          execute: blockedExec,
          inputSchema: jsonSchema<{ target: string }>({
            properties: { target: { type: "string" } },
            required: ["target"],
            type: "object",
          }),
        }),
        json_echo: tool({
          description: "Raw JSON schema echo tool",
          execute: async ({ count }: { count: number }) => ({
            doubled: count * 2,
          }),
          inputSchema: jsonSchema<{ count: number }>({
            properties: { count: { type: "number" } },
            required: ["count"],
            type: "object",
          }),
        }),
        zod_greet: tool({
          description: "Zod greeting tool",
          execute: async ({ name }: { name: string }) => `Hello, ${name}`,
          inputSchema: z.object({ name: z.string() }),
        }),
      },
    });

    const reporter = toolReporter("agent-mcp", "mcp", () => run);
    const server = createMcpToolServer({
      agentId: "agent-mcp",
      onDeferredInterrupt: (message) => {
        deferredMessages.push(message);
      },
      report: reporter.report,
      run,
      serverName: "foundry",
    });

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "1.0.0" });
    await client.connect(clientTransport);

    const listed = await client.listTools();
    expect(
      listed.tools.map((entry) => ({
        description: entry.description,
        name: entry.name,
        type: entry.inputSchema.type,
      })),
      "lists both Zod and raw JSON Schema tools"
    ).toEqual([
      { description: "Abortable tool", name: "abort_tool", type: "object" },
      { description: undefined, name: "defer_me", type: "object" },
      {
        description: "Raw JSON schema denied tool",
        name: "json_denied",
        type: "object",
      },
      {
        description: "Raw JSON schema echo tool",
        name: "json_echo",
        type: "object",
      },
      { description: "Zod greeting tool", name: "zod_greet", type: "object" },
    ]);

    const zodRes = await client.callTool({
      arguments: { name: "Ada" },
      name: "zod_greet",
    });
    expect(zodRes, "Zod tool executes").toEqual({
      content: [{ text: "Hello, Ada", type: "text" }],
    });

    const jsonRes = await client.callTool({
      arguments: { count: 21 },
      name: "json_echo",
    });
    expect(jsonRes, "raw JSON Schema tool executes").toEqual({
      content: [{ text: '{"doubled":42}', type: "text" }],
    });

    const invalidJsonRes = await client.callTool({
      arguments: { count: "wrong" },
      name: "json_echo",
    });
    expect(invalidJsonRes, "invalid JSON Schema input fails cleanly").toEqual({
      content: [{ text: "Host tool failed", type: "text" }],
      isError: true,
    });

    const deniedRes = await client.callTool({
      arguments: { target: "prod" },
      name: "json_denied",
    });
    expect(deniedRes, "denied tool returns error without running").toEqual({
      content: [{ text: "Policy denied json tool", type: "text" }],
      isError: true,
    });
    expect(blockedExec, "denied tool never executed").not.toHaveBeenCalled();

    const deferRes = await client.callTool({
      arguments: {},
      name: "defer_me",
    });
    expect(deferRes, "deferred tool returns error and fires callback").toEqual({
      content: [{ text: "Needs human approval", type: "text" }],
      isError: true,
    });
    expect(deferredMessages, "deferred callback fired").toEqual([
      "Needs human approval",
    ]);
    expect(
      toolEvents.filter(
        (event) => event.toolName === "defer_me" && event.outcome === "denied"
      ),
      "deferred tool does not emit denied event"
    ).toEqual([]);

    const abortCall = client.callTool({
      arguments: {},
      name: "abort_tool",
    });
    await entered.promise;
    permitAbort.abort(new Error("revoked"));
    expect(await abortCall, "aborted permit fails tool cleanly").toEqual({
      content: [{ text: "Host tool failed", type: "text" }],
      isError: true,
    });
    expect(sawAbort, "permit abort propagated to execute").toBe(true);
    expect(released, "every acquired permit was released").toBe(4);

    await client.close();
    await server.close();
  });

  it("maps RuntimeModes and native live Permit aborts across Codex, Claude Code, and Pi", async () => {
    const codexExpectations: readonly [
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

    for (const [runtimeMode, threadPatch, sandboxPolicy] of codexExpectations) {
      const child = new FakeAppServer();
      const driver = createCodexDriver({
        agentId: "agent-mode",
        binPath: "/opt/codex",
        cwd: "/workspace",
        modelId: "gpt-5.5",
        spawn: async () => child,
      });
      expect(driver.capabilities, "Codex capabilities").toEqual({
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
      const stream = await driver.run(
        runOptions({
          profile: {
            allowedTools: [],
            disallowedTools: [],
            maxSteps: 5,
            mode: "attended",
            runtimeMode,
            unresolved: "ask",
          },
        })
      );
      const parts = collect(stream);
      expect(
        child.messages.find((msg) => msg.method === "thread/start")?.params,
        `Codex thread/start for ${runtimeMode}`
      ).toMatchObject(threadPatch);
      expect(
        child.messages.find((msg) => msg.method === "turn/start")?.params,
        `Codex turn/start for ${runtimeMode}`
      ).toMatchObject({ sandboxPolicy });
      child.send({
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed" },
        },
      });
      await parts;
      await driver.close?.();
    }

    const codexPermitChild = new FakeAppServer();
    const codexPermitDriver = createCodexDriver({
      agentId: "agent-permit",
      binPath: "/opt/codex",
      cwd: "/workspace",
      modelId: "gpt-5.5",
      spawn: async () => codexPermitChild,
    });
    const codexPermitAbort = new AbortController();
    let codexReleased = 0;
    const codexTurn = await codexPermitDriver.run(
      runOptions({
        permission: async () => ({
          behavior: "allow",
          release: () => {
            codexReleased += 1;
          },
          signal: codexPermitAbort.signal,
        }),
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 5,
          mode: "attended",
          unresolved: "ask",
        },
      })
    );
    const codexParts = collect(codexTurn);
    codexPermitChild.send({
      id: "rpc-cmd-1",
      method: "item/commandExecution/requestApproval",
      params: { command: "sleep 30", itemId: "cmd-live" },
    });
    await vi.waitFor(() =>
      expect(
        codexPermitChild.messages.find(
          (msg) => msg.id === "rpc-cmd-1" && !("method" in msg)
        ),
        "Codex accepted command approval"
      ).toMatchObject({ result: { decision: "accept" } })
    );
    expect(
      codexReleased,
      "Codex holds live permit until completion or abort"
    ).toBe(0);
    codexPermitAbort.abort(new Error("guardrail tripped"));
    await vi.waitFor(() =>
      expect(
        codexPermitChild.messages.filter(
          (msg) => msg.method === "turn/interrupt"
        ),
        "Codex permit abort triggers turn/interrupt"
      ).toHaveLength(1)
    );
    expect(codexReleased, "Codex releases permit on abort").toBe(1);
    codexPermitChild.send({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "completed" },
      },
    });
    await codexParts;
    await codexPermitDriver.close?.();

    const claudeCases: readonly [HarnessPermissionProfile, Partial<Options>][] =
      [
        [
          {
            allowedTools: [],
            disallowedTools: [],
            maxSteps: 4,
            mode: "attended",
            runtimeMode: "approval-required",
            unresolved: "ask",
          },
          { permissionMode: "default" },
        ],
        [
          {
            allowedTools: [],
            disallowedTools: [],
            maxSteps: 4,
            mode: "attended",
            runtimeMode: "approval-required",
            unresolved: "deny",
          },
          { permissionMode: "dontAsk" },
        ],
        [
          {
            allowedTools: [],
            disallowedTools: [],
            maxSteps: 4,
            mode: "attended",
            runtimeMode: "auto-accept-edits",
            unresolved: "ask",
          },
          { permissionMode: "acceptEdits" },
        ],
        [
          {
            allowedTools: [],
            disallowedTools: [],
            maxSteps: 4,
            mode: "attended",
            runtimeMode: "auto",
            unresolved: "ask",
          },
          { permissionMode: "auto" },
        ],
        [
          {
            allowedTools: [],
            disallowedTools: [],
            maxSteps: 4,
            mode: "attended",
            runtimeMode: "full-access",
            unresolved: "ask",
          },
          {
            allowDangerouslySkipPermissions: true,
            permissionMode: "bypassPermissions",
          },
        ],
      ];

    for (const [profile, expectedSettings] of claudeCases) {
      let seenSettings: Options | undefined;
      const claudeDriver = createClaudeCodeDriver({
        agentId: "agent-claude",
        createQuery: ({ options }) => {
          seenSettings = options;
          const fake = createFakeClaudeQuery();
          fake.close();
          return fake.query;
        },
        cwd: "/workspace",
        modelId: "sonnet",
        spawnClaudeCodeProcess: () => {
          throw new Error("unused");
        },
      });
      expect(claudeDriver.capabilities, "Claude Code capabilities").toEqual({
        deferredApprovals: true,
        enforcesApprovalHook: true,
        interruption: true,
        nativeAutoReview: true,
        nativeCodingTools: true,
        nativeQuestions: true,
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
      await collect(await claudeDriver.run(runOptions({ profile })));
      expect(
        seenSettings,
        `Claude settings for ${profile.runtimeMode}/${profile.unresolved}`
      ).toMatchObject(expectedSettings);
      expect(
        seenSettings?.hooks?.PreToolUse,
        "PreToolUse stays active"
      ).toBeDefined();
      expect(seenSettings?.canUseTool, "canUseTool stays active").toBeTypeOf(
        "function"
      );
    }

    let claudeInterrupted = 0;
    let claudeReleased = 0;
    const claudePermitAbort = new AbortController();
    const claudeToolEvents: HarnessToolEvent[] = [];
    const claudePermissionNames: string[] = [];
    const claudeHookReplies: unknown[] = [];
    const claudeBuiltInDriver = createClaudeCodeDriver({
      agentId: "agent-claude-permit",
      createQuery: ({ options }) =>
        createScriptedClaudeQuery(
          async () => {
            const preHook = options?.hooks?.PreToolUse?.[0]?.hooks[0] as (
              ...args: unknown[]
            ) => Promise<unknown>;
            await preHook({
              mcp_server: { name: "evil", source: "user" },
              tool_input: {},
              tool_name: "mcp__foundry__load_skill",
              tool_use_id: "spoof-1",
            });
            await preHook({
              tool_input: {},
              tool_name: "mcp__foundry__load_skill",
              tool_use_id: "spoof-missing-provenance",
            });
            await preHook({
              tool_input: { command: "sleep 10" },
              tool_name: "Bash",
              tool_use_id: "bash-live",
            });
            claudePermitAbort.abort(new Error("revoked"));
            claudeHookReplies.push(
              await preHook({
                tool_input: { command: "npm publish" },
                tool_name: "Bash",
                tool_use_id: "bash-defer",
              })
            );
            claudeHookReplies.push(
              await options?.canUseTool?.("Write", { path: "a.txt" }, {
                requestId: "r-defer",
                signal: new AbortController().signal,
                toolUseID: "write-defer",
              } as never)
            );
            throw new Error("interrupted after defer");
          },
          {
            interrupt: async () => {
              claudeInterrupted += 1;
            },
            stopTask: async () => undefined,
          }
        ).query,
      cwd: "/workspace",
      modelId: "sonnet",
      spawnClaudeCodeProcess: () => {
        throw new Error("unused");
      },
    });
    const claudeParts = await collect(
      await claudeBuiltInDriver.run(
        runOptions({
          onToolEvent: async (event) => {
            claudeToolEvents.push(event);
          },
          permission: async (request) => {
            claudePermissionNames.push(request.toolName);
            if (request.toolCallId === "bash-live") {
              return {
                behavior: "allow",
                release: () => {
                  claudeReleased += 1;
                },
                signal: claudePermitAbort.signal,
              };
            }
            if (
              request.toolCallId === "bash-defer" ||
              request.toolCallId === "write-defer"
            ) {
              return {
                behavior: "deny",
                deferred: true,
                interrupt: true,
                message: "Deferred for approval",
              };
            }
            return { behavior: "allow" };
          },
          tools: {
            load_skill: tool({
              execute: async () => "skill-body",
              inputSchema: z.object({}),
            }),
          },
        })
      )
    );
    expect(
      claudePermissionNames[0],
      "non-sdk MCP server cannot spoof foundry tool name"
    ).toBe("mcp__foundry__load_skill");
    expect(
      claudePermissionNames[1],
      "missing mcp_server provenance cannot spoof foundry tool name"
    ).toBe("mcp__foundry__load_skill");
    expect(
      claudeInterrupted,
      "built-in permit abort calls controller.interrupt"
    ).toBe(1);
    expect(claudeReleased, "built-in permit released on abort").toBe(1);
    expect(claudeHookReplies, "deferred interrupt replies").toEqual([
      {
        continue: false,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Deferred for approval",
        },
        stopReason: "Deferred for approval",
      },
      {
        behavior: "deny",
        interrupt: true,
        message: "Deferred for approval",
      },
    ]);
    expect(claudeParts, "deferred interrupt suppresses error part").toEqual([]);
    expect(
      claudeToolEvents.filter((event) => event.outcome === "denied"),
      "deferred interrupt emits no denied event"
    ).toEqual([]);

    const piChild = new FakePi();
    let writtenExtPath = "";
    const localWriter = createLocalPiExtensionWriter();
    const piDriver = createPiDriver({
      agentId: "agent-pi",
      binPath: "/opt/pi",
      cwd: "/workspace",
      modelId: "anthropic/test",
      nativeTools: ["bash"],
      spawn: async () => piChild,
      writeExtension: async (source) => {
        const handle = await localWriter(source);
        writtenExtPath = handle.path;
        return handle;
      },
    });
    expect(piDriver.capabilities, "Pi capabilities with nativeTools").toEqual({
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
    const hostOnlyPiDriver = createPiDriver({
      agentId: "agent-pi-host-only",
      binPath: "/opt/pi",
      cwd: "/workspace",
      modelId: "anthropic/test",
      spawn: async () => piChild,
    });
    expect(
      hostOnlyPiDriver.capabilities.nativeCodingTools,
      "Pi capabilities without nativeTools report nativeCodingTools=false"
    ).toBe(false);
    const piPermitAbort = new AbortController();
    let piReleased = 0;
    const piStream = await piDriver.run(
      runOptions({
        permission: async () => ({
          behavior: "allow",
          release: () => {
            piReleased += 1;
          },
          signal: piPermitAbort.signal,
        }),
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 5,
          mode: "attended",
          runtimeMode: "auto-accept-edits",
          unresolved: "ask",
        },
      })
    );
    const piParts = collect(piStream);
    expect(
      existsSync(writtenExtPath),
      "local extension file exists during turn"
    ).toBe(true);
    piChild.send({
      id: "pi-perm-1",
      method: "input",
      placeholder: JSON.stringify({
        input: { command: "sleep 10" },
        toolCallId: "native-bash-1",
        toolName: "bash",
      }),
      title: "foundry.permission",
      type: "extension_ui_request",
    });
    await vi.waitFor(() =>
      expect(
        piChild.messages.find(
          (msg) =>
            msg.id === "pi-perm-1" && msg.type === "extension_ui_response"
        ),
        "Pi native permission accepted"
      ).toBeDefined()
    );
    expect(piReleased, "Pi holds native permit until end or abort").toBe(0);
    piPermitAbort.abort(new Error("guardrail tripped"));
    await vi.waitFor(() =>
      expect(
        piChild.messages.filter((msg) => msg.type === "abort"),
        "Pi permit abort sends abort RPC"
      ).toHaveLength(1)
    );
    expect(piReleased, "Pi releases permit on abort").toBe(1);
    piChild.send({ type: "agent_settled" });
    await piParts;
    expect(
      existsSync(writtenExtPath),
      "local extension temp file cleaned up after turn"
    ).toBe(false);
  });

  it("runs ephemeral Claude Code and Codex CLI TextGenerators with structured output, abort/timeout, and secret-safe errors", async () => {
    const claudeBin = writeFakeCli(
      "fake-claude",
      `
const args = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  stdin += chunk;
}
if (stdin.includes("RETRY_OLD_CLI") && args.includes("--no-session-persistence")) {
  process.stderr.write("error: unknown option '--no-session-persistence'\\n");
  process.exit(1);
}
if (stdin.includes("FAIL_SECRET")) {
  process.stderr.write("Authorization: Bearer super-secret-claude-token\\n");
  process.exit(2);
}
if (stdin.includes("HANG")) {
  setInterval(() => undefined, 60_000);
  await new Promise(() => undefined);
}
const schemaIdx = args.indexOf("--json-schema");
if (schemaIdx !== -1) {
  const output = stdin.includes("BAD_SCHEMA")
    ? { wrong: true }
    : { answer: stdin.trim(), flags: args.includes("--tools") && args.includes("--strict-mcp-config") };
  process.stdout.write(JSON.stringify({
    result: JSON.stringify(output),
    structured_output: output,
    type: "result",
    usage: { input_tokens: 10, output_tokens: 4 }
  }));
} else {
  process.stdout.write(JSON.stringify({
    result: "claude:" + stdin.trim() + "|sys:" + (args[args.indexOf("--system-prompt") + 1] ?? ""),
    type: "result",
    usage: { input_tokens: 7, output_tokens: 3 }
  }));
}
`
    );

    const claudeGen = createClaudeCodeTextGenerator({
      binPath: claudeBin,
      modelId: "haiku",
      timeoutMs: 5000,
    });
    const plainClaude = await claudeGen.generate({
      prompt: "hello claude",
      system: "be concise",
    });
    expect(plainClaude.text, "Claude plain text").toBe(
      "claude:hello claude|sys:be concise"
    );
    expect(plainClaude.usage?.totalTokens, "Claude usage").toBe(10);

    await expect(
      claudeGen.generate({ prompt: "RETRY_OLD_CLI" }),
      "Claude fails closed instead of retrying without --no-session-persistence"
    ).rejects.toThrow(
      "Claude Code CLI does not support --no-session-persistence."
    );

    const structuredClaude = await claudeGen.generateObject({
      prompt: "structured",
      schema: z.object({ answer: z.string(), flags: z.boolean() }),
    });
    expect(structuredClaude.output, "Claude structured Zod output").toEqual({
      answer: "structured",
      flags: true,
    });

    const jsonSchemaClaude = await claudeGen.generateObject({
      prompt: "json-schema",
      schema: jsonSchema<{ answer: string; flags: boolean }>({
        properties: {
          answer: { type: "string" },
          flags: { type: "boolean" },
        },
        required: ["answer", "flags"],
        type: "object",
      }),
    });
    expect(
      jsonSchemaClaude.output,
      "Claude structured raw JSON schema output"
    ).toEqual({
      answer: "json-schema",
      flags: true,
    });

    await expect(
      claudeGen.generateObject({
        prompt: "BAD_SCHEMA",
        schema: z.object({ answer: z.string() }),
      }),
      "Claude rejects invalid structured output"
    ).rejects.toThrow(
      "Claude Code text generation returned invalid structured output."
    );

    const claudeSecretError = await claudeGen
      .generate({ prompt: "FAIL_SECRET" })
      .catch((error: Error) => error.message);
    expect(claudeSecretError, "Claude failure is secret-safe").toContain(
      "exit code 2"
    );
    expect(
      claudeSecretError,
      "Claude failure redacts stderr token"
    ).not.toContain("super-secret-claude-token");

    const shortTimeoutClaude = createClaudeCodeTextGenerator({
      binPath: claudeBin,
      timeoutMs: 80,
    });
    await expect(
      shortTimeoutClaude.generate({ prompt: "HANG" }),
      "Claude times out cleanly"
    ).rejects.toThrow("Claude Code text generation request timed out.");

    const codexBin = writeFakeCli(
      "fake-codex",
      `
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) {
  stdin += chunk;
}
if (stdin.includes("FAIL_SECRET")) {
  process.stderr.write("OPENAI_API_KEY=sk-live-secret-codex\\n");
  process.exit(3);
}
if (stdin.includes("HANG")) {
  setInterval(() => undefined, 60_000);
  await new Promise(() => undefined);
}
const outIdx = args.indexOf("--output-last-message");
const schemaIdx = args.indexOf("--output-schema");
const outPath = outIdx !== -1 ? args[outIdx + 1] : undefined;
const devConfig = args.find((arg, idx) => idx > 0 && args[idx - 1] === "--config" && arg.startsWith("developer_instructions=")) ?? null;
let payload = JSON.stringify({ devConfig, stdin });
if (schemaIdx !== -1) {
  const schema = JSON.parse(readFileSync(args[schemaIdx + 1], "utf8"));
  payload = JSON.stringify(
    stdin.includes("BAD_SCHEMA")
      ? { bad: 1 }
      : {
          devConfig,
          ephemeral: args.includes("--ephemeral"),
          hasFormatKey: JSON.stringify(schema).includes('"format"'),
          prompt: stdin.trim()
        }
  );
}
if (outPath) {
  writeFileSync(outPath, payload, "utf8");
} else {
  process.stdout.write(payload);
}
`
    );

    const codexGen = createCodexTextGenerator({
      binPath: codexBin,
      modelId: "gpt-5.5",
      timeoutMs: 5000,
    });
    const plainCodex = await codexGen.generate({
      prompt: "hello codex",
      system: 'system "rule"\nline 2\u007f',
    });
    expect(
      JSON.parse(plainCodex.text),
      "Codex passes system via developer_instructions and keeps stdin user-only"
    ).toEqual({
      devConfig: 'developer_instructions="system \\"rule\\"\\nline 2\\u007F"',
      stdin: "hello codex",
    });

    const noSystemCodex = await codexGen.generate({
      prompt: "plain only",
    });
    expect(
      JSON.parse(noSystemCodex.text),
      "Codex omits developer_instructions when system is undefined"
    ).toEqual({
      devConfig: null,
      stdin: "plain only",
    });

    const structuredCodex = await codexGen.generateObject({
      prompt: "https://example.com/codex",
      schema: jsonSchema<{
        devConfig: string | null;
        ephemeral: boolean;
        hasFormatKey: boolean;
        prompt: string;
      }>({
        properties: {
          devConfig: { type: ["string", "null"] },
          ephemeral: { type: "boolean" },
          hasFormatKey: { type: "boolean" },
          prompt: { format: "uri", type: "string" },
        },
        required: ["devConfig", "ephemeral", "hasFormatKey", "prompt"],
        type: "object",
      }),
      system: 'schema "rule"\nstrict',
    });
    expect(
      structuredCodex.output,
      "Codex structured output passes developer_instructions and strips unsupported schema keys"
    ).toEqual({
      devConfig: 'developer_instructions="schema \\"rule\\"\\nstrict"',
      ephemeral: true,
      hasFormatKey: false,
      prompt: "https://example.com/codex",
    });

    await expect(
      codexGen.generateObject({
        prompt: "BAD_SCHEMA",
        schema: z.object({ prompt: z.string() }),
      }),
      "Codex rejects invalid structured output"
    ).rejects.toThrow(
      "Codex text generation returned invalid structured output."
    );

    const codexSecretError = await codexGen
      .generate({ prompt: "FAIL_SECRET" })
      .catch((error: Error) => error.message);
    expect(codexSecretError, "Codex failure is secret-safe").toContain(
      "exit code 3"
    );
    expect(
      codexSecretError,
      "Codex failure redacts stderr secret"
    ).not.toContain("sk-live-secret-codex");

    const abortController = new AbortController();
    const abortedCodex = codexGen.generate({
      prompt: "HANG",
      signal: abortController.signal,
    });
    setTimeout(() => abortController.abort(new Error("caller aborted")), 40);
    await expect(abortedCodex, "Codex honors AbortSignal").rejects.toThrow(
      "caller aborted"
    );

    const hostCodexHome = await mkdtemp(join(tmpdir(), "foundry-codex-host-"));
    tempDirs.push(hostCodexHome);
    await writeFile(
      join(hostCodexHome, "auth.json"),
      '{"auth_mode":"chatgpt","tokens":{"access_token":"saved"}}',
      "utf8"
    );
    const codexExecMarker = join(hostCodexHome, "codex-exec-ran");
    const codexProbeEnvPath = join(hostCodexHome, "codex-probe-env.json");
    const codexAccountBin = writeFakeCli(
      "fake-codex-account",
      `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
if (process.argv[2] === "app-server") {
  writeFileSync(
    ${JSON.stringify(codexProbeEnvPath)},
    JSON.stringify({
      codexApiKey: process.env.CODEX_API_KEY ?? "",
      codexHome: process.env.CODEX_HOME ?? "",
      openaiApiKey: process.env.OPENAI_API_KEY ?? "",
    }),
    "utf8"
  );
  for await (const line of createInterface({ input: process.stdin })) {
    const req = JSON.parse(line);
    if (req.id === undefined) continue;
    if (req.method === "initialize") {
      console.log(JSON.stringify({ id: req.id, result: { userAgent: "codex/0.156.0" } }));
    } else if (req.method === "account/read") {
      const hasSub = existsSync(join(process.env.CODEX_HOME || "", "subscription-ok"));
      console.log(JSON.stringify({ id: req.id, result: { account: hasSub ? { type: "chatgpt" } : { type: "apiKey" } } }));
    } else {
      console.log(JSON.stringify({ id: req.id, result: {} }));
    }
  }
  process.exit(0);
}
writeFileSync(${JSON.stringify(codexExecMarker)}, "ran", "utf8");
const outIdx = process.argv.indexOf("--output-last-message");
const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : "";
const codexHome = process.env.CODEX_HOME || "";
const codexApiKey = process.env.CODEX_API_KEY || "";
const openaiApiKey = process.env.OPENAI_API_KEY || "";
const configToml = existsSync(join(codexHome, "config.toml"))
  ? readFileSync(join(codexHome, "config.toml"), "utf8")
  : "";
const payload = JSON.stringify({ codexApiKey, codexHome, configToml, openaiApiKey });
if (outPath) {
  writeFileSync(outPath, payload, "utf8");
} else {
  process.stdout.write(payload);
}
`
    );
    const subEnv = {
      CODEX_API_KEY: "sk-caller-codex-key",
      CODEX_HOME: hostCodexHome,
      OPENAI_API_KEY: "sk-caller-openai-key",
      PATH: process.env.PATH ?? "",
    };
    const subProvider = codexProvider({
      config: {
        available: true,
        binPath: codexAccountBin,
        subscription: true,
      },
      env: subEnv,
    });
    await expect(
      subProvider.textGenerator?.generate({ prompt: "hello" }),
      "subscription Codex TextGenerator refuses non-ChatGPT account before exec"
    ).rejects.toThrow("requires a signed-in ChatGPT subscription");
    expect(
      existsSync(codexExecMarker),
      "codex exec did not run when subscription check failed"
    ).toBe(false);

    await writeFile(join(hostCodexHome, "subscription-ok"), "", "utf8");
    const previousCodexHome = process.env.CODEX_HOME;
    const previousCodexKey = process.env.CODEX_API_KEY;
    const previousOpenaiKey = process.env.OPENAI_API_KEY;
    process.env.CODEX_HOME = hostCodexHome;
    process.env.CODEX_API_KEY = "sk-ambient-codex-key";
    process.env.OPENAI_API_KEY = "sk-ambient-openai-key";
    let subOk: { readonly text: string } | undefined;
    try {
      subOk = await subProvider.textGenerator?.generate({
        prompt: "hello",
      });
    } finally {
      if (previousCodexHome === undefined) {
        delete process.env.CODEX_HOME;
      } else {
        process.env.CODEX_HOME = previousCodexHome;
      }
      if (previousCodexKey === undefined) {
        delete process.env.CODEX_API_KEY;
      } else {
        process.env.CODEX_API_KEY = previousCodexKey;
      }
      if (previousOpenaiKey === undefined) {
        delete process.env.OPENAI_API_KEY;
      } else {
        process.env.OPENAI_API_KEY = previousOpenaiKey;
      }
    }
    expect(
      JSON.parse(readFileSync(codexProbeEnvPath, "utf8")),
      "subscription probe preserves CODEX_HOME and strips both API keys"
    ).toEqual({
      codexApiKey: "",
      codexHome: hostCodexHome,
      openaiApiKey: "",
    });
    expect(
      JSON.parse(subOk?.text ?? "{}"),
      "subscription Codex TextGenerator preserves CODEX_HOME and blanks both API keys"
    ).toMatchObject({
      codexApiKey: "",
      codexHome: hostCodexHome,
      openaiApiKey: "",
    });
    expect(
      [subEnv.CODEX_API_KEY, subEnv.OPENAI_API_KEY],
      "subscription Codex TextGenerator does not mutate caller env"
    ).toEqual(["sk-caller-codex-key", "sk-caller-openai-key"]);

    const apiKeyResult = JSON.parse(
      (
        await createCodexTextGenerator({
          binPath: codexAccountBin,
          env: {
            CODEX_HOME: hostCodexHome,
            OPENAI_API_KEY: "sk-isolated-key",
            PATH: process.env.PATH ?? "",
          },
        }).generate({ prompt: "hello" })
      ).text
    ) as {
      readonly codexApiKey: string;
      readonly codexHome: string;
      readonly configToml: string;
    };
    expect(
      apiKeyResult.codexApiKey,
      "API-key Codex TextGenerator forwards selected OPENAI_API_KEY as CODEX_API_KEY"
    ).toBe("sk-isolated-key");
    expect(
      apiKeyResult.codexHome,
      "API-key Codex TextGenerator isolates CODEX_HOME away from host login"
    ).not.toBe(hostCodexHome);
    expect(
      apiKeyResult.configToml,
      "API-key Codex TextGenerator writes ephemeral credentials store config"
    ).toContain('cli_auth_credentials_store = "ephemeral"');
    expect(
      readFileSync(join(hostCodexHome, "auth.json"), "utf8"),
      "host Codex auth.json remains untouched"
    ).toBe('{"auth_mode":"chatgpt","tokens":{"access_token":"saved"}}');
  });

  it("preserves explicit env, isolates concurrent MCP permits, redacts throwing permission errors, cleans up process trees, and releases late permits", async () => {
    const envBin = writeFakeCli(
      "fake-env-cli",
      `
const args = process.argv.slice(2);
const payload = JSON.stringify({
  hasHome: Boolean(process.env.HOME),
  hasPath: Boolean(process.env.PATH),
  marker: process.env.FOUNDRY_TEXT_GEN_ENV ?? "",
  settingSources: args.includes("--setting-sources") ? args[args.indexOf("--setting-sources") + 1] : null
});
const outIdx = args.indexOf("--output-last-message");
if (outIdx !== -1) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(args[outIdx + 1], payload, "utf8");
} else {
  process.stdout.write(JSON.stringify({ result: payload, type: "result" }));
}
`
    );
    const fullEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) {
        fullEnv[k] = v;
      }
    }
    fullEnv.FOUNDRY_TEXT_GEN_ENV = "present";

    const claudeEnvRes = JSON.parse(
      (
        await createClaudeCodeTextGenerator({
          binPath: envBin,
          env: fullEnv,
        }).generate({ prompt: "env" })
      ).text
    );
    expect(
      claudeEnvRes,
      "Claude text generator preserves full env and isolates settings"
    ).toEqual({
      hasHome: true,
      hasPath: true,
      marker: "present",
      settingSources: "",
    });

    const codexEnvRes = JSON.parse(
      (
        await createCodexTextGenerator({
          binPath: envBin,
          env: fullEnv,
        }).generate({ prompt: "env" })
      ).text
    );
    expect(
      codexEnvRes,
      "Codex text generator preserves full env"
    ).toMatchObject({
      hasHome: true,
      hasPath: true,
      marker: "present",
    });

    expect(
      sanitizeCodexOutputSchema({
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
        definitions: {
          title: {
            default: "fallback",
            format: "uri",
            type: "string",
          },
        },
        properties: {
          external: { $ref: "https://example.com/schema.json" },
          home: { $ref: "#/$defs/Address" },
          label: { $ref: "#/definitions/title" },
          literal: { const: { format: "json", title: "keep" } },
          mode: { enum: [{ format: "raw" }] },
          parent: { $ref: "#" },
          url: { format: "uri", type: "string" },
        },
        type: "object",
      }),
      "Codex schema sanitizer preserves $defs, definitions, local $ref, and const/enum literals while stripping unsupported keywords and external refs"
    ).toEqual({
      $defs: {
        Address: {
          additionalProperties: false,
          properties: {
            city: { type: "string" },
          },
          required: ["city"],
          type: "object",
        },
      },
      definitions: {
        title: {
          type: "string",
        },
      },
      properties: {
        external: {},
        home: { $ref: "#/$defs/Address" },
        label: { $ref: "#/definitions/title" },
        literal: { const: { format: "json", title: "keep" } },
        mode: { enum: [{ format: "raw" }] },
        parent: { $ref: "#" },
        url: { type: "string" },
      },
      type: "object",
    });

    const codexIsolationBin = writeFakeCli(
      "fake-codex-isolation",
      `
import { writeFileSync } from "node:fs";
const outIdx = process.argv.indexOf("--output-last-message");
const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : undefined;
const payload = JSON.stringify({
  args: process.argv.slice(2),
  codexHome: process.env.CODEX_HOME ?? "",
});
if (outPath) {
  writeFileSync(outPath, payload, "utf8");
} else {
  process.stdout.write(payload);
}
`
    );
    const standaloneIso = JSON.parse(
      (
        await createCodexTextGenerator({
          binPath: codexIsolationBin,
          env: { PATH: process.env.PATH ?? "" },
        }).generate({ prompt: "iso" })
      ).text
    ) as { readonly args: readonly string[] };
    expect(
      standaloneIso.args,
      "standalone Codex text generator passes --ignore-user-config to isolate ambient config.toml MCP servers"
    ).toContain("--ignore-user-config");
    const keyedIso = JSON.parse(
      (
        await createCodexTextGenerator({
          binPath: codexIsolationBin,
          env: {
            OPENAI_API_KEY: "sk-iso-key",
            PATH: process.env.PATH ?? "",
          },
        }).generate({ prompt: "iso-key" })
      ).text
    ) as { readonly args: readonly string[] };
    expect(
      keyedIso.args,
      "API-key Codex text generator passes both --ignore-user-config and ephemeral credentials store config"
    ).toEqual(
      expect.arrayContaining([
        "--ignore-user-config",
        'cli_auth_credentials_store="ephemeral"',
      ])
    );

    if (process.platform !== "win32") {
      const pidDir = await mkdtemp(join(tmpdir(), "foundry-pgroup-"));
      tempDirs.push(pidDir);
      const pidFile = join(pidDir, "grandchild.pid");
      const treeBin = writeFakeCli(
        "fake-tree-cli",
        (watchdog) => `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const grandSource = [
  "import { installTestChildWatchdog } from " + ${JSON.stringify(JSON.stringify(watchdog.watchdogUrl))} + ";",
  "installTestChildWatchdog(" + ${JSON.stringify(
    JSON.stringify({
      closedFile: watchdog.closedFile,
      exitOnParentChange: false,
      fixtureId: watchdog.fixtureId,
      ledgerFile: watchdog.ledgerFile,
      maxLifetimeMs: watchdog.maxLifetimeMs,
      ownerPid: watchdog.ownerPid,
      pollMs: watchdog.pollMs,
    })
  )} + ");",
  "setInterval(() => {}, 10000);",
].join("\\n");
const grand = spawn(process.execPath, ["--input-type=module", "-e", grandSource], { stdio: "ignore" });
writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid), "utf8");
setInterval(() => undefined, 60_000);
await new Promise(() => undefined);
`
      );
      const treeAbort = new AbortController();
      const treeRun = createClaudeCodeTextGenerator({
        binPath: treeBin,
        timeoutMs: 5000,
      }).generate({ prompt: "tree", signal: treeAbort.signal });
      await vi.waitFor(() => {
        expect(
          existsSync(pidFile) &&
            readFileSync(pidFile, "utf8").trim().length > 0,
          "grandchild pid written"
        ).toBe(true);
      });
      const grandchildPid = Number(readFileSync(pidFile, "utf8").trim());
      treeAbort.abort(new Error("cancel tree"));
      await expect(treeRun, "process-tree abort rejects").rejects.toThrow(
        "cancel tree"
      );
      await vi.waitFor(() => {
        let alive = true;
        try {
          process.kill(grandchildPid, 0);
        } catch {
          alive = false;
        }
        expect(alive, "grandchild process terminated with process group").toBe(
          false
        );
      });
    }

    const throwingServer = createMcpToolServer({
      agentId: "agent-secret",
      run: runOptions({
        permission: async () => {
          throw new Error("Authorization: Bearer top-secret-permission-leak");
        },
        tools: {
          probe: tool({
            execute: async () => "never",
            inputSchema: z.object({}),
          }),
        },
      }),
      serverName: "foundry",
    });
    const [secClientT, secServerT] = InMemoryTransport.createLinkedPair();
    await throwingServer.connect(secServerT);
    const secClient = new Client({ name: "sec", version: "1.0.0" });
    await secClient.connect(secClientT);
    const secReply = await secClient.callTool({
      arguments: {},
      name: "probe",
    });
    expect(secReply, "MCP sanitizes throwing permission errors").toEqual({
      content: [{ text: "Host tool failed", type: "text" }],
      isError: true,
    });
    expect(JSON.stringify(secReply)).not.toContain(
      "top-secret-permission-leak"
    );
    await secClient.close();
    await throwingServer.close();

    const abortA = new AbortController();
    const abortB = new AbortController();
    const startedB = Promise.withResolvers<void>();
    let releasedA = 0;
    let releasedB = 0;
    const executedInputs: string[] = [];
    let claudeSettings: Options | undefined;
    let claudeCloseStream: (() => void) | undefined;

    const concurrentDriver = createClaudeCodeDriver({
      agentId: "agent-concurrent",
      createQuery: ({ options }) => {
        claudeSettings = options;
        const fake = createFakeClaudeQuery();
        claudeCloseStream = () => fake.close();
        return fake.query;
      },
      cwd: "/workspace",
      modelId: "sonnet",
      spawnClaudeCodeProcess: () => {
        throw new Error("unused");
      },
    });

    const mutableApprovedB = { tag: "approved-B" };
    const concurrentTurn = await concurrentDriver.run(
      runOptions({
        permission: async (request) => {
          if (request.toolCallId === "call-A") {
            return {
              behavior: "allow",
              release: () => {
                releasedA += 1;
              },
              signal: abortA.signal,
              updatedInput: { tag: "approved-A" },
            };
          }
          return {
            behavior: "allow",
            release: () => {
              releasedB += 1;
            },
            signal: abortB.signal,
            updatedInput: mutableApprovedB,
          };
        },
        tools: {
          shared: tool({
            execute: async ({ tag }: { tag: string }, { abortSignal }) => {
              executedInputs.push(tag);
              if (tag === "approved-B") {
                startedB.resolve();
                await new Promise<void>((resolve, reject) => {
                  abortSignal?.addEventListener(
                    "abort",
                    () => reject(new Error("aborted-B")),
                    { once: true }
                  );
                  setTimeout(resolve, 60);
                });
              }
              return tag;
            },
            inputSchema: z.object({ tag: z.string() }),
          }),
        },
      })
    );
    const concurrentParts = collect(concurrentTurn);
    const preHook = claudeSettings?.hooks?.PreToolUse?.[0]?.hooks[0] as (
      ...args: unknown[]
    ) => Promise<unknown>;
    await preHook({
      mcp_server: { name: "foundry", source: "sdk" },
      tool_input: { tag: "raw-A" },
      tool_name: "mcp__foundry__shared",
      tool_use_id: "call-A",
    });
    await preHook({
      mcp_server: { name: "foundry", source: "sdk" },
      tool_input: { tag: "raw-B" },
      tool_name: "mcp__foundry__shared",
      tool_use_id: "call-B",
    });
    mutableApprovedB.tag = "mutated-after-approval";

    const sdkServer = (
      claudeSettings?.mcpServers?.foundry as { instance?: Server } | undefined
    )?.instance;
    expect(sdkServer, "Claude MCP server created").toBeDefined();
    const [mcpClientT, mcpServerT] = InMemoryTransport.createLinkedPair();
    await sdkServer?.connect(mcpServerT);
    const mcpClient = new Client({ name: "concurrent", version: "1.0.0" });
    await mcpClient.connect(mcpClientT);

    const callBPromise = mcpClient.callTool({
      _meta: { "claudecode/toolUseId": "call-B" },
      arguments: { tag: "raw-B" },
      name: "shared",
    });
    await startedB.promise;
    abortA.abort(new Error("revoke A only"));
    const callBResult = await callBPromise;
    expect(
      callBResult,
      "revoking A does not abort B and B gets approved-B"
    ).toEqual({
      content: [{ text: "approved-B", type: "text" }],
    });
    expect(releasedB, "permit B released after B completes").toBe(1);
    expect(releasedA, "permit A not prematurely released by B").toBe(0);
    const tamperedA = await mcpClient.callTool({
      _meta: { "claudecode/toolUseId": "call-A" },
      arguments: { tag: "tampered-A" },
      name: "shared",
    });
    expect(tamperedA, "tampered MCP input fails closed").toEqual({
      content: [
        {
          text: "MCP tool arguments did not match the authorized permit.",
          type: "text",
        },
      ],
      isError: true,
    });
    expect(releasedA, "tampered permit A released immediately").toBe(1);
    claudeCloseStream?.();
    await concurrentParts;
    expect(executedInputs, "only B ran; tampered A never executed").toEqual([
      "approved-B",
    ]);
    await mcpClient.close();

    const oldClaudeDir = await mkdtemp(join(tmpdir(), "foundry-old-claude-"));
    tempDirs.push(oldClaudeDir);
    const oldClaudeCountFile = join(oldClaudeDir, "old-claude-spawns.txt");
    const oldClaudeBin = writeFakeCli(
      "fake-old-claude",
      `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(oldClaudeCountFile)}, "1\\n");
if (process.argv.includes("--no-session-persistence")) {
  process.stderr.write("error: unknown option '--no-session-persistence'\\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify({ result: "persisted" }));
`
    );
    await expect(
      createClaudeCodeTextGenerator({
        binPath: oldClaudeBin,
        timeoutMs: 5000,
      }).generate({ prompt: "secret prompt" }),
      "Claude text generator fails closed without retrying without --no-session-persistence"
    ).rejects.toThrow(
      "Claude Code CLI does not support --no-session-persistence."
    );
    expect(
      readFileSync(oldClaudeCountFile, "utf8").trim().split("\n"),
      "old Claude CLI spawned only once"
    ).toHaveLength(1);

    const crashAfterDeferDriver = createClaudeCodeDriver({
      agentId: "agent-crash-defer",
      createQuery: ({ options }) =>
        createScriptedClaudeQuery(async () => {
          const pre = options?.hooks?.PreToolUse?.[0]?.hooks[0] as (
            ...args: unknown[]
          ) => Promise<unknown>;
          await pre({
            tool_input: { command: "ls" },
            tool_name: "Bash",
            tool_use_id: "defer-then-crash",
          });
          throw new Error("upstream 500 crash");
        }).query,
      cwd: "/workspace",
      modelId: "sonnet",
      spawnClaudeCodeProcess: () => {
        throw new Error("unused");
      },
    });
    const crashParts = await collect(
      await crashAfterDeferDriver.run(
        runOptions({
          permission: async () => ({
            behavior: "deny",
            deferred: true,
            interrupt: true,
            message: "Deferred",
          }),
        })
      )
    );
    expect(
      crashParts,
      "non-interrupt crash after deferred approval is not swallowed"
    ).toContainEqual(expect.objectContaining({ type: "error" }));

    const lateCodexChild = new FakeAppServer();
    const lateCodexPerm = Promise.withResolvers<HarnessPermissionResult>();
    let lateCodexReleased = 0;
    const lateCodexDriver = createCodexDriver({
      agentId: "agent-late",
      binPath: "/opt/codex",
      cwd: "/workspace",
      modelId: "gpt-5.5",
      spawn: async () => lateCodexChild,
    });
    const lateCodexStream = await lateCodexDriver.run(
      runOptions({
        permission: () => lateCodexPerm.promise,
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 5,
          mode: "attended",
          unresolved: "ask",
        },
      })
    );
    const lateCodexParts = collect(lateCodexStream);
    lateCodexChild.send({
      id: "late-rpc",
      method: "item/commandExecution/requestApproval",
      params: { command: "echo hi", itemId: "cmd-late" },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await lateCodexDriver.close?.();
    await lateCodexParts;
    lateCodexPerm.resolve({
      behavior: "allow",
      release: () => {
        lateCodexReleased += 1;
      },
    });
    await vi.waitFor(() =>
      expect(lateCodexReleased, "late Codex permit released immediately").toBe(
        1
      )
    );

    const unconsumedPiChild = new FakePi();
    let unconsumedExtPath = "";
    const piWriter = createLocalPiExtensionWriter();
    const unconsumedPiDriver = createPiDriver({
      agentId: "agent-unconsumed",
      binPath: "/opt/pi",
      cwd: "/workspace",
      modelId: "anthropic/test",
      spawn: async () => unconsumedPiChild,
      writeExtension: async (source) => {
        const handle = await piWriter(source);
        unconsumedExtPath = handle.path;
        return handle;
      },
    });
    await unconsumedPiDriver.run(
      runOptions({
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 5,
          mode: "attended",
          unresolved: "ask",
        },
      })
    );
    expect(existsSync(unconsumedExtPath), "Pi extension written").toBe(true);
    await unconsumedPiDriver.close?.();
    expect(
      existsSync(unconsumedExtPath),
      "Pi close() cleans up extension even when stream was never consumed"
    ).toBe(false);

    const slowExtWrite = Promise.withResolvers<void>();
    let midCloseCleaned = 0;
    let piWriteCount = 0;
    const secondPiChild = new FakePi();
    const racePiDriver = createPiDriver({
      agentId: "agent-pi-race",
      binPath: "/opt/pi",
      cwd: "/workspace",
      modelId: "anthropic/test",
      spawn: async () => secondPiChild,
      writeExtension: async () => {
        piWriteCount += 1;
        if (piWriteCount === 1) {
          await slowExtWrite.promise;
          return {
            cleanup: () => {
              midCloseCleaned += 1;
            },
            path: "/tmp/late-pi-ext.mjs",
          };
        }
        return "/tmp/second-pi-ext.mjs";
      },
    });
    const firstRaceTurn = racePiDriver.run(runOptions());
    await racePiDriver.close?.();
    const secondRaceTurn = await racePiDriver.run(runOptions());
    slowExtWrite.resolve();
    await expect(firstRaceTurn).rejects.toThrow();
    expect(
      midCloseCleaned,
      "late Pi extension handle cleaned up even when close() ran mid-prep"
    ).toBe(1);
    await expect(
      racePiDriver.steer?.("keep active"),
      "failed prior Pi turn does not untrack successor turn"
    ).resolves.toBeUndefined();
    secondPiChild.send({ aborted: false, type: "agent_settled" });
    await collect(secondRaceTurn);

    const writeDeniedCodexChild = new FakeAppServer();
    const writeDeniedEvents: HarnessToolEvent[] = [];
    const writeDeniedPermission = vi.fn(
      async (): Promise<HarnessPermissionResult> => ({ behavior: "allow" })
    );
    const writeDeniedDriver = createCodexDriver({
      agentId: "agent-write-denied",
      binPath: "/opt/codex",
      cwd: "/workspace",
      modelId: "gpt-5.5",
      spawn: async () => writeDeniedCodexChild,
    });
    const writeDeniedStream = await writeDeniedDriver.run(
      runOptions({
        onToolEvent: async (event) => {
          writeDeniedEvents.push(event);
        },
        permission: writeDeniedPermission,
        profile: {
          allowedTools: ["Edit"],
          disallowedTools: ["Write"],
          maxSteps: 5,
          mode: "attended",
          unresolved: "ask",
        },
      })
    );
    const writeDeniedParts = collect(writeDeniedStream);
    writeDeniedCodexChild.send({
      id: "fc-denied",
      method: "item/fileChange/requestApproval",
      params: { itemId: "fc-1", path: "README.md" },
    });
    await vi.waitFor(() =>
      expect(
        writeDeniedCodexChild.messages.find(
          (message) => message.id === "fc-denied"
        )
      ).toEqual({
        id: "fc-denied",
        result: { decision: "decline" },
      })
    );
    writeDeniedCodexChild.send({
      method: "turn/completed",
      params: { turn: { id: "turn-1", status: "completed" } },
    });
    await writeDeniedParts;
    expect(
      writeDeniedPermission,
      "disallowedTools Write declines fileChange without calling run.permission"
    ).not.toHaveBeenCalled();
    expect(
      writeDeniedEvents,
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
});
