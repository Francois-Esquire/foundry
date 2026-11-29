import { spawn } from "node:child_process";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { LanguageModelV4, LanguageModelV4Usage } from "@ai-sdk/provider";
import type { HarnessPermissionRequest } from "@foundry/core/agents";
import { Models, ModelsEventEmitter } from "@foundry/models";
import { createClaudeCodeDriver } from "@foundry/models/providers/claude-code";
import {
  codexProvider,
  createCodexDriver,
} from "@foundry/models/providers/codex";
import { createPiDriver } from "@foundry/models/providers/pi";
import { MockLanguageModelV4 } from "ai/test";
import type { ClaudeCodeSettings } from "ai-sdk-provider-claude-code";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deferredLanguageModel } from "../deferred-language-model";
import {
  CliLineChannel,
  type CliLineChannelCloseReason,
  type CliProcess,
  drainDeliveryOnExit,
} from "../providers/harness/cli-process";
import { nodeCliProcess } from "../providers/harness/node-cli-process";
import { collect, FakeAppServer, runOptions } from "./helpers/fake-app-server";
import { alive, type FakeCli, fakeCodexCli } from "./helpers/fake-cli";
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

function claudeDriver(
  exercise: (settings: ClaudeCodeSettings) => Promise<void>
) {
  return createClaudeCodeDriver({
    agentId: "agent-1",
    createModel: (_, settings) =>
      ({
        doGenerate: () => Promise.reject(new Error("unused")),
        async doStream() {
          await exercise(settings);
          return {
            stream: new ReadableStream({
              start: (controller) => controller.close(),
            }),
          };
        },
        modelId: "sonnet",
        provider: "claude-code",
        specificationVersion: "v4",
        supportedUrls: {},
      }) satisfies LanguageModelV4,
    cwd: "/workspace",
    modelId: "sonnet",
    spawnClaudeCodeProcess: () => {
      throw new Error("unused");
    },
  });
}

const preToolUse = (
  settings: ClaudeCodeSettings,
  data: Record<string, unknown>
) =>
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
    const driver = claudeDriver(async (settings) => {
      await preToolUse(settings, {
        tool_input: { questions: [{ question: "Continue?" }] },
        tool_name: "AskUserQuestion",
        tool_use_id: "ask-1",
      });
    });
    const turn = driver.run(
      runOptions({
        question: () => {
          started = true;
          return new Promise(() => undefined);
        },
        signal: abort.signal,
      })
    );
    await vi.waitFor(() => expect(started).toBe(true));
    abort.abort();
    await expect(turn).rejects.toMatchObject({ name: "AbortError" });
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

describe("Codex app-servers", () => {
  const made: FakeCli[] = [];
  const saved = { ...process.env };
  afterEach(() => {
    for (const name of Object.keys(process.env)) {
      if (!(name in saved)) {
        delete process.env[name];
      }
    }
    for (const fake of made.splice(0)) {
      fake.remove();
    }
  });
  const CALL = { prompt: [] };

  function provider() {
    const fake = fakeCodexCli({ hang: true });
    made.push(fake);
    return {
      codex: codexProvider({
        config: { available: true, binPath: fake.bin },
        env: { CODEX_HOME: fake.root, PATH: process.env.PATH ?? "" },
      }),
      fake,
    };
  }

  function hang(call: PromiseLike<unknown>) {
    const pending = Promise.resolve(call);
    pending.catch(() => undefined);
    return pending;
  }

  it("still stops an app-server superseded when its environment comes back", async () => {
    const { codex, fake } = provider();
    const model = codex.languageModel("gpt-5.5");
    hang(model.doGenerate(CALL));
    await vi.waitFor(() => expect(fake.pids()).toHaveLength(1));
    hang(model.doGenerate(CALL));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      fake.pids(),
      "one app-server while the environment holds"
    ).toHaveLength(1);
    process.env.MARBLES_CODEX_DRIFT = "b";
    hang(model.doGenerate(CALL));
    await vi.waitFor(() => expect(fake.pids()).toHaveLength(2));
    delete process.env.MARBLES_CODEX_DRIFT;
    hang(model.doGenerate(CALL));
    await vi.waitFor(() => expect(fake.pids()).toHaveLength(3));
    expect(
      fake.pids().filter(alive),
      "superseded servers wait for their calls"
    ).toHaveLength(3);
    await codex.dispose?.();
    expect(fake.pids().filter(alive), "all stopped").toEqual([]);
  }, 20_000);

  it("releases a stream dropped unread once it is collected", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const { codex, fake } = provider();
    await (async () => {
      await codex.languageModel("gpt-5.5").doStream(CALL);
    })();
    await vi.waitFor(() => expect(fake.pids()).toHaveLength(1));
    process.env.MARBLES_CODEX_DRIFT = "late";
    hang(codex.languageModel("gpt-5.5").doGenerate(CALL));
    await vi.waitFor(() => expect(fake.pids()).toHaveLength(2));
    const [dropped = 0] = fake.pids();
    await vi.waitFor(
      async () => {
        gc();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(alive(dropped), "the dropped stream's app-server stops").toBe(
          false
        );
      },
      { interval: 20, timeout: 8000 }
    );
    await codex.dispose?.();
  }, 20_000);

  it("refuses every call once disposed, even on a model opened before", async () => {
    const { codex, fake } = provider();
    const model = codex.languageModel("gpt-5.5");
    await codex.dispose?.();
    await expect(model.doGenerate(CALL)).rejects.toThrow(
      'Provider "codex" is disposed and takes no calls'
    );
    expect(fake.pids()).toEqual([]);
  });
});

describe("deferred language models", () => {
  const usage: LanguageModelV4Usage = {
    inputTokens: {
      cacheRead: undefined,
      cacheWrite: undefined,
      noCache: 1,
      total: 1,
    },
    outputTokens: { reasoning: undefined, text: 1, total: 1 },
  };
  const mockModel = (modelId: string): LanguageModelV4 =>
    new MockLanguageModelV4({
      doGenerate: () =>
        Promise.resolve({
          content: [{ text: "ok", type: "text" }],
          finishReason: { raw: undefined, unified: "stop" },
          usage,
          warnings: [],
        }),
      modelId,
    });

  it("retries after async or synchronous open() failures and caches once opened", async () => {
    let asyncAttempts = 0;
    const underlying = mockModel("deferred/m");
    const asyncDeferred = deferredLanguageModel(
      "test",
      "deferred/m",
      async () => {
        asyncAttempts += 1;
        if (asyncAttempts === 1) {
          throw new Error("transient init failure");
        }
        return underlying;
      }
    );

    await expect(
      asyncDeferred.doGenerate({ prompt: [] }),
      "first async open fails"
    ).rejects.toThrow("transient init failure");
    const retried = await asyncDeferred.doGenerate({ prompt: [] });
    expect(retried.content, "second async open succeeds").toEqual([
      { text: "ok", type: "text" },
    ]);
    await asyncDeferred.doGenerate({ prompt: [] });
    expect(asyncAttempts, "resolved model is cached").toBe(2);

    let syncAttempts = 0;
    const syncDeferred = deferredLanguageModel("test", "deferred/sync", () => {
      syncAttempts += 1;
      if (syncAttempts === 1) {
        throw new Error("sync boom");
      }
      return Promise.resolve(mockModel("deferred/sync"));
    });

    await expect(
      syncDeferred.doGenerate({ prompt: [] }),
      "sync throw surfaces"
    ).rejects.toThrow("sync boom");
    await expect(
      syncDeferred.doGenerate({ prompt: [] }),
      "recovers after sync throw"
    ).resolves.toMatchObject({ content: [{ text: "ok", type: "text" }] });
    expect(syncAttempts, "retried once").toBe(2);
  });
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
      "already-exited child not killed"
    ).not.toHaveBeenCalled();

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
    const drainStarted = Date.now();
    drainDeliveryOnExit(
      neverDelivery,
      new AbortController().signal,
      () => deliveryFinished.resolve(),
      30
    );
    await deliveryFinished.promise;
    expect(
      Date.now() - drainStarted,
      "post-exit delivery drain bounded"
    ).toBeLessThan(500);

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
    const child = spawn(
      process.execPath,
      [
        "-e",
        [
          'process.stderr.write("diagnostic\\n");',
          'process.stdout.write(\'{"seq":1}\\n{"seq":2}\\n{"seq":3}\\n\');',
        ].join(" "),
      ],
      { stdio: ["pipe", "pipe", "pipe"] }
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
  });
});
