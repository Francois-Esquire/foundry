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
import type { HarnessTurnDriver, StreamPart } from "@foundry/agents/harness";
import { Models } from "@foundry/models";
import type { SandboxPipedProcess } from "@foundry/sandbox";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { codexSubscriptionTokens } from "~/host/guest/credentials";
import { FIRST_PARTY_DRIVERS } from "~/host/guest/drivers";
import { isolatedAccountDir, localSpawn } from "~/host/local/drivers";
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

const DEFAULT_PROFILE = {
  allowedTools: [],
  disallowedTools: [],
  maxSteps: 5,
  mode: "attended" as const,
  unresolved: "ask" as const,
};

function localDriverInput(
  cwd: string,
  env: Readonly<Record<string, string>>,
  overrides: {
    readonly agentId: string;
    readonly instructions?: string;
    readonly modelId: string;
    readonly sessionId: string;
  }
) {
  return {
    agentId: overrides.agentId,
    cwd,
    env,
    instructions: overrides.instructions ?? "",
    modelId: overrides.modelId,
    sessionId: overrides.sessionId,
    signal: new AbortController().signal,
  };
}

function runInput(
  input: string,
  sessionId: string,
  extra: Partial<Parameters<HarnessTurnDriver["run"]>[0]> = {}
): Parameters<HarnessTurnDriver["run"]>[0] {
  return {
    input,
    onActivity: async () => undefined,
    onSessionId: async () => undefined,
    onToolEvent: async () => undefined,
    permission: async () => ({ behavior: "deny", message: "unused" }),
    profile: DEFAULT_PROFILE,
    question: async () => ({ outcome: "declined", reason: "unused" }),
    sessionId,
    signal: new AbortController().signal,
    ...extra,
  };
}

async function withLocalDriver(
  execution:
    | {
        readonly env: Readonly<Record<string, string>>;
        readonly localDriver?: (
          i: ReturnType<typeof localDriverInput>
        ) => HarnessTurnDriver | Promise<HarnessTurnDriver>;
      }
    | undefined,
  root: string,
  overrides: Parameters<typeof localDriverInput>[2],
  run: (driver: HarnessTurnDriver) => Promise<void>,
  env = execution?.env ?? {}
): Promise<void> {
  if (!execution?.localDriver) {
    throw new Error(`Expected local driver for ${overrides.agentId}`);
  }
  const driver = await execution.localDriver(
    localDriverInput(root, env, overrides)
  );
  try {
    await run(driver);
  } finally {
    await driver.close?.();
  }
}

async function collectText(stream: AsyncIterable<StreamPart>): Promise<string> {
  let text = "";
  for await (const part of stream) {
    if (part.type === "text-delta") {
      text += part.text;
    }
  }
  return text;
}

function fakeSandboxProcess(
  onMessage: (
    msg: Record<string, unknown>,
    controls: { finish(): void; send(frame: unknown): void }
  ) => void
): SandboxPipedProcess {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const emitter = new EventEmitter();
  const { promise: exited, resolve: resolveExited } = Promise.withResolvers<{
    exitCode: number | null;
  }>();
  const finish = () => {
    stdout.end();
    stderr.end();
    emitter.emit("exit", 0, null);
    resolveExited({ exitCode: 0 });
  };
  const send = (frame: unknown) => {
    stdout.write(`${JSON.stringify(frame)}\n`);
  };
  let buf = "";
  stdin.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      if (line) {
        onMessage(JSON.parse(line) as Record<string, unknown>, {
          finish,
          send,
        });
      }
    }
  });
  return Object.assign(emitter, {
    exited,
    kill: finish,
    stderr,
    stdin,
    stdout,
  }) as unknown as SandboxPipedProcess;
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
    await withLocalDriver(
      codexExecution,
      root,
      {
        agentId: "agent-codex",
        instructions: "Be concise.",
        modelId: "gpt-6.1-sol",
        sessionId: "sess-codex",
      },
      async (codexDriver) => {
        expect(
          await collectText(
            await codexDriver.run(runInput("hello codex", "sess-codex"))
          )
        ).toBe("codex-local-ok");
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
      }
    );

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
      codexExecution.localDriver(
        localDriverInput(
          root,
          { ...codexExecution.env, HOME: symlinkHome },
          {
            agentId: "agent-codex-symlink",
            modelId: "gpt-6.1-sol",
            sessionId: "sess-symlink",
          }
        )
      ),
      "symlinked account directory is rejected before writing config or spawning CLI"
    ).rejects.toThrow("Refusing to use unsafe directory");

    const operatorFoundryRoot = join(root, "operator-foundry");
    const operatorMarbles = join(operatorFoundryRoot, "marbles");
    mkdirSync(operatorMarbles, { recursive: true });
    chmodSync(operatorFoundryRoot, 0o750);
    chmodSync(operatorMarbles, 0o750);
    const openCodexLocalDriver = codexExecution.localDriver;
    const codexIn = (env: Readonly<Record<string, string>>, suffix: string) =>
      openCodexLocalDriver(
        localDriverInput(root, env, {
          agentId: `agent-codex-${suffix}`,
          modelId: "gpt-6.1-sol",
          sessionId: `sess-${suffix}`,
        })
      );
    const concurrentDrivers = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        codexIn(
          { ...codexExecution.env, FOUNDRY_ROOT: operatorFoundryRoot },
          `concurrent-${index}`
        )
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
      codexIn(
        { ...codexExecution.env, FOUNDRY_ROOT: operatorFoundryRoot },
        "symlink-file"
      ),
      "symlinked config.toml target is rejected before atomic rename"
    ).rejects.toThrow("Refusing to overwrite unsafe file");

    const groupWritableRoot = join(root, "group-writable-foundry");
    mkdirSync(groupWritableRoot, { recursive: true });
    chmodSync(groupWritableRoot, 0o770);
    await expect(
      codexIn({ ...codexExecution.env, FOUNDRY_ROOT: groupWritableRoot }, "gw"),
      "group-writable FOUNDRY_ROOT is rejected without modifying its mode"
    ).rejects.toThrow("Refusing to use group- or world-writable directory");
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
    await (
      await codexIn(
        { ...codexExecution.env, FOUNDRY_ROOT: freshDaemonRoot },
        "fresh-umask"
      )
    ).close?.();
    await (
      await codexIn(
        { ...codexExecution.env, FOUNDRY_ROOT: existingGroupRoot },
        "existing-group"
      )
    ).close?.();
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
    await withLocalDriver(
      codexSubExec,
      root,
      {
        agentId: "agent-codex-sub",
        modelId: "gpt-6.1-sol",
        sessionId: "sess-codex-sub",
      },
      async (codexSubDriver) => {
        expect(
          await collectText(
            await codexSubDriver.run(runInput("hello sub", "sess-codex-sub"))
          )
        ).toBe("codex-local-ok");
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
      }
    );

    await withLocalDriver(
      codexSubExec,
      root,
      {
        agentId: "agent-codex-nonsub",
        modelId: "gpt-6.1-sol",
        sessionId: "sess-codex-nonsub",
      },
      async (codexNonSubDriver) => {
        await expect(
          codexNonSubDriver.run(runInput("should fail", "sess-codex-nonsub")),
          "subscription Codex driver rejects non-chatgpt account"
        ).rejects.toThrow("requires a signed-in ChatGPT subscription");
      },
      { ...(codexSubExec?.env ?? {}), FAKE_CODEX_ACCOUNT_TYPE: "apiKey" }
    );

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

    await withLocalDriver(
      piInstance.execution,
      root,
      {
        agentId: "agent-pi",
        instructions: "Help locally.",
        modelId: "anthropic/claude-sonnet-4-5",
        sessionId: "sess-pi",
      },
      async (piDriver) => {
        expect(
          await collectText(await piDriver.run(runInput("hello pi", "sess-pi")))
        ).toBe("pi-local-ok");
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
      }
    );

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
    if (!claudeExecution) {
      throw new Error("Expected Claude Code execution");
    }
    await withLocalDriver(
      claudeExecution,
      root,
      {
        agentId: "agent-claude",
        instructions: "Help locally.",
        modelId: "sonnet",
        sessionId: "sess-claude",
      },
      async (claudeDriver) => {
        expect(
          await collectText(
            await claudeDriver.run(
              runInput("hello claude", "sess-claude", {
                nativeSessionId: "11111111-1111-4111-8111-111111111111",
              })
            )
          )
        ).toBe("claude-local-ok");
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
      }
    );

    const guestSettings = (
      harness: "claude-code" | "pi",
      modelId: string,
      sessionId: string,
      container: Record<string, unknown>
    ) => ({
      agentId: `agent-${harness}-guest`,
      container: {
        commands: {
          exec: vi.fn(async () => ({ exitCode: 0, stderr: "", stdout: "" })),
        },
        env: {},
        files: { copyIn: vi.fn(async () => undefined) },
        ...container,
      } as never,
      harness,
      hostCwd: root,
      instructions: "",
      modelId,
      options: {} as never,
      provider: harness,
      sessionId,
      signal: new AbortController().signal,
      store: {} as never,
      write: () => undefined,
    });

    const guestClaudeRequests: {
      readonly argv: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
      initialize?: Record<string, unknown>;
    }[] = [];
    if (!claudeExecution.driver) {
      throw new Error("Expected Claude Code guest driver");
    }
    const guestClaudeDriver = await claudeExecution.driver({
      auth: { apiKey: "guest-anthropic-key", kind: "apiKey" },
      guest: {
        environment: {
          ANTHROPIC_API_KEY: "guest-anthropic-key",
          CLAUDE_CONFIG_DIR: "/state/claude",
        },
        executable: "/opt/foundry/bin/claude",
      },
      settings: guestSettings("claude-code", "sonnet", "sess-claude-guest", {
        processes: {
          spawn: vi.fn(async (argv, opts) => {
            const entry: {
              readonly argv: readonly string[];
              readonly env?: Readonly<Record<string, string>>;
              initialize?: Record<string, unknown>;
            } = { argv, env: opts?.environment };
            guestClaudeRequests.push(entry);
            return fakeSandboxProcess((msg, { finish, send }) => {
              if (
                msg.type === "control_request" &&
                (msg.request as Record<string, unknown> | null)?.subtype ===
                  "initialize"
              ) {
                entry.initialize = msg.request as Record<string, unknown>;
                send({
                  response: {
                    request_id: msg.request_id,
                    response: { commands: [], models: [] },
                    subtype: "success",
                  },
                  type: "control_response",
                });
              } else if (msg.type === "user") {
                send({
                  is_error: false,
                  result: "claude-guest-ok",
                  session_id: "22222222-2222-4222-8222-222222222222",
                  subtype: "success",
                  type: "result",
                });
                finish();
              }
            });
          }),
        },
      }),
    });
    try {
      expect(
        await collectText(
          await guestClaudeDriver.run(
            runInput("hello guest claude", "sess-claude-guest", {
              nativeSessionId: "22222222-2222-4222-8222-222222222222",
            })
          )
        )
      ).toBe("claude-guest-ok");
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
      ).toMatchObject({ systemPromptSnapshot: true });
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
      settings: guestSettings(
        "pi",
        "anthropic/claude-sonnet-4-5",
        "sess-pi-guest",
        {
          commands: {
            exec: vi.fn(async (argv: string[]) => {
              piGuestExecCalls.push(argv);
              return { exitCode: 0, stderr: "", stdout: "" };
            }),
          },
          files: {
            copyIn: vi.fn(async (files: Record<string, Uint8Array>) => {
              piGuestCopied.push(...Object.keys(files));
            }),
          },
          processes: {
            spawn: vi.fn(async () =>
              fakeSandboxProcess((msg, { finish, send }) => {
                if (msg.type === "get_state") {
                  send({
                    data: { sessionId: "pi-guest-1" },
                    id: msg.id,
                    success: true,
                    type: "response",
                  });
                } else if (msg.type === "prompt") {
                  send({
                    data: { disposition: "started" },
                    id: msg.id,
                    success: true,
                    type: "response",
                  });
                  send({ aborted: false, type: "agent_settled" });
                  finish();
                }
              })
            ),
          },
        }
      ),
    });
    const piGuestStream = await piGuestDriver.run(
      runInput("hello guest pi", "sess-pi-guest")
    );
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
      guarded.localDriver?.(
        localDriverInput(root, guarded.env, {
          agentId: "agent-claude",
          modelId: "sonnet",
          sessionId: "sess-drift",
        })
      ),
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

    const objSchema = z.object({
      key: z.string(),
      leak: z.string(),
      model: z.string(),
    });
    expect(
      (await claudeInstance.textGenerator?.generate({ prompt: "ping" }))?.text
    ).toBe("claude:claude-haiku-4-5:claude-scoped-key:clean");
    expect(
      (
        await claudeInstance.textGenerator?.generateObject({
          modelId: "sonnet",
          prompt: "ping",
          schema: objSchema,
        })
      )?.output
    ).toEqual({
      key: "claude-scoped-key",
      leak: "clean",
      model: "claude-sonnet-4-5",
    });

    const models = new Models({
      providers: [claudeInstance.provider, codexInstance.provider],
    });
    using codexRoute = models.resolve("text", "codex/sol");
    expect(
      (await codexRoute.textGenerator?.generate({ prompt: "ping" }))?.text
    ).toBe("codex:gpt-6.1-sol:codex-scoped-key:clean");
    expect(
      (
        await codexRoute.textGenerator?.generateObject({
          prompt: "ping",
          schema: objSchema,
        })
      )?.output
    ).toEqual({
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

    const emptyCaps: HarnessTurnDriver["capabilities"] = {
      deferredApprovals: true,
      interruption: true,
      nativeAutoReview: false,
      nativeCodingTools: true,
      nativeQuestions: false,
      resume: false,
      steering: false,
      supportedRuntimeModes: ["approval-required"],
    };
    const emptyStream = (): Promise<AsyncIterable<never>> =>
      Promise.resolve({
        [Symbol.asyncIterator]: () => ({
          next: () =>
            Promise.resolve({ done: true as const, value: undefined }),
        }),
      });
    const localLaunch = (sessionId: string) =>
      localDriverInput(root, {}, { agentId: "a", modelId: "m1", sessionId });

    class PrototypeDriver implements HarnessTurnDriver {
      readonly id = "proto";
      closed = false;
      interrupted = false;
      get capabilities() {
        return emptyCaps;
      }
      async close() {
        this.closed = true;
      }
      async interrupt() {
        this.interrupted = true;
      }
      run = emptyStream;
    }

    const protoInstance = new PrototypeDriver();
    const guardedProto = guardExecution(
      "proto-ambient",
      { env: {}, harness: "proto", localDriver: () => protoInstance },
      ["PROTO_KEY"],
      { PROTO_KEY: "a" },
      () => ({ PROTO_KEY: "a" })
    );
    const wrappedProto = await guardedProto.localDriver?.(localLaunch("s1"));
    expect(wrappedProto?.capabilities.interruption).toBe(true);
    await wrappedProto?.interrupt?.();
    await wrappedProto?.close?.();
    expect(
      [protoInstance.interrupted, protoInstance.closed],
      "guardExecution preserves prototype interrupt and close with receiver this"
    ).toEqual([true, true]);

    const frozenPlainClose = vi.fn(async () => undefined);
    const frozenPlainDriver: HarnessTurnDriver = Object.freeze({
      capabilities: emptyCaps,
      close: frozenPlainClose,
      id: "frozen-plain",
      run: emptyStream,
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
    const wrappedFrozen = await guardedFrozen.localDriver?.(
      localLaunch("s-frozen")
    );
    expect(
      wrappedFrozen?.capabilities.interruption,
      "guardDriver wraps frozen plain driver without Proxy invariant TypeError"
    ).toBe(true);
    await wrappedFrozen?.run(
      runInput("hi", "s-frozen", {
        profile: { ...DEFAULT_PROFILE, maxSteps: 1 },
      })
    );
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

  it("exports hardened localSpawn and widened isolatedAccountDir for custom namespaces", async () => {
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
    const stdout = await new Response(proc.stdout).text();
    expect((await proc.exited).exitCode).toBe(0);
    expect(JSON.parse(stdout)).toEqual({
      base: "base-wins",
      extra: "kept",
    });
  });
});
