import { EventEmitter } from "node:events";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { HarnessTurnDriver } from "@foundry/agents/harness";
import { Models } from "@foundry/models";
import type { SandboxPipedProcess } from "@foundry/sandbox";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { codexSubscriptionTokens } from "~/host/guest/credentials";
import { FIRST_PARTY_DRIVERS } from "~/host/guest/drivers";
import {
  isolatedAccountDir,
  localSpawn,
  writePrivateFileAtomic,
} from "~/host/local/drivers";
import { layout as foundryLayout } from "~/layout";
import { guardExecution } from "~/lib/providers/account";
import { ProviderConfiguration } from "~/lib/providers/index";
import { configurableProvider } from "~/lib/providers/plugins";
import { MemoryProviderStore } from "~/lib/providers/store";
import { startDaemon } from "~/process/daemon";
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
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const logPath = ${JSON.stringify(codexLog)};
const configPath = process.env.CODEX_HOME ? join(process.env.CODEX_HOME, "config.toml") : null;
const seen = {
  argv: process.argv.slice(2),
  configToml: configPath && existsSync(configPath) ? readFileSync(configPath, "utf8") : null,
  cwd: process.cwd(),
  env: {
    AMBIENT_SECRET: process.env.AMBIENT_SECRET ?? null,
    CODEX_HOME: process.env.CODEX_HOME ?? null,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
  },
  methods: [],
};
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  if (req.method) seen.methods.push({ method: req.method, params: req.params });
  if (req.method === "initialize") {
    send({ id: req.id, result: { userAgent: "fake-codex" } });
  } else if (req.method === "account/login/start") {
    send({ id: req.id, result: {} });
  } else if (req.method === "account/read") {
    const mode = process.env.FAKE_CODEX_ACCOUNT_TYPE ?? "chatgpt";
    send({ id: req.id, result: { account: mode === "none" ? null : { type: mode } } });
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

    const hostCodexHome = join(root, "codex-home");
    mkdirSync(hostCodexHome, { recursive: true });
    const hostAuthJson = JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: "host-sub-token", account_id: "acct-host" },
    });
    writeFileSync(join(hostCodexHome, "auth.json"), hostAuthJson);
    const codexInstance = codex.create({
      env: {
        CODEX_HOME: hostCodexHome,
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
        readonly configToml: string | null;
        readonly env: Record<string, string | null>;
        readonly methods: {
          readonly method: string;
          readonly params?: Record<string, unknown>;
        }[];
      };
      expect(codexLaunch.env.AMBIENT_SECRET).toBeNull();
      expect(codexLaunch.env.OPENAI_API_KEY).toBe("scoped-openai-key");
      expect(
        codexLaunch.env.CODEX_HOME,
        "API-key Codex turn uses per-user Foundry state dir, never host login dir or shared /tmp parent"
      ).not.toBe(hostCodexHome);
      expect(codexLaunch.env.CODEX_HOME).toContain(
        join(root, ".foundry", "marbles", "accounts", "codex")
      );
      expect(codexLaunch.configToml).toContain(
        'cli_auth_credentials_store = "ephemeral"'
      );
      expect(
        readFileSync(join(hostCodexHome, "auth.json"), "utf8"),
        "host Codex auth.json remains untouched"
      ).toBe(hostAuthJson);
      expect(
        codexLaunch.methods.find(
          (entry) => entry.method === "account/login/start"
        )?.params
      ).toEqual({ apiKey: "scoped-openai-key", type: "apiKey" });
    } finally {
      await codexDriver.close?.();
    }

    const symlinkHome = join(root, "symlink-home");
    const symlinkDecoy = join(root, "decoy-target");
    mkdirSync(join(symlinkHome, ".foundry", "marbles", "accounts"), {
      recursive: true,
    });
    mkdirSync(symlinkDecoy, { recursive: true });
    symlinkSync(
      symlinkDecoy,
      join(symlinkHome, ".foundry", "marbles", "accounts", "codex")
    );
    await expect(
      codexExecution.localDriver({
        agentId: "agent-codex-symlink",
        cwd: root,
        env: { ...codexExecution.env, HOME: symlinkHome },
        instructions: "",
        modelId: "gpt-6.1-sol",
        sessionId: "sess-symlink",
        signal: new AbortController().signal,
      }),
      "symlinked account directory is rejected before writing config or spawning CLI"
    ).rejects.toThrow("Refusing to use unsafe account directory");

    const operatorFoundryRoot = join(root, "operator-foundry");
    const operatorMarbles = join(operatorFoundryRoot, "marbles");
    mkdirSync(operatorMarbles, { recursive: true });
    chmodSync(operatorFoundryRoot, 0o750);
    chmodSync(operatorMarbles, 0o750);
    const openCodexLocalDriver = codexExecution.localDriver;
    const concurrentDrivers = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        openCodexLocalDriver({
          agentId: `agent-codex-concurrent-${index}`,
          cwd: root,
          env: {
            ...codexExecution.env,
            FOUNDRY_ROOT: operatorFoundryRoot,
          },
          instructions: "",
          modelId: "gpt-6.1-sol",
          sessionId: `sess-concurrent-${index}`,
          signal: new AbortController().signal,
        })
      )
    );
    for (const driver of concurrentDrivers) {
      await driver.close?.();
    }
    const modeBits = (filePath: string) => lstatSync(filePath).mode % 0o1000;
    expect(
      modeBits(operatorFoundryRoot),
      "existing FOUNDRY_ROOT preserves 0o750 group permissions"
    ).toBe(0o750);
    expect(
      modeBits(operatorMarbles),
      "existing marbles state dir preserves 0o750 group permissions"
    ).toBe(0o750);
    const operatorAccounts = join(operatorMarbles, "accounts");
    const operatorCodexNs = join(operatorAccounts, "codex");
    const [accountHash = ""] = readdirSync(operatorCodexNs);
    const operatorAccountDir = join(operatorCodexNs, accountHash);
    expect(modeBits(operatorAccounts)).toBe(0o700);
    expect(modeBits(operatorCodexNs)).toBe(0o700);
    expect(modeBits(operatorAccountDir)).toBe(0o700);
    expect(
      readdirSync(operatorAccountDir).filter((name) => name.endsWith(".tmp")),
      "atomic config.toml writes leave no leftover temp files"
    ).toEqual([]);
    expect(
      readFileSync(join(operatorAccountDir, "config.toml"), "utf8"),
      "config.toml remains complete after concurrent same-key setup"
    ).toBe('cli_auth_credentials_store = "ephemeral"\n');
    rmSync(join(operatorAccountDir, "config.toml"));
    symlinkSync(
      join(root, "decoy-target"),
      join(operatorAccountDir, "config.toml")
    );
    await expect(
      codexExecution.localDriver({
        agentId: "agent-codex-symlink-file",
        cwd: root,
        env: {
          ...codexExecution.env,
          FOUNDRY_ROOT: operatorFoundryRoot,
        },
        instructions: "",
        modelId: "gpt-6.1-sol",
        sessionId: "sess-symlink-file",
        signal: new AbortController().signal,
      }),
      "symlinked config.toml target is rejected before atomic rename"
    ).rejects.toThrow("Refusing to overwrite unsafe account file");

    const groupWritableRoot = join(root, "group-writable-foundry");
    mkdirSync(groupWritableRoot, { recursive: true });
    chmodSync(groupWritableRoot, 0o770);
    await expect(
      openCodexLocalDriver({
        agentId: "agent-codex-gw",
        cwd: root,
        env: {
          ...codexExecution.env,
          FOUNDRY_ROOT: groupWritableRoot,
        },
        instructions: "",
        modelId: "gpt-6.1-sol",
        sessionId: "sess-gw",
        signal: new AbortController().signal,
      }),
      "group-writable FOUNDRY_ROOT is rejected without modifying its mode"
    ).rejects.toThrow(
      "Refusing to use group- or world-writable account directory"
    );
    expect(modeBits(groupWritableRoot)).toBe(0o770);

    const daemonBase = tempDir("m-d-");
    const freshDaemonRoot = join(daemonBase, "f");
    const existingGroupRoot = join(daemonBase, "g");
    mkdirSync(existingGroupRoot, { recursive: true });
    chmodSync(existingGroupRoot, 0o750);
    const previousUmask = process.umask(0o002);
    let freshDaemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
    let existingDaemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
    try {
      freshDaemon = await startDaemon({
        layout: foundryLayout({ home: freshDaemonRoot }),
      });
      existingDaemon = await startDaemon({
        layout: foundryLayout({ home: existingGroupRoot }),
      });
    } finally {
      process.umask(previousUmask);
      await freshDaemon?.close().catch(() => undefined);
      await existingDaemon?.close().catch(() => undefined);
    }
    expect(
      modeBits(freshDaemonRoot),
      "fresh daemon root created under umask 0002 uses 0o700 so local keyed drivers accept it"
    ).toBe(0o700);
    expect(
      modeBits(existingGroupRoot),
      "pre-existing 0o750 FOUNDRY_ROOT preserves its group permissions across daemon startup"
    ).toBe(0o750);
    const freshKeyedDriver = await openCodexLocalDriver({
      agentId: "agent-codex-fresh-umask",
      cwd: root,
      env: { ...codexExecution.env, FOUNDRY_ROOT: freshDaemonRoot },
      instructions: "",
      modelId: "gpt-6.1-sol",
      sessionId: "sess-fresh-umask",
      signal: new AbortController().signal,
    });
    await freshKeyedDriver.close?.();
    const existingGroupDriver = await openCodexLocalDriver({
      agentId: "agent-codex-existing-group",
      cwd: root,
      env: { ...codexExecution.env, FOUNDRY_ROOT: existingGroupRoot },
      instructions: "",
      modelId: "gpt-6.1-sol",
      sessionId: "sess-existing-group",
      signal: new AbortController().signal,
    });
    await existingGroupDriver.close?.();
    expect(modeBits(existingGroupRoot)).toBe(0o750);

    const codexSubInstance = codex.create({
      env: {
        HOME: root,
        PATH: root,
      },
      id: "codex-sub",
      models: [{ id: "sol", kind: "text", modelId: "gpt-6.1-sol" }],
      scope: "workspace",
      settings: {
        auth: "subscription",
        binPath: fakeCodexBin,
        codexHome: hostCodexHome,
      },
    });
    const codexSubExec = codexSubInstance.execution;
    if (!codexSubExec?.localDriver) {
      throw new Error("Expected Codex subscription local driver");
    }
    const codexSubDriver = await codexSubExec.localDriver({
      agentId: "agent-codex-sub",
      cwd: root,
      env: codexSubExec.env,
      instructions: "",
      modelId: "gpt-6.1-sol",
      sessionId: "sess-codex-sub",
      signal: new AbortController().signal,
    });
    try {
      const subStream = await codexSubDriver.run({
        input: "hello sub",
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
        sessionId: "sess-codex-sub",
        signal: new AbortController().signal,
      });
      let subText = "";
      for await (const part of subStream) {
        if (part.type === "text-delta") {
          subText += part.text;
        }
      }
      expect(subText).toBe("codex-local-ok");
      const subLaunch = JSON.parse(readFileSync(codexLog, "utf8")) as {
        readonly env: Record<string, string | null>;
        readonly methods: { readonly method: string }[];
      };
      expect(subLaunch.env.CODEX_HOME).toBe(hostCodexHome);
      expect(
        subLaunch.methods.map((entry) => entry.method),
        "local subscription uses native account/read without chatgptAuthTokens override"
      ).toContain("account/read");
      expect(subLaunch.methods.map((entry) => entry.method)).not.toContain(
        "account/login/start"
      );
    } finally {
      await codexSubDriver.close?.();
    }

    const codexNonSubDriver = await codexSubExec.localDriver({
      agentId: "agent-codex-nonsub",
      cwd: root,
      env: { ...codexSubExec.env, FAKE_CODEX_ACCOUNT_TYPE: "apiKey" },
      instructions: "",
      modelId: "gpt-6.1-sol",
      sessionId: "sess-codex-nonsub",
      signal: new AbortController().signal,
    });
    try {
      await expect(
        codexNonSubDriver.run({
          input: "should fail",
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
          sessionId: "sess-codex-nonsub",
          signal: new AbortController().signal,
        }),
        "subscription Codex driver rejects non-chatgpt account"
      ).rejects.toThrow("requires a signed-in ChatGPT subscription");
    } finally {
      await codexNonSubDriver.close?.();
    }

    const corruptCodexHome = join(root, "corrupt-codex");
    mkdirSync(corruptCodexHome, { recursive: true });
    writeFileSync(join(corruptCodexHome, "auth.json"), "{not-valid-json");
    await expect(
      codexSubscriptionTokens({ CODEX_HOME: corruptCodexHome }),
      "corrupt Codex auth.json error is propagated instead of swallowed"
    ).rejects.toThrow("Failed to parse Codex credentials");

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
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR ?? null,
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

    const hostPiDir = join(root, "host-pi-agent");
    mkdirSync(hostPiDir, { recursive: true });
    writeFileSync(join(hostPiDir, "auth.json"), '{"host":"sentinel"}');
    const piInstance = pi.create({
      env: {
        HOME: root,
        MY_PI_KEY: "scoped-pi-key",
        PATH: root,
        PI_CODING_AGENT_DIR: hostPiDir,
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
      expect(piLaunch.env.AMBIENT_SECRET).toBeNull();
      expect(piLaunch.env.FOUNDRY_PI_API_KEY).toBe("scoped-pi-key");
      expect(piLaunch.env.PI_SKIP_VERSION_CHECK).toBe("1");
      expect(piLaunch.env.PI_TELEMETRY).toBe("0");
      expect(
        piLaunch.env.PI_CODING_AGENT_DIR,
        "explicit API-key Pi uses per-user Foundry state dir, not host dir"
      ).not.toBe(hostPiDir);
      expect(piLaunch.env.PI_CODING_AGENT_DIR).toContain(
        join(root, ".foundry", "marbles", "accounts", "pi")
      );
      expect(piLaunch.extExists).toBe(true);
      expect(piLaunch.sessionDir).toBe(
        join(piLaunch.env.PI_CODING_AGENT_DIR ?? "", "sessions")
      );
      expect(readFileSync(join(hostPiDir, "auth.json"), "utf8")).toBe(
        '{"host":"sentinel"}'
      );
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
const seen = {
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  env: {
    AMBIENT_SECRET: process.env.AMBIENT_SECRET ?? null,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
    CLAUDE_CODE_PROMPT_CACHE_TTL: process.env.CLAUDE_CODE_PROMPT_CACHE_TTL ?? null,
    MCP_CONNECTION_NONBLOCKING: process.env.MCP_CONNECTION_NONBLOCKING ?? null,
  },
  initialize: null,
};
writeFileSync(logPath, JSON.stringify(seen));
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  if (req.type === "control_request" && req.request?.subtype === "initialize") {
    seen.initialize = req.request;
    writeFileSync(logPath, JSON.stringify(seen));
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

    vi.stubEnv("CLAUDE_CODE_PROMPT_CACHE_TTL", "1h");
    vi.stubEnv("MCP_CONNECTION_NONBLOCKING", "0");
    const claudeKeyInstance = claudeCode.create({
      env: {
        HOME: root,
        MY_CLAUDE_KEY: "scoped-anthropic-key",
        PATH: root,
      },
      id: "claude-key",
      models: [{ id: "sonnet", kind: "text", modelId: "sonnet" }],
      scope: "workspace",
      settings: {
        apiKey: "MY_CLAUDE_KEY",
        binPath: fakeClaudeBin,
        effort: "xhigh",
        promptCacheTtl: "1h",
      },
    });
    expect(
      claudeCode.settings.safeParse({
        effort: "xhigh",
        promptCacheTtl: "1h",
      }).success,
      "Claude Code plugin settings accept effort=xhigh and promptCacheTtl"
    ).toBe(true);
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
        nativeSessionId: "11111111-1111-4111-8111-111111111111",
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
        readonly argv: readonly string[];
        readonly env: Record<string, string | null>;
        readonly initialize: Record<string, unknown> | null;
      };
      expect(claudeLaunch.env).toEqual({
        AMBIENT_SECRET: null,
        ANTHROPIC_API_KEY: "scoped-anthropic-key",
        CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
        MCP_CONNECTION_NONBLOCKING: "0",
      });
      expect(
        claudeLaunch.argv,
        "local Claude driver passes effort=xhigh"
      ).toContain("--effort=xhigh");
      expect(
        claudeLaunch.initialize,
        "local Claude driver uses preset+append systemPrompt with snapshot: true instead of raw string replacement"
      ).toMatchObject({
        appendSystemPrompt: "Help locally.",
        systemPromptSnapshot: true,
      });
      expect(claudeLaunch.initialize?.systemPrompt).toBeUndefined();
    } finally {
      await claudeDriver.close?.();
    }

    const guestClaudeRequests: {
      readonly argv: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
      initialize?: Record<string, unknown>;
    }[] = [];
    const guestClaudeDriver = await claudeExecution.driver?.({
      auth: { apiKey: "guest-anthropic-key", kind: "apiKey" },
      guest: {
        environment: {
          ANTHROPIC_API_KEY: "guest-anthropic-key",
          CLAUDE_CONFIG_DIR: "/state/claude",
        },
        executable: "/opt/foundry/bin/claude",
      },
      settings: {
        agentId: "agent-claude-guest",
        container: {
          commands: {
            exec: vi.fn(async () => ({ exitCode: 0, stderr: "", stdout: "" })),
          },
          env: {},
          files: { copyIn: vi.fn(async () => undefined) },
          processes: {
            spawn: vi.fn(async (argv, opts) => {
              const stdin = new PassThrough();
              const stdout = new PassThrough();
              const stderr = new PassThrough();
              const emitter = new EventEmitter();
              let resolveExited!: (value: { exitCode: number | null }) => void;
              const exited = new Promise<{ exitCode: number | null }>(
                (resolve) => {
                  resolveExited = resolve;
                }
              );
              const entry: {
                readonly argv: readonly string[];
                readonly env?: Readonly<Record<string, string>>;
                initialize?: Record<string, unknown>;
              } = { argv, env: opts?.environment };
              guestClaudeRequests.push(entry);
              let buf = "";
              stdin.on("data", (chunk: Buffer) => {
                buf += chunk.toString("utf8");
                for (;;) {
                  const nl = buf.indexOf("\n");
                  if (nl < 0) {
                    break;
                  }
                  const line = buf.slice(0, nl);
                  buf = buf.slice(nl + 1);
                  const msg = JSON.parse(line) as Record<string, unknown>;
                  if (
                    msg.type === "control_request" &&
                    typeof msg.request === "object" &&
                    msg.request !== null &&
                    (msg.request as Record<string, unknown>).subtype ===
                      "initialize"
                  ) {
                    entry.initialize = msg.request as Record<string, unknown>;
                    stdout.write(
                      `${JSON.stringify({
                        response: {
                          request_id: msg.request_id,
                          response: { commands: [], models: [] },
                          subtype: "success",
                        },
                        type: "control_response",
                      })}\n`
                    );
                  } else if (msg.type === "user") {
                    stdout.write(
                      `${JSON.stringify({
                        is_error: false,
                        result: "claude-guest-ok",
                        session_id: "22222222-2222-4222-8222-222222222222",
                        subtype: "success",
                        type: "result",
                      })}\n`
                    );
                    stdout.end();
                    stderr.end();
                    emitter.emit("exit", 0, null);
                    resolveExited({ exitCode: 0 });
                  }
                }
              });
              return Object.assign(emitter, {
                exited,
                kill: () => {
                  stdout.end();
                  stderr.end();
                  emitter.emit("exit", 0, null);
                  resolveExited({ exitCode: 0 });
                },
                stderr,
                stdin,
                stdout,
              }) as unknown as SandboxPipedProcess;
            }),
          },
        } as never,
        harness: "claude-code",
        hostCwd: root,
        instructions: "",
        modelId: "sonnet",
        options: {} as never,
        provider: "claude-code",
        sessionId: "sess-claude-guest",
        signal: new AbortController().signal,
        store: {} as never,
        write: () => undefined,
      },
    });
    expect(guestClaudeDriver).toBeDefined();
    try {
      const guestStream = await guestClaudeDriver?.run({
        input: "hello guest claude",
        nativeSessionId: "22222222-2222-4222-8222-222222222222",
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
        sessionId: "sess-claude-guest",
        signal: new AbortController().signal,
      });
      let guestText = "";
      if (guestStream) {
        for await (const part of guestStream) {
          if (part.type === "text-delta") {
            guestText += part.text;
          }
        }
      }
      expect(guestText).toBe("claude-guest-ok");
      expect(
        guestClaudeRequests[0]?.env,
        "guest Claude driver forwards promptCacheTtl and MCP_CONNECTION_NONBLOCKING=0"
      ).toMatchObject({
        ANTHROPIC_API_KEY: "guest-anthropic-key",
        CLAUDE_CODE_PROMPT_CACHE_TTL: "1h",
        MCP_CONNECTION_NONBLOCKING: "0",
      });
      expect(
        guestClaudeRequests[0]?.initialize,
        "guest Claude driver uses preset systemPrompt with snapshot: true when instructions are empty"
      ).toMatchObject({
        systemPromptSnapshot: true,
      });
      expect(
        guestClaudeRequests[0]?.initialize?.appendSystemPrompt
      ).toBeUndefined();
      expect(guestClaudeRequests[0]?.initialize?.systemPrompt).toBeUndefined();
    } finally {
      await guestClaudeDriver?.close?.();
    }

    const piGuestExecCalls: string[][] = [];
    const piGuestCopied: string[] = [];
    const piGuestDriver = await FIRST_PARTY_DRIVERS.pi({
      auth: { apiKey: "guest-pi-key", kind: "apiKey" },
      guest: {
        environment: {
          FOUNDRY_PI_API_KEY: "guest-pi-key",
          PI_CODING_AGENT_DIR: "/state/pi",
        },
        executable: "/opt/foundry/pi/pi",
      },
      settings: {
        agentId: "agent-pi-guest",
        container: {
          commands: {
            exec: vi.fn(async (argv: string[]) => {
              piGuestExecCalls.push(argv);
              return { exitCode: 0, stderr: "", stdout: "" };
            }),
          },
          env: {},
          files: {
            copyIn: vi.fn(async (files: Record<string, Uint8Array>) => {
              piGuestCopied.push(...Object.keys(files));
            }),
          },
          processes: {
            spawn: vi.fn(async () => {
              const stdin = new PassThrough();
              const stdout = new PassThrough();
              const stderr = new PassThrough();
              const emitter = new EventEmitter();
              let resolveExited!: (value: { exitCode: number | null }) => void;
              const exited = new Promise<{ exitCode: number | null }>(
                (resolve) => {
                  resolveExited = resolve;
                }
              );
              let buf = "";
              stdin.on("data", (chunk: Buffer) => {
                buf += chunk.toString("utf8");
                for (;;) {
                  const nl = buf.indexOf("\n");
                  if (nl < 0) {
                    break;
                  }
                  const line = buf.slice(0, nl);
                  buf = buf.slice(nl + 1);
                  const msg = JSON.parse(line) as Record<string, unknown>;
                  if (msg.type === "get_state") {
                    stdout.write(
                      `${JSON.stringify({
                        data: { sessionId: "pi-guest-1" },
                        id: msg.id,
                        success: true,
                        type: "response",
                      })}\n`
                    );
                  } else if (msg.type === "prompt") {
                    stdout.write(
                      `${JSON.stringify({
                        data: { disposition: "started" },
                        id: msg.id,
                        success: true,
                        type: "response",
                      })}\n`
                    );
                    stdout.write(
                      `${JSON.stringify({ aborted: false, type: "agent_settled" })}\n`
                    );
                    stdout.end();
                    stderr.end();
                    emitter.emit("exit", 0, null);
                    resolveExited({ exitCode: 0 });
                  }
                }
              });
              return Object.assign(emitter, {
                exited,
                kill: () => {
                  stdout.end();
                  stderr.end();
                  emitter.emit("exit", 0, null);
                  resolveExited({ exitCode: 0 });
                },
                stderr,
                stdin,
                stdout,
              }) as unknown as SandboxPipedProcess;
            }),
          },
        } as never,
        harness: "pi",
        hostCwd: root,
        instructions: "",
        modelId: "anthropic/claude-sonnet-4-5",
        options: {} as never,
        provider: "pi",
        sessionId: "sess-pi-guest",
        signal: new AbortController().signal,
        store: {} as never,
        write: () => undefined,
      },
    });
    const piGuestStream = await piGuestDriver.run({
      input: "hello guest pi",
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
      sessionId: "sess-pi-guest",
      signal: new AbortController().signal,
    });
    const piGuestParts: unknown[] = [];
    for await (const part of piGuestStream) {
      piGuestParts.push(part);
    }
    await piGuestDriver.close?.();
    expect(piGuestParts.length).toBeGreaterThan(0);
    expect(piGuestCopied, "guest Pi wrote extension file").toEqual([
      "/state/pi/foundry-tools.mjs",
    ]);
    expect(
      piGuestExecCalls,
      "guest Pi cleans up extension file on turn completion/close"
    ).toContainEqual(["rm", "-f", "/state/pi/foundry-tools.mjs"]);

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

    class PrototypeDriver implements HarnessTurnDriver {
      readonly id = "proto";
      closed = false;
      interrupted = false;

      get capabilities(): HarnessTurnDriver["capabilities"] {
        return {
          deferredApprovals: true,
          interruption: true,
          nativeAutoReview: false,
          nativeCodingTools: true,
          nativeQuestions: false,
          resume: false,
          steering: false,
          supportedRuntimeModes: ["approval-required"],
        };
      }

      async close(): Promise<void> {
        this.closed = true;
      }

      async interrupt(): Promise<void> {
        this.interrupted = true;
      }

      run(): Promise<AsyncIterable<never>> {
        return Promise.resolve({
          [Symbol.asyncIterator]: () => ({
            next: () =>
              Promise.resolve({ done: true as const, value: undefined }),
          }),
        });
      }
    }

    const protoInstance = new PrototypeDriver();
    const guardedProto = guardExecution(
      "proto-ambient",
      {
        env: {},
        harness: "proto",
        localDriver: () => protoInstance,
      },
      ["PROTO_KEY"],
      { PROTO_KEY: "a" },
      () => ({ PROTO_KEY: "a" })
    );
    const wrappedProto = await guardedProto.localDriver?.({
      agentId: "a",
      cwd: root,
      env: {},
      instructions: "",
      modelId: "m1",
      sessionId: "s1",
      signal: new AbortController().signal,
    });
    expect(wrappedProto?.capabilities.interruption).toBe(true);
    await wrappedProto?.interrupt?.();
    await wrappedProto?.close?.();
    expect(
      protoInstance.interrupted,
      "guardExecution preserves prototype interrupt with receiver this"
    ).toBe(true);
    expect(
      protoInstance.closed,
      "guardExecution preserves prototype close with receiver this"
    ).toBe(true);

    const frozenPlainClose = vi.fn(async () => undefined);
    const frozenPlainDriver: HarnessTurnDriver = Object.freeze({
      capabilities: {
        deferredApprovals: true,
        interruption: true,
        nativeAutoReview: false,
        nativeCodingTools: true,
        nativeQuestions: false,
        resume: false,
        steering: false,
        supportedRuntimeModes: ["approval-required"] as const,
      },
      close: frozenPlainClose,
      id: "frozen-plain",
      run: () =>
        Promise.resolve({
          [Symbol.asyncIterator]: () => ({
            next: () =>
              Promise.resolve({ done: true as const, value: undefined }),
          }),
        }),
    });
    const guardedFrozen = guardExecution(
      "frozen-ambient",
      {
        env: {},
        harness: "frozen-plain",
        localDriver: () => frozenPlainDriver,
      },
      ["FROZEN_KEY"],
      { FROZEN_KEY: "a" },
      () => ({ FROZEN_KEY: "a" })
    );
    const wrappedFrozen = await guardedFrozen.localDriver?.({
      agentId: "a",
      cwd: root,
      env: {},
      instructions: "",
      modelId: "m1",
      sessionId: "s-frozen",
      signal: new AbortController().signal,
    });
    expect(
      wrappedFrozen?.capabilities.interruption,
      "guardDriver wraps frozen plain driver without Proxy invariant TypeError"
    ).toBe(true);
    await wrappedFrozen?.run({
      input: "hi",
      onActivity: async () => undefined,
      onSessionId: async () => undefined,
      onToolEvent: async () => undefined,
      permission: async () => ({ behavior: "deny", message: "unused" }),
      profile: {
        allowedTools: [],
        disallowedTools: [],
        maxSteps: 1,
        mode: "attended",
        unresolved: "ask",
      },
      question: async () => ({ outcome: "declined", reason: "unused" }),
      sessionId: "s-frozen",
      signal: new AbortController().signal,
    });
    await wrappedFrozen?.close?.();
    expect(frozenPlainClose).toHaveBeenCalledOnce();

    let liveAmbientKey = "ambient-initial";
    const instanceOnlyPlugin = configurableProvider({
      accountEnv: ["INSTANCE_ONLY_KEY"],
      ambient: true,
      catalog: () => [{ id: "m1", kind: "text", modelId: "m1" }],
      create: ({ id, models: catalog }) => ({
        provider: Object.freeze({
          available: true,
          id,
          languageModel: () => new MockLanguageModelV4(),
          models: [...catalog],
        }),
        textGenerator: {
          generate: async ({ modelId }) => ({ text: `ok:${modelId}` }),
          generateObject: async () => ({ output: {} as never, text: "{}" }),
        },
      }),
      id: "instance-only",
      label: "Instance Only",
      settings: z.strictObject({}),
    });
    const configModels = new Models();
    const store = new MemoryProviderStore();
    const config = new ProviderConfiguration({
      environment: { INSTANCE_ONLY_KEY: "ambient-initial" },
      liveEnv: () => ({ INSTANCE_ONLY_KEY: liveAmbientKey }),
      models: configModels,
      plugins: [instanceOnlyPlugin],
      store,
    });
    await config.load();
    await config.add(
      { id: "inst", plugin: "instance-only" },
      { scope: "machine" }
    );
    using instRoute = configModels.resolve("text", "inst/m1");
    expect(
      instRoute.open(),
      "frozen provider with own languageModel + instance-only textGenerator opens cleanly"
    ).toBeDefined();
    expect(
      await config.textGeneratorOf("inst")?.generate({ prompt: "hi" })
    ).toEqual({
      text: "ok:undefined",
    });
    expect(await instRoute.textGenerator?.generate({ prompt: "hi" })).toEqual({
      text: "ok:m1",
    });
    liveAmbientKey = "ambient-drifted";
    await expect(
      config.textGeneratorOf("inst")?.generate({ prompt: "hi" }),
      "instance-only textGeneratorOf enforces ambient account guard"
    ).rejects.toMatchObject({ code: "PROVIDER_ENVIRONMENT_CHANGED" });
    await expect(
      instRoute.textGenerator?.generate({ prompt: "hi" }),
      "instance-only Resolution.textGenerator enforces ambient account guard"
    ).rejects.toMatchObject({ code: "PROVIDER_ENVIRONMENT_CHANGED" });
    await config.dispose();
    await configModels.dispose();

    await models.dispose();
  });

  it("exports hardened localSpawn, writePrivateFileAtomic, and widened isolatedAccountDir for custom namespaces", async () => {
    const root = tempDir("marbles-local-seams-");
    const env = { FOUNDRY_HOME: root, HOME: root };

    const hermesA = isolatedAccountDir("hermes", "secret-1", env);
    const hermesA2 = isolatedAccountDir("hermes", "secret-1", env);
    const hermesB = isolatedAccountDir("hermes", "secret-2", env);
    const antigravity = isolatedAccountDir("antigravity-1", "secret-1", env);

    expect(hermesA).toBe(hermesA2);
    expect(hermesA).not.toBe(hermesB);
    expect(hermesA).not.toBe(antigravity);
    expect(hermesA).toContain("/accounts/hermes/");
    expect(antigravity).toContain("/accounts/antigravity-1/");
    // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode mask check for 0o700 private directory.
    expect(lstatSync(hermesA).mode & 0o777).toBe(0o700);

    for (const invalid of [
      "",
      "../evil",
      "a/b",
      "Hermes",
      "foo_bar",
      "foo bar",
      ".hidden",
    ]) {
      expect(
        () => isolatedAccountDir(invalid, "secret-1", env),
        `rejects invalid namespace "${invalid}"`
      ).toThrow("Invalid account namespace");
    }

    writePrivateFileAtomic(hermesA, "auth.json", '{"token":"v1"}\n');
    expect(readFileSync(join(hermesA, "auth.json"), "utf8")).toBe(
      '{"token":"v1"}\n'
    );
    // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode mask check for 0o600 private file.
    expect(lstatSync(join(hermesA, "auth.json")).mode & 0o777).toBe(0o600);
    writePrivateFileAtomic(hermesA, "auth.json", '{"token":"v2"}\n');
    expect(readFileSync(join(hermesA, "auth.json"), "utf8")).toBe(
      '{"token":"v2"}\n'
    );

    const symlinkTarget = join(root, "outside.txt");
    writeFileSync(symlinkTarget, "keep");
    symlinkSync(symlinkTarget, join(hermesA, "link.json"));
    expect(() =>
      writePrivateFileAtomic(hermesA, "link.json", "overwrite")
    ).toThrow("unsafe account file");

    for (const badName of ["", ".", "..", "a/b", "a\\b", "bad\0name"]) {
      expect(
        () => writePrivateFileAtomic(hermesA, badName, "x"),
        `rejects invalid fileName "${badName}"`
      ).toThrow("Invalid private file name");
    }

    const spawner = localSpawn({
      BASE_VAR: "base-wins",
      PATH: process.env.PATH ?? "",
    });
    const proc = await spawner(
      [
        process.execPath,
        "-e",
        "process.stdout.write(JSON.stringify({ base: process.env.BASE_VAR, extra: process.env.EXTRA_VAR }))",
      ],
      {
        cwd: root,
        env: { BASE_VAR: "driver-loses", EXTRA_VAR: "kept" },
        signal: new AbortController().signal,
      }
    );
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let stdout = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      stdout += decoder.decode(value, { stream: true });
    }
    const exit = await proc.exited;
    expect(exit.exitCode).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      base: "base-wins",
      extra: "kept",
    });
  });
});
