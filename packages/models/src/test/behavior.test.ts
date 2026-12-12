import { spawn } from "node:child_process";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessPermissionRequest } from "@foundry/core/agents";
import { Models, ModelsEventEmitter } from "@foundry/models";
import { createAcpDriver } from "@foundry/models/drivers/acp";
import { createClaudeCodeDriver } from "@foundry/models/providers/claude-code";
import { createCodexDriver } from "@foundry/models/providers/codex";
import { createPiDriver } from "@foundry/models/providers/pi";
import { describe, expect, it, vi } from "vitest";
import {
  CliLineChannel,
  type CliLineChannelCloseReason,
  type CliProcess,
  drainDeliveryOnExit,
} from "../providers/harness/cli-process";
import { nodeCliProcess } from "../providers/harness/node-cli-process";
import { FakeAcpPeer } from "./helpers/fake-acp";
import { collect, FakeAppServer, runOptions } from "./helpers/fake-app-server";
import { createScriptedClaudeQuery } from "./helpers/fake-claude-query";
import { ManagedProcessScope } from "./helpers/fake-cli";
import { FakePi } from "./helpers/fake-pi";
import { fakeProvider } from "./helpers/fake-provider";
import { createTestQuestionTool } from "./helpers/question-tool";

const PROFILE = {
  allowedTools: [],
  disallowedTools: [],
  maxSteps: 4,
  mode: "attended",
  unresolved: "ask",
} as const;

function claudeDriver(exercise: (settings: Options) => Promise<void>) {
  return createClaudeCodeDriver({
    agentId: "agent-1",
    createQuery: ({ options }) =>
      createScriptedClaudeQuery(() => exercise(options ?? {})).query,
    cwd: "/workspace",
    modelId: "sonnet",
    spawnClaudeCodeProcess: () => {
      throw new Error("unused");
    },
  });
}

const preToolUse = (settings: Options, data: Record<string, unknown>) =>
  (
    (settings.hooks?.PreToolUse?.[0]?.hooks[0] ?? unregistered) as (
      data: unknown
    ) => unknown
  )(data);

const unregistered = () => Promise.reject(new Error("hook not registered"));

describe("the registry", () => {
  it("keeps EventEmitter semantics on its event emitter", () => {
    const emitter = new ModelsEventEmitter();
    const seen: string[] = [];
    let receiver: unknown;
    const repeated = function (this: unknown, value: string) {
      receiver = this;
      seen.push(value);
    };
    emitter.addListener("tick", repeated).on("tick", repeated);
    let nested = 0;
    emitter.once("tick", () => {
      nested += 1;
      if (nested === 1) {
        emitter.emit("tick", "nested");
      }
    });
    expect(emitter.emit("tick", "first")).toBe(true);
    expect([receiver, nested, emitter.listenerCount("tick")]).toEqual([
      emitter,
      1,
      2,
    ]);
    expect(seen).toEqual(["first", "first", "nested", "nested"]);
    emitter.removeListener("tick", repeated);
    emitter.off("tick", repeated);
    expect(emitter.emit("tick", "none")).toBe(false);
    emitter.on("a", () => undefined).on("b", () => undefined);
    emitter.removeAllListeners("a");
    expect([emitter.listenerCount("a"), emitter.listenerCount("b")]).toEqual([
      0, 1,
    ]);
    emitter.removeAllListeners();
    const boom = new Error("unhandled");
    expect(() => emitter.emit("error", boom)).toThrow(boom);
  });

  it("keeps a held provider that left and came back, and disposes it once", async () => {
    const codex = fakeProvider("codex");
    const vercel = fakeProvider("vercel");
    const models = new Models({ providers: [codex, vercel] });
    const session = models.resolve("text", "codex/smart");
    session.hold();
    models.setProviders([vercel]);
    models.setProviders([codex, vercel]);
    session.release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(codex.disposed, "still registered").toBe(0);
    await models.dispose();
    expect(codex.disposed, "disposed once").toBe(1);
  });

  it("hands out providers that go straight back into setProviders", () => {
    const codex = fakeProvider("codex");
    const models = new Models({ providers: [codex, fakeProvider("vercel")] });
    models.setProviders(models.providers);
    expect([
      codex.disposed,
      models.providers.map((provider) => provider.id),
    ]).toEqual([0, ["codex", "vercel"]]);
  });

  it("finds the row of the asked kind when one id is listed under two kinds", () => {
    const models = new Models({
      providers: [
        fakeProvider("a", {
          defaults: {},
          models: [
            { id: "x", kind: "image", modelId: "x-image" },
            { id: "x", kind: "embedding", modelId: "x-embedding" },
          ],
        }),
      ],
    });
    expect(
      ["x", "a/x", { model: "x", provider: "a" }].map(
        (selection) => models.resolve("embedding", selection).definition.modelId
      )
    ).toEqual(["x-embedding", "x-embedding", "x-embedding"]);
  });

  it("propagates unexpected provider errors from available", () => {
    const broken = fakeProvider("broken");
    Object.defineProperty(broken, "available", {
      get: () => {
        throw new Error("broken provider");
      },
    });
    const models = new Models({ providers: [broken] });
    expect(() => models.available("smart")).toThrow("broken provider");
  });

  it("follows each provider's current availability", () => {
    const codex = fakeProvider("codex");
    const vercel = fakeProvider("vercel");
    const models = new Models({ providers: [codex, vercel] });
    const check = () =>
      ["codex/smart", "smart"].map((selection) => models.available(selection));
    codex.available = false;
    const codexDown = check();
    vercel.available = false;
    const bothDown = check();
    codex.available = true;
    expect([codexDown, bothDown, check()]).toEqual([
      [false, true],
      [false, false],
      [true, true],
    ]);
  });
});

describe("native questions", () => {
  it("aborts a pending Claude question even when the host ignores cancellation", async () => {
    const abort = new AbortController();
    let started = false;
    let hookOutcome: Promise<unknown> | undefined;
    const driver = claudeDriver(async (settings) => {
      const pending = Promise.resolve(
        preToolUse(settings, {
          tool_input: { questions: [{ question: "Continue?" }] },
          tool_name: "AskUserQuestion",
          tool_use_id: "ask-1",
        })
      );
      hookOutcome = pending;
      await pending.catch(() => undefined);
    });
    const stream = await driver.run(
      runOptions({
        question: () => {
          started = true;
          return new Promise(() => undefined);
        },
        signal: abort.signal,
      })
    );
    const consumed = collect(stream);
    await vi.waitFor(() => expect(started).toBe(true));
    abort.abort();
    await expect(hookOutcome).rejects.toMatchObject({ name: "AbortError" });
    await expect(consumed).resolves.toContainEqual({ type: "abort" });
  });

  it("trusts host question tools by identity in Claude, never by name", async () => {
    const trusted = createTestQuestionTool({ sessionId: "session-1" });
    const requests: string[] = [];
    const decisions: unknown[] = [];
    const driver = claudeDriver(async (settings) => {
      for (const name of [
        "mcp__foundry__question_alias",
        "mcp__foundry__ask_user",
        "Bash",
      ]) {
        decisions.push(
          await preToolUse(settings, {
            ...(name.startsWith("mcp__foundry__")
              ? { mcp_server: { name: "foundry", source: "sdk" } }
              : {}),
            tool_input: { questions: [] },
            tool_name: name,
            tool_use_id: name,
          })
        );
      }
    });
    await collect(
      await driver.run(
        runOptions({
          permission: async (request: HarnessPermissionRequest) => {
            requests.push(request.toolName);
            return { behavior: "deny", message: "Denied" };
          },
          tools: {
            ask_user: { ...trusted, execute: async () => "ordinary" },
            Bash: trusted,
            question_alias: { ...trusted },
          },
        })
      )
    );
    expect([
      decisions.map(
        (decision) =>
          (decision as { hookSpecificOutput: { permissionDecision: string } })
            .hookSpecificOutput.permissionDecision
      ),
      requests,
    ]).toEqual([
      ["allow", "deny", "deny"],
      ["ask_user", "Bash"],
    ]);
  });

  it("runs the trusted Codex question tool on the host and refuses an ordinary one of the same name", async () => {
    const child = new FakeAppServer();
    const trusted = createTestQuestionTool({
      question: async () => ({
        answers: { database: ["SQLite"] },
        outcome: "answered",
      }),
      sessionId: "session-1",
    });
    const driver = createCodexDriver({
      agentId: "agent-1",
      binPath: "/opt/codex",
      cwd: "/workspace",
      modelId: "gpt-5.5",
      spawn: async () => child,
    });
    const stream = await driver.run(
      runOptions({
        permission: async () => ({ behavior: "deny", message: "Denied" }),
        profile: PROFILE,
        tools: {
          ask_user: { ...trusted, execute: async () => "ordinary" },
          question_alias: { ...trusted },
        },
      })
    );
    for (const name of ["question_alias", "ask_user"]) {
      child.send({
        id: name,
        method: "item/tool/call",
        params: {
          arguments: {
            questions: [{ id: "database", question: "Which database?" }],
          },
          callId: name,
          tool: name,
        },
      });
    }
    const reply = (id: string) =>
      vi.waitFor(() => {
        const message = child.messages.find(
          (entry) => entry.id === id && !("method" in entry)
        );
        if (!message) {
          throw new Error(`no reply to ${id}`);
        }
        return message.result;
      });
    expect([await reply("question_alias"), await reply("ask_user")]).toEqual([
      {
        contentItems: [
          {
            text: JSON.stringify({
              answers: { database: ["SQLite"] },
              outcome: "answered",
            }),
            type: "inputText",
          },
        ],
        success: true,
      },
      {
        contentItems: [{ text: "Denied", type: "inputText" }],
        success: false,
      },
    ]);
    child.send({
      method: "turn/completed",
      params: { turn: { status: "completed" } },
    });
    await collect(stream);
  });
});

it("waits for Pi to settle after agent_end before finishing the turn", async () => {
  const child = new FakePi();
  const driver = createPiDriver({
    agentId: "agent",
    binPath: "/opt/pi",
    cwd: "/workspace",
    modelId: "anthropic/test",
    spawn: async () => child,
    writeExtension: async () => "/state/host.mjs",
  });
  let settled = false;
  const parts = collect(
    await driver.run(runOptions({ profile: PROFILE }))
  ).then((value) => {
    settled = true;
    return value;
  });
  child.send({ type: "agent_end" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(settled, "not finished by agent_end").toBe(false);
  child.send({
    message: { role: "assistant", stopReason: "stop" },
    type: "message_end",
  });
  child.send({ type: "agent_settled" });
  expect(await parts).toMatchObject([{ type: "finish" }]);
});

describe("CLI line transport", () => {
  it("drains queued stdout lines on early exit, bounds hung stdout/delivery drains, and enforces per-line limits", async () => {
    const encoder = new TextEncoder();

    const drainedLines: string[] = [];
    const drainedReasons: (CliLineChannelCloseReason | undefined)[] = [];
    const exitDeferred = Promise.withResolvers<{
      readonly exitCode: number | null;
    }>();
    let stdoutController!: ReadableStreamDefaultController<Uint8Array>;
    let stderrCanceled = false;
    const exitingChild: CliProcess = {
      exited: exitDeferred.promise,
      kill: vi.fn(),
      stderr: new ReadableStream<Uint8Array>({
        cancel: () => {
          stderrCanceled = true;
        },
        start: () => undefined,
      }),
      stdin: new WritableStream<Uint8Array>(),
      stdout: new ReadableStream<Uint8Array>({
        start: (controller) => {
          stdoutController = controller;
        },
      }),
    };

    const drainChannel = new CliLineChannel(exitingChild, {
      exitDrainTimeoutMs: 500,
      label: "Test CLI",
      maxLineBytes: 1024,
      onClose: (_error, reason) => {
        drainedReasons.push(reason);
      },
      onLine: (line) => {
        drainedLines.push(line);
      },
      signal: new AbortController().signal,
    });

    stdoutController.enqueue(encoder.encode('{"n":1}\n{"n":2}\n{"n":3}\n'));
    exitDeferred.resolve({ exitCode: 0 });
    stdoutController.close();

    await drainChannel.settled;
    expect(drainedLines, "early-exit lines drained").toEqual([
      '{"n":1}',
      '{"n":2}',
      '{"n":3}',
    ]);
    expect(
      [
        drainedReasons,
        stderrCanceled,
        exitingChild.stdout.locked,
        exitingChild.stdin.locked,
        exitingChild.stderr?.locked,
      ],
      "early-exit cleanup"
    ).toEqual([["exited"], true, false, false, false]);
    expect(
      exitingChild.kill,
      "exited child still triggers single-flight group teardown"
    ).toHaveBeenCalledOnce();

    let hungStderrCanceled = false;
    const hungChild: CliProcess = {
      exited: Promise.resolve({ exitCode: 0 }),
      kill: vi.fn(),
      stderr: new ReadableStream<Uint8Array>({
        cancel: () => {
          hungStderrCanceled = true;
        },
        start: () => undefined,
      }),
      stdin: new WritableStream<Uint8Array>(),
      stdout: new ReadableStream<Uint8Array>({
        start: () => undefined,
      }),
    };
    const hungClosed = Promise.withResolvers<
      CliLineChannelCloseReason | undefined
    >();
    const hungChannel = new CliLineChannel(hungChild, {
      exitDrainTimeoutMs: 30,
      label: "Hung stdout CLI",
      maxLineBytes: 1024,
      onClose: (_error, reason) => {
        hungClosed.resolve(reason);
      },
      onLine: () => undefined,
      signal: new AbortController().signal,
    });

    expect(await hungClosed.promise, "hung stdout force-closed").toBe("exited");
    await hungChannel.settled;
    expect(
      [
        hungStderrCanceled,
        hungChild.stdout.locked,
        hungChild.stdin.locked,
        hungChild.stderr?.locked,
      ],
      "hung stdout releases all stream locks"
    ).toEqual([true, false, false, false]);

    const deliveryFinished = Promise.withResolvers<void>();
    const neverDelivery = new Promise<void>(() => undefined);
    drainDeliveryOnExit(
      neverDelivery,
      new AbortController().signal,
      () => deliveryFinished.resolve(),
      30
    );
    await deliveryFinished.promise;

    const runChunks = async (
      chunks: readonly string[],
      maxLineBytes: number
    ) => {
      const lines: string[] = [];
      let closeReason: CliLineChannelCloseReason | undefined;
      const child: CliProcess = {
        exited: Promise.resolve({ exitCode: 0 }),
        kill: vi.fn(),
        stdin: new WritableStream<Uint8Array>(),
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) {
              controller.enqueue(encoder.encode(chunk));
            }
            controller.close();
          },
        }),
      };
      const channel = new CliLineChannel(child, {
        label: "Boundary CLI",
        maxLineBytes,
        onClose: (_error, reason) => {
          closeReason = reason;
        },
        onLine: (line) => {
          lines.push(line);
        },
        signal: new AbortController().signal,
      });
      await channel.settled;
      return { closeReason, lines };
    };

    const coalesced = await runChunks(["aa\nbb\ncc\n"], 2);
    const split = await runChunks(["a", "a\nb", "b\nc", "c\n"], 2);
    expect(coalesced, "coalesced chunks within per-line limit").toEqual({
      closeReason: "exited",
      lines: ["aa", "bb", "cc"],
    });
    expect(split, "split chunks match coalesced").toEqual(coalesced);
    expect(await runChunks(["aa\nbbb\n"], 2), "oversized line").toEqual({
      closeReason: "oversized",
      lines: ["aa"],
    });
    expect(
      await runChunks(["aa\nbbb"], 2),
      "oversized unterminated tail"
    ).toEqual({
      closeReason: "oversized",
      lines: ["aa"],
    });
  });

  it("drains queued stdout lines from a real Node child exiting immediately via nodeCliProcess", async () => {
    const scope = new ManagedProcessScope();
    try {
      const child = scope.track(
        spawn(
          process.execPath,
          [
            "-e",
            [
              'process.stderr.write("diagnostic\\n");',
              'process.stdout.write(\'{"seq":1}\\n{"seq":2}\\n{"seq":3}\\n\');',
            ].join(" "),
          ],
          { stdio: ["pipe", "pipe", "pipe"] }
        )
      );
      const processHandle = nodeCliProcess(child);
      const lines: string[] = [];
      let closeReason: CliLineChannelCloseReason | undefined;

      const channel = new CliLineChannel(processHandle, {
        label: "Node CLI",
        maxLineBytes: 1024,
        onClose: (_error, reason) => {
          closeReason = reason;
        },
        onLine: (line) => {
          lines.push(line);
        },
        signal: new AbortController().signal,
      });

      await channel.settled;
      expect(await processHandle.exited, "child exit status").toEqual({
        exitCode: 0,
        signal: null,
      });
      expect(lines, "all stdout lines drained").toEqual([
        '{"seq":1}',
        '{"seq":2}',
        '{"seq":3}',
      ]);
      expect(
        [
          closeReason,
          processHandle.stdout.locked,
          processHandle.stdin.locked,
          processHandle.stderr?.locked,
        ],
        "stream locks released"
      ).toEqual(["exited", false, false, false]);
    } finally {
      await scope.dispose();
    }
  });

  it("awaits async child.kill() in CliLineChannel and drivers, bounds blocked teardown, handles late spawn, and orders ACP bridge cleanup after settlement", async () => {
    const channelOrder: string[] = [];
    const killDeferred = Promise.withResolvers<void>();
    const channelChild: CliProcess = {
      exited: new Promise(() => undefined),
      kill: vi.fn(() => {
        channelOrder.push("kill:start");
        return killDeferred.promise.then(() => {
          channelOrder.push("kill:done");
        });
      }),
      stdin: new WritableStream<Uint8Array>(),
      stdout: new ReadableStream<Uint8Array>({ start: () => undefined }),
    };
    const channel = new CliLineChannel(channelChild, {
      killSettleTimeoutMs: 500,
      label: "AsyncKill",
      maxLineBytes: 1024,
      onClose: () => undefined,
      onLine: () => undefined,
      signal: new AbortController().signal,
    });
    const settledTask = channel.settled.then(() => {
      channelOrder.push("settled");
    });
    channel.close(new Error("close"));
    await Promise.resolve();
    expect(
      channelOrder,
      "CliLineChannel.settled waits for async kill()"
    ).toEqual(["kill:start"]);
    killDeferred.resolve();
    await settledTask;
    expect(channelOrder, "settled runs strictly after kill finishes").toEqual([
      "kill:start",
      "kill:done",
      "settled",
    ]);

    const exitedOrder: string[] = [];
    const exitedKill = Promise.withResolvers<void>();
    const exitedChild: CliProcess = {
      exited: Promise.resolve({ exitCode: 0 }),
      kill: vi.fn(() => {
        exitedOrder.push("group-stop:start");
        return exitedKill.promise.then(() => {
          exitedOrder.push("group-stop:done");
        });
      }),
      stdin: new WritableStream<Uint8Array>(),
      stdout: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }),
    };
    const exitedChannel = new CliLineChannel(exitedChild, {
      killSettleTimeoutMs: 500,
      label: "ExitedGroupStop",
      maxLineBytes: 1024,
      onClose: () => undefined,
      onLine: () => undefined,
      signal: new AbortController().signal,
    });
    const exitedSettled = exitedChannel.settled.then(() => {
      exitedOrder.push("settled");
    });
    await vi.waitFor(() => {
      expect(exitedOrder).toEqual(["group-stop:start"]);
    });
    exitedKill.resolve();
    await exitedSettled;
    expect(
      exitedOrder,
      "parent exit still awaits async group kill before settled"
    ).toEqual(["group-stop:start", "group-stop:done", "settled"]);
    expect(exitedChild.kill).toHaveBeenCalledOnce();

    const blockedStdinChild: CliProcess = {
      exited: new Promise(() => undefined),
      kill: vi.fn(() => new Promise<void>(() => undefined)),
      stdin: new WritableStream<Uint8Array>({
        abort: () => new Promise<void>(() => undefined),
        write: () => new Promise<void>(() => undefined),
      }),
      stdout: new ReadableStream<Uint8Array>({ start: () => undefined }),
    };
    const blockedChannel = new CliLineChannel(blockedStdinChild, {
      killSettleTimeoutMs: 40,
      label: "BlockedTeardown",
      maxLineBytes: 1024,
      onClose: () => undefined,
      onLine: () => undefined,
      signal: new AbortController().signal,
    });
    blockedChannel.writeLine("blocked").catch(() => undefined);
    blockedChannel.close(new Error("close blocked"));
    await blockedChannel.settled;
    expect(
      [
        blockedStdinChild.kill,
        blockedStdinChild.stdout.locked,
        blockedStdinChild.stdin.locked,
      ],
      "blocked stdin write and hanging kill bounded and locks released"
    ).toEqual([expect.any(Function), false, false]);
    expect(blockedStdinChild.kill).toHaveBeenCalledOnce();

    const piOrder: string[] = [];
    const piSpawnStarted = Promise.withResolvers<void>();
    const piSpawnGate = Promise.withResolvers<CliProcess>();
    const piKill = Promise.withResolvers<void>();
    const piChild = new FakePi();
    const originalPiKill = piChild.kill.bind(piChild);
    piChild.kill = () => {
      piOrder.push("kill:start");
      originalPiKill();
      return piKill.promise.then(() => {
        piOrder.push("kill:done");
      });
    };
    const piDriver = createPiDriver({
      agentId: "agent-pi-late-spawn",
      binPath: "/opt/pi",
      cwd: "/workspace",
      modelId: "anthropic/test",
      spawn: () => {
        piSpawnStarted.resolve();
        return piSpawnGate.promise;
      },
      writeExtension: async () => ({
        cleanup: async () => {
          piOrder.push("extension:cleanup");
        },
        path: "/state/host.mjs",
      }),
    });
    const piRunTask = piDriver
      .run(runOptions({ profile: PROFILE }))
      .catch(() => undefined);
    await piSpawnStarted.promise;
    const piCloseTask = piDriver.close?.().then(() => {
      piOrder.push("close:done");
    });
    await Promise.resolve();
    expect(
      piOrder,
      "Pi close() waits for pending spawn before running extension cleanup"
    ).toEqual([]);
    piSpawnGate.resolve(piChild);
    await vi.waitFor(() => {
      expect(piOrder).toEqual(["kill:start"]);
    });
    piKill.resolve();
    await Promise.all([piCloseTask, piRunTask]);
    expect(
      piOrder,
      "Pi close() terminates late-spawned child strictly before extension cleanup"
    ).toEqual(["kill:start", "kill:done", "extension:cleanup", "close:done"]);

    const codexOrder: string[] = [];
    const codexKill = Promise.withResolvers<void>();
    const codexChild = new FakeAppServer();
    const originalCodexKill = codexChild.kill.bind(codexChild);
    codexChild.kill = () => {
      codexOrder.push("kill:start");
      originalCodexKill();
      return codexKill.promise.then(() => {
        codexOrder.push("kill:done");
      });
    };
    const codexDriver = createCodexDriver({
      agentId: "agent-codex-transport-fail",
      binPath: "/opt/codex",
      cwd: "/workspace",
      modelId: "gpt-5.5",
      spawn: async () => codexChild,
    });
    const codexStream = await codexDriver.run(runOptions({ profile: PROFILE }));
    const codexCollected = collect(codexStream);
    codexChild.errorStdout(new Error("transport drop"));
    await codexCollected;
    const codexCloseTask = codexDriver.close?.().then(() => {
      codexOrder.push("close:done");
    });
    await Promise.resolve();
    expect(
      codexOrder,
      "Codex close() still awaits async kill after transport failure cleared connection"
    ).toEqual(["kill:start"]);
    codexKill.resolve();
    await codexCloseTask;
    expect(codexOrder).toEqual(["kill:start", "kill:done", "close:done"]);

    const acpOrder: string[] = [];
    const acpKill = Promise.withResolvers<void>();
    const acpPeer = new FakeAcpPeer();
    const originalAcpKill = acpPeer.kill.bind(acpPeer);
    acpPeer.kill = () => {
      acpOrder.push("kill:start");
      originalAcpKill();
      return acpKill.promise.then(() => {
        acpOrder.push("kill:done");
      });
    };
    const acpDriver = createAcpDriver({
      agentId: "agent-acp-bridge-order",
      binPath: "/opt/acp",
      createMcpBridge: async (context) => ({
        close: async () => {
          acpOrder.push("bridge:close");
        },
        mcpServers: [{ name: context.serverName, serverId: "s", type: "acp" }],
        serverName: context.serverName,
        suspend: () => {
          acpOrder.push("bridge:suspend");
        },
      }),
      cwd: "/workspace",
      modelId: "acp-model",
      spawn: async () => acpPeer,
    });
    const acpStream = await acpDriver.run(
      runOptions({
        profile: PROFILE,
        tools: {
          ping: {
            description: "ping",
            execute: async () => "pong",
            inputSchema: { jsonSchema: { type: "object" } },
          } as never,
        },
      })
    );
    const acpCollected = collect(acpStream);
    acpPeer.sendRaw("not-json\n");
    await vi.waitFor(() => {
      expect(acpOrder).toContain("kill:start");
    });
    const acpCloseTask = acpDriver.close?.().then(() => {
      acpOrder.push("close:done");
    });
    await Promise.resolve();
    expect(
      acpOrder.includes("bridge:close"),
      "ACP defers bridge.close() until after process teardown settles"
    ).toBe(false);
    expect(
      acpOrder.includes("bridge:suspend"),
      "ACP suspends bridge immediately on teardown"
    ).toBe(true);
    acpKill.resolve();
    await Promise.all([acpCloseTask, acpCollected]);
    expect(
      acpOrder.indexOf("kill:done") < acpOrder.indexOf("bridge:close"),
      "ACP runs bridge.close() strictly after kill:done"
    ).toBe(true);
    expect(
      acpOrder.indexOf("bridge:close") < acpOrder.indexOf("close:done"),
      "ACP close() awaits bridge.close() before resolving"
    ).toBe(true);
  });
});
