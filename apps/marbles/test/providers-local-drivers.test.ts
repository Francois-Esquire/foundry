import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Models } from "@foundry/models";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { guardExecution } from "~/lib/providers/account";
import { claudeCode } from "~/providers/claude-code";
import { codex } from "~/providers/codex";
import { gateway } from "~/providers/gateway";
import { pi } from "~/providers/pi";
import { vercel } from "~/providers/vercel";

const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function writeExecutable(path: string, body: string): string {
  writeFileSync(path, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);
  return path;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("Marbles local drivers and TextGenerator wiring", () => {
  it("runs local Codex and Pi drivers with scoped env, no ambient leaks, and subscription/API auth", async () => {
    const root = tempDir("marbles-local-drivers-");
    vi.stubEnv("AMBIENT_SECRET", "must-not-leak");
    vi.stubEnv("OPENAI_API_KEY", "ambient-openai-key");
    vi.stubEnv("FOUNDRY_PI_API_KEY", "ambient-pi-key");

    const codexLog = join(root, "codex-launch.json");
    const fakeCodexBin = writeExecutable(
      join(root, "fake-codex"),
      `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logPath = ${JSON.stringify(codexLog)};
const seen = { argv: process.argv.slice(2), cwd: process.cwd(), env: { AMBIENT_SECRET: process.env.AMBIENT_SECRET ?? null, CODEX_HOME: process.env.CODEX_HOME ?? null, OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null }, methods: [] };
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  if (req.method) seen.methods.push({ method: req.method, params: req.params });
  if (req.method === "initialize") {
    send({ id: req.id, result: { userAgent: "fake-codex" } });
  } else if (req.method === "account/login/start") {
    send({ id: req.id, result: {} });
  } else if (req.method === "thread/start") {
    send({ id: req.id, result: { thread: { id: "thread-1" } } });
  } else if (req.method === "turn/start") {
    writeFileSync(logPath, JSON.stringify(seen));
    send({ id: req.id, result: { turn: { id: "turn-1", status: "inProgress" } } });
    send({ method: "item/agentMessage/delta", params: { delta: "codex-local-ok", itemId: "m1", threadId: "thread-1", turnId: "turn-1" } });
    send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });
  }
}`
    );

    const codexHome = join(root, "codex-home");
    const codexInstance = codex.create({
      env: {
        CODEX_HOME: codexHome,
        HOME: root,
        MY_CODEX_KEY: "scoped-openai-key",
        PATH: root,
      },
      id: "codex-work",
      models: [{ id: "sol", kind: "text", modelId: "gpt-6.1-sol" }],
      scope: "workspace",
      settings: { apiKey: "MY_CODEX_KEY", binPath: fakeCodexBin },
    });
    expect(codexInstance.execution?.localDriver).toBeTypeOf("function");
    expect(codexInstance.execution?.driver).toBeTypeOf("function");

    const codexExecution = codexInstance.execution;
    if (!codexExecution?.localDriver) {
      throw new Error("Expected Codex local driver");
    }
    const codexDriver = await codexExecution.localDriver({
      agentId: "agent-codex",
      cwd: root,
      env: codexExecution.env,
      instructions: "Be concise.",
      modelId: "gpt-6.1-sol",
      sessionId: "sess-codex",
      signal: new AbortController().signal,
    });
    try {
      const stream = await codexDriver.run({
        input: "hello codex",
        onActivity: async () => undefined,
        onSessionId: async () => undefined,
        onToolEvent: async () => undefined,
        permission: async () => ({ behavior: "deny", message: "unused" }),
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 5,
          mode: "attended",
          unresolved: "ask",
        },
        question: async () => ({ outcome: "declined", reason: "unused" }),
        sessionId: "sess-codex",
        signal: new AbortController().signal,
      });
      let codexText = "";
      for await (const part of stream) {
        if (part.type === "text-delta") {
          codexText += part.text;
        }
      }
      expect(codexText).toBe("codex-local-ok");
      const codexLaunch = JSON.parse(readFileSync(codexLog, "utf8")) as {
        readonly env: Record<string, string | null>;
        readonly methods: {
          readonly method: string;
          readonly params?: Record<string, unknown>;
        }[];
      };
      expect(codexLaunch.env).toEqual({
        AMBIENT_SECRET: null,
        CODEX_HOME: codexHome,
        OPENAI_API_KEY: "scoped-openai-key",
      });
      expect(
        codexLaunch.methods.find(
          (entry) => entry.method === "account/login/start"
        )?.params
      ).toEqual({ apiKey: "scoped-openai-key", type: "apiKey" });
    } finally {
      await codexDriver.close?.();
    }

    const piLog = join(root, "pi-launch.json");
    const fakePiBin = writeExecutable(
      join(root, "fake-pi"),
      `import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const logPath = ${JSON.stringify(piLog)};
const extIdx = process.argv.indexOf("--extension");
const extPath = extIdx >= 0 ? process.argv[extIdx + 1] : null;
const sessionDirIdx = process.argv.indexOf("--session-dir");
const sessionDir = sessionDirIdx >= 0 ? process.argv[sessionDirIdx + 1] : null;
writeFileSync(logPath, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: {
    AMBIENT_SECRET: process.env.AMBIENT_SECRET ?? null,
    FOUNDRY_PI_API_KEY: process.env.FOUNDRY_PI_API_KEY ?? null,
    PI_SKIP_VERSION_CHECK: process.env.PI_SKIP_VERSION_CHECK ?? null,
    PI_TELEMETRY: process.env.PI_TELEMETRY ?? null,
  },
  extExists: extPath ? existsSync(extPath) : false,
  sessionDir,
}));
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  if (req.type === "get_state") {
    send({ id: req.id, success: true, data: { sessionId: "pi-native-1" }, type: "response" });
  } else if (req.type === "prompt") {
    send({ id: req.id, success: true, data: { disposition: "started" }, type: "response" });
    send({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: "pi-local-ok" },
    });
    send({ type: "agent_settled", aborted: false });
  }
}`
    );

    const piInstance = pi.create({
      env: {
        HOME: root,
        MY_PI_KEY: "scoped-pi-key",
        PATH: root,
      },
      id: "pi-work",
      models: [
        {
          id: "anthropic/claude-sonnet-4-5",
          kind: "text",
          modelId: "anthropic/claude-sonnet-4-5",
        },
      ],
      scope: "workspace",
      settings: { apiKey: "MY_PI_KEY", binPath: fakePiBin },
    });
    expect(piInstance.execution?.localDriver).toBeTypeOf("function");
    expect(piInstance.execution?.driver).toBeTypeOf("function");

    const piExecution = piInstance.execution;
    if (!piExecution?.localDriver) {
      throw new Error("Expected Pi local driver");
    }
    const piDriver = await piExecution.localDriver({
      agentId: "agent-pi",
      cwd: root,
      env: piExecution.env,
      instructions: "Help locally.",
      modelId: "anthropic/claude-sonnet-4-5",
      sessionId: "sess-pi",
      signal: new AbortController().signal,
    });
    try {
      const stream = await piDriver.run({
        input: "hello pi",
        onActivity: async () => undefined,
        onSessionId: async () => undefined,
        onToolEvent: async () => undefined,
        permission: async () => ({ behavior: "deny", message: "unused" }),
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 5,
          mode: "attended",
          unresolved: "ask",
        },
        question: async () => ({ outcome: "declined", reason: "unused" }),
        sessionId: "sess-pi",
        signal: new AbortController().signal,
      });
      let piText = "";
      for await (const part of stream) {
        if (part.type === "text-delta") {
          piText += part.text;
        }
      }
      expect(piText).toBe("pi-local-ok");
      const piLaunch = JSON.parse(readFileSync(piLog, "utf8")) as {
        readonly env: Record<string, string | null>;
        readonly extExists: boolean;
        readonly sessionDir: string | null;
      };
      expect(piLaunch.env).toEqual({
        AMBIENT_SECRET: null,
        FOUNDRY_PI_API_KEY: "scoped-pi-key",
        PI_SKIP_VERSION_CHECK: "1",
        PI_TELEMETRY: "0",
      });
      expect(piLaunch.extExists).toBe(true);
      expect(piLaunch.sessionDir).toBe(join(root, ".pi", "agent", "sessions"));
    } finally {
      await piDriver.close?.();
    }

    const claudeLog = join(root, "claude-launch.json");
    const fakeClaudeBin = writeExecutable(
      join(root, "fake-claude"),
      `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.slice(2).join(" ") === "auth status --json") {
  console.log(JSON.stringify({ loggedIn: false, authMethod: "api_key", apiProvider: "firstParty" }));
  process.exit(0);
}
const logPath = ${JSON.stringify(claudeLog)};
writeFileSync(logPath, JSON.stringify({
  cwd: process.cwd(),
  env: {
    AMBIENT_SECRET: process.env.AMBIENT_SECRET ?? null,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
  },
}));
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  if (req.type === "control_request" && req.request?.subtype === "initialize") {
    send({
      type: "control_response",
      response: { request_id: req.request_id, response: { commands: [], models: [] }, subtype: "success" },
    });
  } else if (req.type === "user") {
    send({
      session_id: "11111111-1111-4111-8111-111111111111",
      subtype: "init",
      type: "system",
    });
    send({
      message: {
        content: [{ text: "claude-local-ok", type: "text" }],
        role: "assistant",
      },
      session_id: "11111111-1111-4111-8111-111111111111",
      type: "assistant",
    });
    send({
      is_error: false,
      result: "claude-local-ok",
      session_id: "11111111-1111-4111-8111-111111111111",
      subtype: "success",
      type: "result",
    });
    process.exit(0);
  }
}`
    );

    vi.stubEnv("ANTHROPIC_API_KEY", "ambient-anthropic-key");
    const claudeSubInstance = claudeCode.create({
      env: { HOME: root, PATH: root },
      id: "claude-sub",
      models: [{ id: "sonnet", kind: "text", modelId: "sonnet" }],
      scope: "machine",
      settings: { auth: "subscription", binPath: fakeClaudeBin },
    });
    await expect(
      claudeSubInstance.execution?.assertAccount?.("sonnet", { cwd: root }),
      "Claude Code subscription assertAccount rejects non-subscription auth"
    ).rejects.toThrow("requires a signed-in Claude subscription");

    const claudeKeyInstance = claudeCode.create({
      env: {
        HOME: root,
        MY_CLAUDE_KEY: "scoped-anthropic-key",
        PATH: root,
      },
      id: "claude-key",
      models: [{ id: "sonnet", kind: "text", modelId: "sonnet" }],
      scope: "workspace",
      settings: { apiKey: "MY_CLAUDE_KEY", binPath: fakeClaudeBin },
    });
    const claudeExecution = claudeKeyInstance.execution;
    if (!claudeExecution?.localDriver) {
      throw new Error("Expected Claude Code local driver");
    }
    const claudeDriver = await claudeExecution.localDriver({
      agentId: "agent-claude",
      cwd: root,
      env: claudeExecution.env,
      instructions: "Help locally.",
      modelId: "sonnet",
      sessionId: "sess-claude",
      signal: new AbortController().signal,
    });
    try {
      const stream = await claudeDriver.run({
        input: "hello claude",
        onActivity: async () => undefined,
        onSessionId: async () => undefined,
        onToolEvent: async () => undefined,
        permission: async () => ({ behavior: "deny", message: "unused" }),
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 5,
          mode: "attended",
          unresolved: "ask",
        },
        question: async () => ({ outcome: "declined", reason: "unused" }),
        sessionId: "sess-claude",
        signal: new AbortController().signal,
      });
      let claudeText = "";
      for await (const part of stream) {
        if (part.type === "text-delta") {
          claudeText += part.text;
        }
      }
      expect(claudeText).toBe("claude-local-ok");
      const claudeLaunch = JSON.parse(readFileSync(claudeLog, "utf8")) as {
        readonly env: Record<string, string | null>;
      };
      expect(claudeLaunch.env).toEqual({
        AMBIENT_SECRET: null,
        ANTHROPIC_API_KEY: "scoped-anthropic-key",
      });
    } finally {
      await claudeDriver.close?.();
    }

    let liveKey = "initial-key";
    const guarded = guardExecution(
      "claude-ambient",
      claudeExecution,
      ["ANTHROPIC_API_KEY"],
      { ANTHROPIC_API_KEY: "initial-key" },
      () => ({ ANTHROPIC_API_KEY: liveKey })
    );
    liveKey = "drifted-key";
    await expect(
      guarded.localDriver?.({
        agentId: "agent-claude",
        cwd: root,
        env: guarded.env,
        instructions: "",
        modelId: "sonnet",
        sessionId: "sess-drift",
        signal: new AbortController().signal,
      }),
      "local driver refuses when ambient account environment drifted"
    ).rejects.toMatchObject({ code: "PROVIDER_ENVIRONMENT_CHANGED" });
  });

  it("wires TextGenerator on Claude Code, Codex, Vercel, and Gateway plugins and Models resolutions", async () => {
    const root = tempDir("marbles-text-gen-");
    vi.stubEnv("AMBIENT_SECRET", "must-not-leak");

    const fakeClaudeBin = writeExecutable(
      join(root, "claude"),
      `const args = process.argv.slice(2);
const modelIdx = args.indexOf("--model");
const model = modelIdx >= 0 ? args[modelIdx + 1] : "none";
const hasSchema = args.includes("--json-schema");
const envLeak = process.env.AMBIENT_SECRET ?? "clean";
const key = process.env.ANTHROPIC_API_KEY ?? "none";
if (hasSchema) {
  console.log(JSON.stringify({
    is_error: false,
    result: JSON.stringify({ key, leak: envLeak, model }),
    structured_output: { key, leak: envLeak, model },
    type: "result",
  }));
} else {
  console.log(JSON.stringify({
    is_error: false,
    result: \`claude:\${model}:\${key}:\${envLeak}\`,
    type: "result",
  }));
}`
    );

    const fakeCodexBin = writeExecutable(
      join(root, "codex"),
      `import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-last-message");
const outPath = outIdx >= 0 ? args[outIdx + 1] : null;
const modelIdx = args.indexOf("--model");
const model = modelIdx >= 0 ? args[modelIdx + 1] : "none";
const envLeak = process.env.AMBIENT_SECRET ?? "clean";
const key = process.env.OPENAI_API_KEY ?? "none";
const payload = args.includes("--output-schema")
  ? JSON.stringify({ key, leak: envLeak, model })
  : \`codex:\${model}:\${key}:\${envLeak}\`;
if (outPath) writeFileSync(outPath, payload);
else process.stdout.write(payload);`
    );

    const claudeInstance = claudeCode.create({
      defaults: { text: "fast" },
      env: {
        CLAUDE_KEY: "claude-scoped-key",
        HOME: root,
        PATH: root,
      },
      id: "claude-code",
      models: [
        { id: "fast", kind: "text", modelId: "claude-haiku-4-5" },
        { id: "sonnet", kind: "text", modelId: "claude-sonnet-4-5" },
      ],
      scope: "machine",
      settings: { apiKey: "CLAUDE_KEY", binPath: fakeClaudeBin },
    });
    const codexInstance = codex.create({
      defaults: { text: "sol" },
      env: {
        CODEX_KEY: "codex-scoped-key",
        HOME: root,
        PATH: root,
      },
      id: "codex",
      models: [{ id: "sol", kind: "text", modelId: "gpt-6.1-sol" }],
      scope: "machine",
      settings: { apiKey: "CODEX_KEY", binPath: fakeCodexBin },
    });
    const vercelInstance = vercel.create({
      env: { AI_GATEWAY_API_KEY: "vc-key" },
      id: "vercel",
      models: [{ id: "openai/gpt-5", kind: "text", modelId: "openai/gpt-5" }],
      scope: "machine",
      settings: { apiKey: "AI_GATEWAY_API_KEY" },
    });
    const gatewayInstance = gateway.create({
      env: { GW_KEY: "gw-key" },
      id: "gateway",
      models: [{ id: "m1", kind: "text", modelId: "m1" }],
      scope: "machine",
      settings: { apiKey: "GW_KEY", baseURL: "https://gw.example/v1" },
    });

    expect(claudeInstance.execution?.localDriver).toBeTypeOf("function");
    expect(claudeInstance.textGenerator).toBeDefined();
    expect(codexInstance.textGenerator).toBeDefined();
    expect(vercelInstance.textGenerator).toBeDefined();
    expect(gatewayInstance.textGenerator).toBeDefined();

    const claudeDefault = await claudeInstance.textGenerator?.generate({
      prompt: "ping",
    });
    expect(claudeDefault?.text).toBe(
      "claude:claude-haiku-4-5:claude-scoped-key:clean"
    );

    const claudeObj = await claudeInstance.textGenerator?.generateObject({
      modelId: "sonnet",
      prompt: "ping",
      schema: z.object({
        key: z.string(),
        leak: z.string(),
        model: z.string(),
      }),
    });
    expect(claudeObj?.output).toEqual({
      key: "claude-scoped-key",
      leak: "clean",
      model: "claude-sonnet-4-5",
    });

    const models = new Models({
      providers: [claudeInstance.provider, codexInstance.provider],
    });
    using codexRoute = models.resolve("text", "codex/sol");
    const codexViaResolution = await codexRoute.textGenerator?.generate({
      prompt: "ping",
    });
    expect(codexViaResolution?.text).toBe(
      "codex:gpt-6.1-sol:codex-scoped-key:clean"
    );
    const codexObj = await codexRoute.textGenerator?.generateObject({
      prompt: "ping",
      schema: z.object({
        key: z.string(),
        leak: z.string(),
        model: z.string(),
      }),
    });
    expect(codexObj?.output).toEqual({
      key: "codex-scoped-key",
      leak: "clean",
      model: "gpt-6.1-sol",
    });

    const aliasClaude = claudeCode.create({
      env: { CLAUDE_KEY: "claude-scoped-key", HOME: root, PATH: root },
      id: "claude-alias",
      models: [
        { id: "fast", kind: "text", modelId: "sonnet" },
        { id: "sonnet", kind: "text", modelId: "claude-sonnet-latest" },
      ],
      scope: "machine",
      settings: { apiKey: "CLAUDE_KEY", binPath: fakeClaudeBin },
    });
    const aliasModels = new Models({ providers: [aliasClaude.provider] });
    using fastRoute = aliasModels.resolve("text", "claude-alias/fast");
    const fastRes = await fastRoute.textGenerator?.generate({ prompt: "ping" });
    expect(
      fastRes?.text,
      "Resolution.textGenerator translates catalog alias exactly once"
    ).toBe("claude:sonnet:claude-scoped-key:clean");
    await aliasModels.dispose();

    let rejectFirst: ((error: Error) => void) | undefined;
    let resolveSecond: ((value: { text: string }) => void) | undefined;
    let callNumber = 0;
    const disposed = vi.fn();
    const concurrentModels = new Models({
      providers: [
        {
          available: true,
          dispose: disposed,
          id: "concurrent",
          models: [{ id: "m1", kind: "text", modelId: "m1" }],
          textGenerator: {
            generate: () => {
              callNumber += 1;
              if (callNumber === 1) {
                return new Promise((_, reject) => {
                  rejectFirst = reject;
                });
              }
              return new Promise((resolve) => {
                resolveSecond = resolve;
              });
            },
            generateObject: () =>
              Promise.reject(new Error("unused in concurrent test")),
          },
        },
      ],
    });
    const route = concurrentModels.resolve("text", "concurrent/m1");
    const firstCall = route.textGenerator?.generate({ prompt: "one" });
    const secondCall = route.textGenerator?.generate({ prompt: "two" });
    concurrentModels.setProviders([]);
    rejectFirst?.(new Error("first failed"));
    await expect(firstCall).rejects.toThrow("first failed");
    expect(
      disposed,
      "failing first call does not release lease while second call is in flight"
    ).not.toHaveBeenCalled();
    resolveSecond?.({ text: "second-ok" });
    await expect(secondCall).resolves.toEqual({ text: "second-ok" });
    expect(
      disposed,
      "provider disposes once final in-flight textGenerator call settles"
    ).toHaveBeenCalledOnce();
    await concurrentModels.dispose();

    await models.dispose();
  });
});
