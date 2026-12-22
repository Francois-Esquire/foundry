import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type {
  HarnessPermissionResult,
  HarnessToolEvent,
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
import { collect, FakeAppServer, runOptions } from "./helpers/fake-app-server";
import {
  claudeAsk,
  claudeHook,
  createFakeClaudeQuery,
  createScriptedClaudeDriver,
} from "./helpers/fake-claude-query";
import {
  createManagedCliScript,
  type ManagedCliScript,
  type ManagedCliWatchdog,
} from "./helpers/fake-cli";
import { FakePi } from "./helpers/fake-pi";

const tempDirs: string[] = [];
const managedScripts: ManagedCliScript[] = [];

const ATTENDED_PROFILE = {
  allowedTools: [],
  disallowedTools: [],
  maxSteps: 5,
  mode: "attended",
  unresolved: "ask",
} as const;

afterEach(async () => {
  vi.unstubAllEnvs();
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

async function openClaudeMcpTurn(
  runPatch: Parameters<typeof runOptions>[0],
  handlers: { readonly interrupt?: () => Promise<void> } = {}
) {
  let settings: Options | undefined;
  let closeQuery: (() => void) | undefined;
  const driver = createClaudeCodeDriver({
    agentId: "agent-mcp",
    createQuery: ({ options }) => {
      settings = options;
      const fake = createFakeClaudeQuery(handlers);
      closeQuery = () => fake.close();
      return fake.query;
    },
    cwd: "/workspace",
    modelId: "sonnet",
    spawnClaudeCodeProcess: () => {
      throw new Error("unused");
    },
  });
  const parts = collect(await driver.run(runOptions(runPatch)));
  const sdkServer = (
    settings?.mcpServers?.foundry as { instance?: Server } | undefined
  )?.instance;
  expect(sdkServer, "Claude MCP server attached").toBeDefined();
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await sdkServer?.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      closeQuery?.();
      await parts;
      await client.close();
      await driver.close?.();
    },
    parts,
    settings,
  };
}

describe("control plane runtime, MCP tool server, permits, and CLI text generators", () => {
  it("bridges Zod and raw JSON Schema tools over MCP with authorization, permit abort, deferred interrupt, and redacted errors", async () => {
    const toolEvents: HarnessToolEvent[] = [];
    const permitAbort = new AbortController();
    let interrupted = 0;
    let released = 0;
    let sawAbort = false;
    const entered = Promise.withResolvers<void>();
    const blockedExec = vi.fn(async () => "never");

    const session = await openClaudeMcpTurn(
      {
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
          if (request.toolName === "secret_boom") {
            throw new Error("Authorization: Bearer top-secret-permission-leak");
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
          secret_boom: tool({
            execute: async () => "never",
            inputSchema: z.object({}),
          }),
          zod_greet: tool({
            description: "Zod greeting tool",
            execute: async ({ name }: { name: string }) => `Hello, ${name}`,
            inputSchema: z.object({ name: z.string() }),
          }),
        },
      },
      {
        interrupt: async () => {
          interrupted += 1;
        },
      }
    );

    const listed = await session.client.listTools();
    expect(
      listed.tools.map(({ description, inputSchema, name }) => ({
        description,
        name,
        type: inputSchema.type,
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
      { description: undefined, name: "secret_boom", type: "object" },
      { description: "Zod greeting tool", name: "zod_greet", type: "object" },
    ]);

    expect(
      await session.client.callTool({
        arguments: { name: "Ada" },
        name: "zod_greet",
      }),
      "Zod tool executes"
    ).toEqual({ content: [{ text: "Hello, Ada", type: "text" }] });

    expect(
      await session.client.callTool({
        arguments: { count: 21 },
        name: "json_echo",
      }),
      "raw JSON Schema tool executes"
    ).toEqual({ content: [{ text: '{"doubled":42}', type: "text" }] });

    expect(
      await session.client.callTool({
        arguments: { count: "wrong" },
        name: "json_echo",
      }),
      "invalid JSON Schema input fails cleanly"
    ).toEqual({
      content: [{ text: "Host tool failed", type: "text" }],
      isError: true,
    });

    expect(
      await session.client.callTool({
        arguments: { target: "prod" },
        name: "json_denied",
      }),
      "denied tool returns error without running"
    ).toEqual({
      content: [{ text: "Policy denied json tool", type: "text" }],
      isError: true,
    });
    expect(blockedExec, "denied tool never executed").not.toHaveBeenCalled();

    const secretReply = await session.client.callTool({
      arguments: {},
      name: "secret_boom",
    });
    expect(secretReply, "MCP sanitizes throwing permission errors").toEqual({
      content: [{ text: "Host tool failed", type: "text" }],
      isError: true,
    });
    expect(JSON.stringify(secretReply)).not.toContain(
      "top-secret-permission-leak"
    );

    expect(
      await session.client.callTool({ arguments: {}, name: "defer_me" }),
      "deferred tool returns error and interrupts turn"
    ).toEqual({
      content: [{ text: "Needs human approval", type: "text" }],
      isError: true,
    });
    expect(interrupted, "deferred callback triggered interrupt").toBe(1);
    expect(
      toolEvents.filter(
        (event) => event.toolName === "defer_me" && event.outcome === "denied"
      ),
      "deferred tool does not emit denied event"
    ).toEqual([]);

    const abortCall = session.client.callTool({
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
    await session.close();
  });

  it("isolates concurrent MCP permits, snapshots updatedInput, and rejects tampered arguments", async () => {
    const abortA = new AbortController();
    const abortB = new AbortController();
    const startedB = Promise.withResolvers<void>();
    let releasedA = 0;
    let releasedB = 0;
    const executedInputs: string[] = [];
    const mutableApprovedB = { tag: "approved-B" };

    const session = await openClaudeMcpTurn({
      permission: async (request) =>
        request.toolCallId === "call-A"
          ? {
              behavior: "allow",
              release: () => {
                releasedA += 1;
              },
              signal: abortA.signal,
              updatedInput: { tag: "approved-A" },
            }
          : {
              behavior: "allow",
              release: () => {
                releasedB += 1;
              },
              signal: abortB.signal,
              updatedInput: mutableApprovedB,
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
    });

    for (const [id, tag] of [
      ["call-A", "raw-A"],
      ["call-B", "raw-B"],
    ] as const) {
      await claudeHook(session.settings, "PreToolUse", {
        mcp_server: { name: "foundry", source: "sdk" },
        tool_input: { tag },
        tool_name: "mcp__foundry__shared",
        tool_use_id: id,
      });
    }
    mutableApprovedB.tag = "mutated-after-approval";

    const callBPromise = session.client.callTool({
      _meta: { "claudecode/toolUseId": "call-B" },
      arguments: { tag: "raw-B" },
      name: "shared",
    });
    await startedB.promise;
    abortA.abort(new Error("revoke A only"));
    expect(
      await callBPromise,
      "revoking A does not abort B and B gets approved-B"
    ).toEqual({ content: [{ text: "approved-B", type: "text" }] });
    expect([releasedB, releasedA], "only B released").toEqual([1, 0]);

    expect(
      await session.client.callTool({
        _meta: { "claudecode/toolUseId": "call-A" },
        arguments: { tag: "tampered-A" },
        name: "shared",
      }),
      "tampered MCP input fails closed"
    ).toEqual({
      content: [
        {
          text: "MCP tool arguments did not match the authorized permit.",
          type: "text",
        },
      ],
      isError: true,
    });
    expect(releasedA, "tampered permit A released immediately").toBe(1);
    await session.close();
    expect(executedInputs, "only B ran; tampered A never executed").toEqual([
      "approved-B",
    ]);
  });

  it("enforces native live Permit aborts, deferred interrupts, and late permit release across Codex, Claude Code, and Pi", async () => {
    const codexChild = new FakeAppServer();
    const codexDriver = createCodexDriver({
      agentId: "agent-permit",
      binPath: "/opt/codex",
      cwd: "/workspace",
      modelId: "gpt-5.5",
      spawn: async () => codexChild,
    });
    const codexAbort = new AbortController();
    let codexReleased = 0;
    const codexParts = collect(
      await codexDriver.run(
        runOptions({
          permission: async () => ({
            behavior: "allow",
            release: () => {
              codexReleased += 1;
            },
            signal: codexAbort.signal,
          }),
          profile: ATTENDED_PROFILE,
        })
      )
    );
    codexChild.send({
      id: "rpc-cmd-1",
      method: "item/commandExecution/requestApproval",
      params: { command: "sleep 30", itemId: "cmd-live" },
    });
    await vi.waitFor(() =>
      expect(
        codexChild.messages.find(
          (msg) => msg.id === "rpc-cmd-1" && !("method" in msg)
        ),
        "Codex accepted command approval"
      ).toMatchObject({ result: { decision: "accept" } })
    );
    expect(codexReleased, "Codex holds live permit until abort").toBe(0);
    codexAbort.abort(new Error("guardrail tripped"));
    await vi.waitFor(() =>
      expect(
        codexChild.messages.filter((msg) => msg.method === "turn/interrupt"),
        "Codex permit abort triggers turn/interrupt"
      ).toHaveLength(1)
    );
    expect(codexReleased, "Codex releases permit on abort").toBe(1);
    codexChild.send({
      method: "turn/completed",
      params: {
        threadId: "thread-1",
        turn: { id: "turn-1", status: "completed" },
      },
    });
    await codexParts;
    await codexDriver.close?.();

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
    const lateCodexParts = collect(
      await lateCodexDriver.run(
        runOptions({
          permission: () => lateCodexPerm.promise,
          profile: ATTENDED_PROFILE,
        })
      )
    );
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

    let claudeInterrupted = 0;
    let claudeReleased = 0;
    const claudeAbort = new AbortController();
    const claudeEvents: HarnessToolEvent[] = [];
    const claudeReplies: unknown[] = [];
    const { driver: claudeDriver } = createScriptedClaudeDriver(
      async (settings) => {
        await claudeHook(settings, "PreToolUse", {
          tool_input: { command: "sleep 10" },
          tool_name: "Bash",
          tool_use_id: "bash-live",
        });
        claudeAbort.abort(new Error("revoked"));
        claudeReplies.push(
          await claudeHook(settings, "PreToolUse", {
            tool_input: { command: "npm publish" },
            tool_name: "Bash",
            tool_use_id: "bash-defer",
          }),
          await claudeAsk(
            settings,
            "Write",
            { path: "a.txt" },
            { requestId: "r-defer", toolUseID: "write-defer" }
          )
        );
        throw new Error("interrupted after defer");
      },
      { agentId: "agent-claude-permit" },
      {
        interrupt: async () => {
          claudeInterrupted += 1;
        },
        stopTask: async () => undefined,
      }
    );
    const claudeParts = await collect(
      await claudeDriver.run(
        runOptions({
          onToolEvent: async (event) => {
            claudeEvents.push(event);
          },
          permission: async (request) =>
            request.toolCallId === "bash-live"
              ? {
                  behavior: "allow",
                  release: () => {
                    claudeReleased += 1;
                  },
                  signal: claudeAbort.signal,
                }
              : {
                  behavior: "deny",
                  deferred: true,
                  interrupt: true,
                  message: "Deferred for approval",
                },
        })
      )
    );
    expect(
      [claudeInterrupted, claudeReleased],
      "Claude built-in permit abort"
    ).toEqual([1, 1]);
    expect(claudeReplies, "Claude deferred interrupt replies").toEqual([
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
      claudeEvents.filter((event) => event.outcome === "denied"),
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
    const piAbort = new AbortController();
    let piReleased = 0;
    const piParts = collect(
      await piDriver.run(
        runOptions({
          permission: async () => ({
            behavior: "allow",
            release: () => {
              piReleased += 1;
            },
            signal: piAbort.signal,
          }),
          profile: { ...ATTENDED_PROFILE, runtimeMode: "auto-accept-edits" },
        })
      )
    );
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
    piAbort.abort(new Error("guardrail tripped"));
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

  it("cleans up Pi extensions on unconsumed streams and mid-prep close races", async () => {
    const unconsumedChild = new FakePi();
    let unconsumedExtPath = "";
    const piWriter = createLocalPiExtensionWriter();
    const unconsumedDriver = createPiDriver({
      agentId: "agent-unconsumed",
      binPath: "/opt/pi",
      cwd: "/workspace",
      modelId: "anthropic/test",
      spawn: async () => unconsumedChild,
      writeExtension: async (source) => {
        const handle = await piWriter(source);
        unconsumedExtPath = handle.path;
        return handle;
      },
    });
    await unconsumedDriver.run(runOptions({ profile: ATTENDED_PROFILE }));
    expect(existsSync(unconsumedExtPath), "Pi extension written").toBe(true);
    await unconsumedDriver.close?.();
    expect(
      existsSync(unconsumedExtPath),
      "Pi close() cleans up extension even when stream was never consumed"
    ).toBe(false);

    const slowExtWrite = Promise.withResolvers<void>();
    let midCloseCleaned = 0;
    let piWriteCount = 0;
    const secondPiChild = new FakePi();
    const raceDriver = createPiDriver({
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
    const firstRaceTurn = raceDriver.run(runOptions());
    await raceDriver.close?.();
    const secondRaceTurn = await raceDriver.run(runOptions());
    slowExtWrite.resolve();
    await expect(firstRaceTurn).rejects.toThrow();
    expect(
      midCloseCleaned,
      "late Pi extension handle cleaned up even when close() ran mid-prep"
    ).toBe(1);
    await expect(
      raceDriver.steer?.("keep active"),
      "failed prior Pi turn does not untrack successor turn"
    ).resolves.toBeUndefined();
    secondPiChild.send({ aborted: false, type: "agent_settled" });
    await collect(secondRaceTurn);
  });

  it("runs ephemeral Claude Code and Codex CLI TextGenerators with env/config isolation, structured output, abort/timeout, and process-tree cleanup", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "foundry-tg-"));
    tempDirs.push(workDir);
    const oldClaudeSpawnsFile = join(workDir, "old-claude-spawns.txt");

    const claudeBin = writeFakeCli(
      "fake-claude",
      `
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdin += chunk;
if (stdin.includes("RETRY_OLD_CLI")) {
  appendFileSync(${JSON.stringify(oldClaudeSpawnsFile)}, "1\\n");
  if (args.includes("--no-session-persistence")) {
    process.stderr.write("error: unknown option '--no-session-persistence'\\n");
    process.exit(1);
  }
}
if (stdin.includes("FAIL_SECRET")) {
  process.stderr.write("Authorization: Bearer super-secret-claude-token\\n");
  process.exit(2);
}
if (stdin.includes("HANG")) {
  setInterval(() => undefined, 60_000);
  await new Promise(() => undefined);
}
if (stdin.trim() === "ENV_CHECK") {
  const payload = JSON.stringify({
    hasHome: Boolean(process.env.HOME),
    hasPath: Boolean(process.env.PATH),
    marker: process.env.FOUNDRY_TEXT_GEN_ENV ?? "",
    settingSources: args.includes("--setting-sources") ? args[args.indexOf("--setting-sources") + 1] : null,
  });
  process.stdout.write(JSON.stringify({ result: payload, type: "result" }));
  process.exit(0);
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
    usage: { input_tokens: 10, output_tokens: 4 },
  }));
} else {
  process.stdout.write(JSON.stringify({
    result: "claude:" + stdin.trim() + "|sys:" + (args[args.indexOf("--system-prompt") + 1] ?? ""),
    type: "result",
    usage: { input_tokens: 7, output_tokens: 3 },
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
    expect(
      [plainClaude.text, plainClaude.usage?.totalTokens],
      "Claude plain text and usage"
    ).toEqual(["claude:hello claude|sys:be concise", 10]);

    await expect(
      claudeGen.generate({ prompt: "RETRY_OLD_CLI" }),
      "Claude fails closed instead of retrying without --no-session-persistence"
    ).rejects.toThrow(
      "Claude Code CLI does not support --no-session-persistence."
    );
    expect(
      readFileSync(oldClaudeSpawnsFile, "utf8").trim().split("\n"),
      "old Claude CLI spawned only once"
    ).toHaveLength(1);

    const fullEnv: Record<string, string> = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined
        )
      ),
      FOUNDRY_TEXT_GEN_ENV: "present",
    };
    expect(
      JSON.parse(
        (
          await createClaudeCodeTextGenerator({
            binPath: claudeBin,
            env: fullEnv,
          }).generate({ prompt: "ENV_CHECK" })
        ).text
      ),
      "Claude text generator preserves full env and isolates settings"
    ).toEqual({
      hasHome: true,
      hasPath: true,
      marker: "present",
      settingSources: "",
    });

    expect(
      (
        await claudeGen.generateObject({
          prompt: "structured",
          schema: z.object({ answer: z.string(), flags: z.boolean() }),
        })
      ).output,
      "Claude structured Zod output"
    ).toEqual({ answer: "structured", flags: true });

    expect(
      (
        await claudeGen.generateObject({
          prompt: "json-schema",
          schema: jsonSchema<{ answer: string; flags: boolean }>({
            properties: {
              answer: { type: "string" },
              flags: { type: "boolean" },
            },
            required: ["answer", "flags"],
            type: "object",
          }),
        })
      ).output,
      "Claude structured raw JSON schema output"
    ).toEqual({ answer: "json-schema", flags: true });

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
    expect(claudeSecretError, "Claude failure includes exit code").toContain(
      "exit code 2"
    );
    expect(
      claudeSecretError,
      "Claude failure redacts stderr token"
    ).not.toContain("super-secret-claude-token");

    await expect(
      createClaudeCodeTextGenerator({
        binPath: claudeBin,
        timeoutMs: 80,
      }).generate({ prompt: "HANG" }),
      "Claude times out cleanly"
    ).rejects.toThrow("Claude Code text generation request timed out.");

    if (process.platform !== "win32") {
      const pidFile = join(workDir, "grandchild.pid");
      const treeBin = writeFakeCli("fake-tree-cli", (watchdog) => {
        const grandSource = `import { installTestChildWatchdog } from ${JSON.stringify(watchdog.watchdogUrl)};\ninstallTestChildWatchdog(${JSON.stringify(
          {
            closedFile: watchdog.closedFile,
            exitOnParentChange: false,
            fixtureId: watchdog.fixtureId,
            ledgerFile: watchdog.ledgerFile,
            maxLifetimeMs: watchdog.maxLifetimeMs,
            ownerPid: watchdog.ownerPid,
            pollMs: watchdog.pollMs,
          }
        )});\nsetInterval(() => {}, 10000);`;
        return `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const grand = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(grandSource)}], { stdio: "ignore" });
writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid), "utf8");
setInterval(() => undefined, 60_000);
await new Promise(() => undefined);
`;
      });
      const treeAbort = new AbortController();
      const treeRun = createClaudeCodeTextGenerator({
        binPath: treeBin,
        timeoutMs: 5000,
      }).generate({ prompt: "tree", signal: treeAbort.signal });
      await vi.waitFor(() => {
        expect(
          existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0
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

    const codexBin = writeFakeCli(
      "fake-codex",
      `
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
let stdin = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) stdin += chunk;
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
let payload = JSON.stringify({
  args,
  devConfig,
  hasHome: Boolean(process.env.HOME),
  hasPath: Boolean(process.env.PATH),
  marker: process.env.FOUNDRY_TEXT_GEN_ENV ?? "",
  stdin,
});
if (schemaIdx !== -1) {
  const schema = JSON.parse(readFileSync(args[schemaIdx + 1], "utf8"));
  payload = JSON.stringify(
    stdin.includes("BAD_SCHEMA")
      ? { bad: 1 }
      : {
          devConfig,
          ephemeral: args.includes("--ephemeral"),
          hasFormatKey: JSON.stringify(schema).includes('"format"'),
          prompt: stdin.trim(),
        }
  );
}
if (outPath) writeFileSync(outPath, payload, "utf8");
else process.stdout.write(payload);
`
    );

    const codexGen = createCodexTextGenerator({
      binPath: codexBin,
      modelId: "gpt-5.5",
      timeoutMs: 5000,
    });
    expect(
      JSON.parse(
        (
          await codexGen.generate({
            prompt: "hello codex",
            system: 'system "rule"\nline 2\u007f',
          })
        ).text
      ),
      "Codex passes system via developer_instructions and keeps stdin user-only"
    ).toMatchObject({
      devConfig: 'developer_instructions="system \\"rule\\"\\nline 2\\u007F"',
      stdin: "hello codex",
    });

    const plainCodex = JSON.parse(
      (
        await createCodexTextGenerator({
          binPath: codexBin,
          env: fullEnv,
        }).generate({ prompt: "plain only" })
      ).text
    ) as {
      readonly args: readonly string[];
      readonly devConfig: string | null;
      readonly hasHome: boolean;
      readonly hasPath: boolean;
      readonly marker: string;
      readonly stdin: string;
    };
    expect(
      plainCodex,
      "Codex preserves full env, omits developer_instructions when unset, and passes --ignore-user-config"
    ).toMatchObject({
      devConfig: null,
      hasHome: true,
      hasPath: true,
      marker: "present",
      stdin: "plain only",
    });
    expect(plainCodex.args).toContain("--ignore-user-config");

    expect(
      (
        await codexGen.generateObject({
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
        })
      ).output,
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
    expect(codexSecretError, "Codex failure includes exit code").toContain(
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
  writeFileSync(${JSON.stringify(codexProbeEnvPath)}, JSON.stringify({
    codexApiKey: process.env.CODEX_API_KEY ?? "",
    codexHome: process.env.CODEX_HOME ?? "",
    openaiApiKey: process.env.OPENAI_API_KEY ?? "",
  }), "utf8");
  for await (const line of createInterface({ input: process.stdin })) {
    const req = JSON.parse(line);
    if (req.id === undefined) continue;
    if (req.method === "initialize") console.log(JSON.stringify({ id: req.id, result: { userAgent: "codex/0.156.0" } }));
    else if (req.method === "account/read") {
      const hasSub = existsSync(join(process.env.CODEX_HOME || "", "subscription-ok"));
      console.log(JSON.stringify({ id: req.id, result: { account: hasSub ? { type: "chatgpt" } : { type: "apiKey" } } }));
    } else console.log(JSON.stringify({ id: req.id, result: {} }));
  }
  process.exit(0);
}
writeFileSync(${JSON.stringify(codexExecMarker)}, "ran", "utf8");
const outIdx = process.argv.indexOf("--output-last-message");
const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : "";
const codexHome = process.env.CODEX_HOME || "";
const configToml = existsSync(join(codexHome, "config.toml")) ? readFileSync(join(codexHome, "config.toml"), "utf8") : "";
const payload = JSON.stringify({
  args: process.argv.slice(2),
  codexApiKey: process.env.CODEX_API_KEY || "",
  codexHome,
  configToml,
  openaiApiKey: process.env.OPENAI_API_KEY || "",
});
if (outPath) writeFileSync(outPath, payload, "utf8");
else process.stdout.write(payload);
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
    vi.stubEnv("CODEX_HOME", hostCodexHome);
    vi.stubEnv("CODEX_API_KEY", "sk-ambient-codex-key");
    vi.stubEnv("OPENAI_API_KEY", "sk-ambient-openai-key");
    const subOk = await subProvider.textGenerator?.generate({
      prompt: "hello",
    });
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
      readonly args: readonly string[];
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
      apiKeyResult.args,
      "API-key Codex TextGenerator passes --ignore-user-config and ephemeral config"
    ).toEqual(
      expect.arrayContaining([
        "--ignore-user-config",
        'cli_auth_credentials_store="ephemeral"',
      ])
    );
    expect(
      readFileSync(join(hostCodexHome, "auth.json"), "utf8"),
      "host Codex auth.json remains untouched"
    ).toBe('{"auth_mode":"chatgpt","tokens":{"access_token":"saved"}}');
  }, 30_000);
});
