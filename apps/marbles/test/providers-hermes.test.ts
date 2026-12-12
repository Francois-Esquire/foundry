import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { Authorization } from "@foundry/authorization";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import type { Container, SandboxPipedProcess } from "@foundry/sandbox";
import { tool } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  createHermesGuestDescriptor,
  createHermesGuestDriver,
  HERMES_PREBAKED_EXECUTABLE,
  HERMES_RESERVED_ENVIRONMENT,
} from "~/host/guest/hermes";
import { prepareGuest } from "~/host/guest/prepare";
import { TRANSPORT_TRUST_ENVIRONMENT } from "~/lib/managers/cli-harnesses";
import { createSandboxSession } from "~/lib/sandbox";
import { hermes } from "~/providers/hermes";

const GUEST_HERMES_HOME_PATTERN =
  /^\/var\/lib\/foundry\/sessions\/[0-9a-f]{64}\/hermes$/;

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

function fakeHermesAcpScript(logPath?: string): string {
  return `import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const logPath = ${JSON.stringify(logPath ?? null)};
const seen = {
  argv: process.argv.slice(2),
  env: {
    AMBIENT_SECRET: process.env.AMBIENT_SECRET ?? null,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
    HERMES_ACCEPT_HOOKS: process.env.HERMES_ACCEPT_HOOKS ?? null,
    HERMES_HOME: process.env.HERMES_HOME ?? null,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? null,
  },
  mcpServers: [],
  methods: [],
};
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  if (req.method) seen.methods.push({ method: req.method, params: req.params });
  if (req.method === "initialize") {
    send({
      id: req.id,
      jsonrpc: "2.0",
      result: {
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        agentInfo: { name: "hermes-agent", version: "0.9.0" },
        protocolVersion: 1,
      },
    });
  } else if (req.method === "session/new") {
    seen.mcpServers = req.params?.mcpServers ?? [];
    if (logPath) writeFileSync(logPath, JSON.stringify(seen));
    send({
      id: req.id,
      jsonrpc: "2.0",
      result: {
        models: {
          availableModels: [
            {
              description: "Provider: OpenRouter • current",
              modelId: "openrouter:anthropic/claude-sonnet-4.6",
              name: "anthropic/claude-sonnet-4.6",
            },
          ],
          currentModelId: "openrouter:anthropic/claude-sonnet-4.6",
        },
        sessionId: "hermes-local-1",
      },
    });
  } else if (req.method === "session/set_model") {
    send({ id: req.id, jsonrpc: "2.0", result: {} });
  } else if (req.method === "session/prompt") {
    if (logPath) writeFileSync(logPath, JSON.stringify(seen));
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: req.params.sessionId,
        update: {
          content: { text: "hermes-local-ok", type: "text" },
          sessionUpdate: "agent_message_chunk",
        },
      },
    });
    send({ id: req.id, jsonrpc: "2.0", result: { stopReason: "end_turn" } });
  }
}`;
}

function fakeSandboxContainer(options: {
  readonly containerEnv?: Record<string, string>;
  readonly executablePresent?: boolean;
  readonly onSpawn?: (
    argv: readonly string[],
    env: Readonly<Record<string, string>>
  ) => SandboxPipedProcess;
}) {
  const execCalls: string[][] = [];
  const present = options.executablePresent ?? true;
  const container = {
    commands: {
      exec: async (command: string[]) => {
        execCalls.push(command);
        if (command[0] === "mkdir") {
          return { exitCode: 0, stderr: "", stdout: "" };
        }
        if (
          command[0] === "test" &&
          (command[1] === "-f" || command[1] === "-x")
        ) {
          const ok = present && command[2] === HERMES_PREBAKED_EXECUTABLE;
          return { exitCode: ok ? 0 : 1, stderr: "", stdout: "" };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    },
    env: options.containerEnv ?? {},
    files: { copyIn: async () => undefined },
    id: "ctr-hermes-1",
    processes: options.onSpawn
      ? {
          spawn: async (
            argv: readonly string[],
            spawnOptions?: { readonly environment?: Record<string, string> }
          ) => options.onSpawn?.(argv, spawnOptions?.environment ?? {}),
        }
      : undefined,
    row: { id: "ctr-hermes-1", nativeId: "vm-hermes-1" },
  } as unknown as Container;
  return { container, execCalls };
}

function fakeGuestAcpProcess(): SandboxPipedProcess {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let exitedResolve: (value: { exitCode: number | null }) => void = () =>
    undefined;
  const exited = new Promise<{ exitCode: number | null }>((resolve) => {
    exitedResolve = resolve;
  });
  let buffer = "";
  const send = (msg: unknown) => {
    stdout.write(`${JSON.stringify(msg)}\n`);
  };
  stdin.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) {
        continue;
      }
      const req = JSON.parse(line) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (req.method === "initialize") {
        send({
          id: req.id,
          jsonrpc: "2.0",
          result: {
            agentCapabilities: { loadSession: true },
            agentInfo: { name: "hermes-agent", version: "0.9.0" },
            protocolVersion: 1,
          },
        });
      } else if (req.method === "session/new") {
        send({
          id: req.id,
          jsonrpc: "2.0",
          result: { sessionId: "hermes-guest-1" },
        });
      } else if (req.method === "session/prompt") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: req.params?.sessionId,
            update: {
              content: { text: "hermes-guest-ok", type: "text" },
              sessionUpdate: "agent_message_chunk",
            },
          },
        });
        send({
          id: req.id,
          jsonrpc: "2.0",
          result: { stopReason: "end_turn" },
        });
      }
    }
  });
  return Object.assign(emitter, {
    exited,
    kill: () => {
      exitedResolve({ exitCode: 0 });
      stdout.end();
      stderr.end();
      emitter.emit("exit", 0, "SIGTERM");
    },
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

describe("Marbles Hermes provider, local HERMES_HOME isolation, and fail-closed prebaked sandbox", () => {
  it("detects both hermes-acp and hermes, enforces settings, wires meteredAccount on apiKey, and isolates HERMES_HOME", async () => {
    const root = tempDir("marbles-hermes-detect-");
    const emptyBin = join(root, "empty-bin");
    const acpOnlyBin = join(root, "acp-only-bin");
    const cliOnlyBin = join(root, "cli-only-bin");
    const bothBin = join(root, "both-bin");
    mkdirSync(emptyBin);
    mkdirSync(acpOnlyBin);
    mkdirSync(cliOnlyBin);
    mkdirSync(bothBin);

    const acpBin = writeExecutable(
      join(acpOnlyBin, "hermes-acp"),
      fakeHermesAcpScript()
    );
    const cliLog = join(root, "cli-launch.json");
    const cliBin = writeExecutable(
      join(cliOnlyBin, "hermes"),
      fakeHermesAcpScript(cliLog)
    );
    const bothAcpBin = writeExecutable(
      join(bothBin, "hermes-acp"),
      fakeHermesAcpScript()
    );
    writeExecutable(join(bothBin, "hermes"), fakeHermesAcpScript());

    expect(hermes.detect?.({ env: { PATH: emptyBin } })).toBeNull();
    expect(hermes.diagnose?.({ env: { PATH: emptyBin } })).toContain(
      "hermes-acp or hermes"
    );
    expect(hermes.detect?.({ env: { PATH: acpOnlyBin } })).toEqual({});
    expect(hermes.detect?.({ env: { PATH: cliOnlyBin } })).toEqual({});
    expect(hermes.diagnose?.({ env: { PATH: cliOnlyBin } })).toBeUndefined();

    expect(
      () =>
        hermes.configure({
          apiKey: "OPENROUTER_API_KEY",
          hermesHome: join(root, "home"),
          id: "invalid",
        }),
      "rejects combining apiKey and hermesHome"
    ).toThrow('Invalid settings for "hermes"');
    const invalidParse = hermes.settings.safeParse({
      apiKey: "OPENROUTER_API_KEY",
      hermesHome: join(root, "home"),
    });
    expect(invalidParse.success).toBe(false);
    if (!invalidParse.success) {
      expect(invalidParse.error.issues[0]?.message).toBe(
        "Choose either apiKey or an existing Hermes home directory."
      );
    }

    const bothInstance = hermes.create({
      env: { HOME: root, PATH: bothBin },
      id: "hermes",
      models: [
        {
          id: "openrouter:anthropic/claude-sonnet-4.6",
          kind: "text",
          modelId: "openrouter:anthropic/claude-sonnet-4.6",
        },
      ],
      scope: "machine",
      settings: {},
    });
    expect(
      bothInstance.execution?.bin,
      "prefers standalone hermes-acp when both binaries exist"
    ).toBe(bothAcpBin);
    expect(
      bothInstance.usage,
      "omits meteredAccount when no explicit apiKey is configured"
    ).toBeUndefined();

    const hostHermesHome = join(root, ".hermes");
    mkdirSync(hostHermesHome, { recursive: true });
    writeFileSync(
      join(hostHermesHome, ".env"),
      "OPENROUTER_API_KEY=host-dotenv-secret\n"
    );
    const stateDbPath = join(hostHermesHome, "state.db");

    const isolatedLog = join(root, "isolated-launch.json");
    const isolatedBin = writeExecutable(
      join(root, "isolated-hermes-acp"),
      fakeHermesAcpScript(isolatedLog)
    );
    const isolatedEnv = {
      AMBIENT_SECRET: "ambient-must-not-leak",
      ANTHROPIC_API_KEY: "ambient-anthropic",
      FOUNDRY_ROOT: join(root, ".foundry"),
      HERMES_HOME: hostHermesHome,
      HOME: root,
      MY_HERMES_KEY: "explicit-openrouter-secret",
      OPENROUTER_API_KEY: "ambient-openrouter",
      PATH: acpOnlyBin,
    };
    const listed = await hermes.list?.({
      env: isolatedEnv,
      settings: { apiKey: "MY_HERMES_KEY", binPath: isolatedBin },
      signal: new AbortController().signal,
    });
    expect(listed?.map((m) => m.id)).toEqual([
      "openrouter:anthropic/claude-sonnet-4.6",
    ]);

    const listLaunch = JSON.parse(readFileSync(isolatedLog, "utf8")) as {
      argv: string[];
      env: Record<string, string | null>;
    };
    expect(listLaunch.argv).toEqual(["acp"]);
    expect(listLaunch.env.OPENROUTER_API_KEY).toBe(
      "explicit-openrouter-secret"
    );
    expect(listLaunch.env.ANTHROPIC_API_KEY).toBeNull();
    expect(listLaunch.env.HERMES_HOME).toContain("/accounts/hermes/");
    expect(listLaunch.env.HERMES_HOME).not.toBe(hostHermesHome);
    expect(existsSync(stateDbPath), "host ~/.hermes/state.db untouched").toBe(
      false
    );

    const apiKeyInstance = hermes.create({
      env: isolatedEnv,
      id: "hermes-api",
      models: [...(listed ?? [])],
      scope: "machine",
      settings: {
        apiKey: "MY_HERMES_KEY",
        binPath: cliBin,
        mcpTransport: "stdio",
      },
    });
    expect(apiKeyInstance.provider.available).toBe(true);
    expect(
      apiKeyInstance.usage,
      "wires meteredAccount when configured with apiKey"
    ).toBeDefined();
    expect(apiKeyInstance.usage?.name).toBe("hermes-api");

    const localDriver = await apiKeyInstance.execution?.localDriver?.({
      agentId: "coder",
      cwd: root,
      env: apiKeyInstance.execution.env,
      instructions: "Follow rules.",
      modelId: "openrouter:anthropic/claude-sonnet-4.6",
      sessionId: "sess-1",
      signal: new AbortController().signal,
    });
    expect(localDriver).toBeDefined();
    const turnStream = await localDriver?.run({
      input: "Hello Hermes",
      onActivity: async () => undefined,
      onSessionId: async () => undefined,
      onToolEvent: async () => undefined,
      permission: async () => ({ behavior: "allow" }),
      profile: {
        allowedTools: [],
        disallowedTools: [],
        maxSteps: 10,
        mode: "attended",
        unresolved: "ask",
      },
      question: async () => ({ outcome: "declined", reason: "No questions" }),
      sessionId: "sess-1",
      signal: new AbortController().signal,
      tools: {
        ping: tool({
          execute: async () => "pong",
          inputSchema: z.object({}),
        }),
      },
    });
    const parts: unknown[] = [];
    if (turnStream) {
      for await (const part of turnStream) {
        parts.push(part);
      }
    }
    expect(parts).toContainEqual(
      expect.objectContaining({ text: "hermes-local-ok", type: "text-delta" })
    );
    await localDriver?.close?.();

    const driverLaunch = JSON.parse(readFileSync(cliLog, "utf8")) as {
      argv: string[];
      env: Record<string, string | null>;
      mcpServers: { name: string; type?: string; command?: string }[];
    };
    expect(driverLaunch.argv, "hermes binary receives acp subcommand").toEqual([
      "acp",
    ]);
    expect(driverLaunch.env.HERMES_HOME).toContain("/accounts/hermes/");
    expect(driverLaunch.env.OPENROUTER_API_KEY).toBe(
      "explicit-openrouter-secret"
    );
    expect(
      driverLaunch.mcpServers,
      "respects stdio mcpTransport fallback"
    ).toEqual([
      expect.objectContaining({
        command: expect.any(String),
        name: "foundry",
      }),
    ]);

    const generated = await apiKeyInstance.textGenerator?.generate({
      prompt: "Ping",
    });
    expect(generated?.text).toBe("hermes-local-ok");

    const customHome = join(root, "custom-hermes-home");
    mkdirSync(customHome, { recursive: true });
    const homeInstance = hermes.create({
      env: {
        HOME: root,
        OPENROUTER_API_KEY: "ambient-must-be-stripped",
        PATH: acpOnlyBin,
      },
      id: "hermes-home",
      models: [...(listed ?? [])],
      scope: "machine",
      settings: { binPath: acpBin, hermesHome: customHome },
    });
    expect(homeInstance.execution?.env.HERMES_HOME).toBe(customHome);
    expect(homeInstance.execution?.env.OPENROUTER_API_KEY).toBeUndefined();
  });

  it("enforces fail-closed prebaked guest preparation, refuses host ~/.hermes/.env, and blocks host tools on sandbox mcpTransport acp", async () => {
    const guest = createHermesGuestDescriptor();
    expect(guest.provisioning).toBe("prebaked");
    expect(guest.prebakedExecutable).toBe("/opt/foundry/bin/hermes-acp");
    expect(guest.stateDir).toBe("hermes");
    expect(guest.reservedEnvironment).toEqual(HERMES_RESERVED_ENVIRONMENT);
    for (const key of [
      "HERMES_HOME",
      "HERMES_ACCEPT_HOOKS",
      "OPENROUTER_API_KEY",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GEMINI_API_KEY",
      "XAI_API_KEY",
      ...TRANSPORT_TRUST_ENVIRONMENT,
    ]) {
      expect(guest.reservedEnvironment).toContain(key);
    }

    const hostHome = tempDir("marbles-hermes-guest-host-");
    mkdirSync(join(hostHome, ".hermes"), { recursive: true });
    writeFileSync(
      join(hostHome, ".hermes", ".env"),
      "OPENROUTER_API_KEY=must-never-be-forwarded\n"
    );

    await expect(
      guest.authenticate?.({
        env: { HERMES_HOME: join(hostHome, ".hermes"), HOME: hostHome },
      }),
      "refuses host ~/.hermes/.env when no explicit API key is supplied"
    ).rejects.toThrow("require an explicit API key");

    await expect(
      guest.authenticate?.({ apiKey: "   ", env: {} }),
      "refuses blank API key"
    ).rejects.toThrow("require an explicit API key");

    await expect(
      guest.authenticate?.({ oauthToken: "oauth-tok" }),
      "refuses oauthToken"
    ).rejects.toThrow("do not support oauthToken");

    const hermesHomeGuest = createHermesGuestDescriptor({
      refuseAmbientEnv: true,
    });
    await expect(
      hermesHomeGuest.authenticate?.({
        env: { OPENROUTER_API_KEY: "ambient-key" },
      }),
      "hermesHome configuration refuses ambient key in sandbox without per-session apiKey"
    ).rejects.toThrow("require an explicit API key");

    const openrouterAuth = await guest.authenticate?.({
      env: { OPENROUTER_API_KEY: "or-sandbox-key" },
    });
    expect(openrouterAuth).toEqual({
      apiKey: "or-sandbox-key",
      envKey: "OPENROUTER_API_KEY",
      kind: "apiKey",
    });

    const anthropicGuest = createHermesGuestDescriptor({
      upstreamProvider: "anthropic",
    });
    await expect(
      anthropicGuest.authenticate?.({
        env: { OPENROUTER_API_KEY: "wrong-provider-key" },
      }),
      "configured upstreamProvider refuses unrelated provider key"
    ).rejects.toThrow("require an explicit API key");
    const anthropicAuth = await anthropicGuest.authenticate?.({
      env: { ANTHROPIC_API_KEY: "ant-sandbox-key" },
    });
    expect(anthropicAuth).toEqual({
      apiKey: "ant-sandbox-key",
      envKey: "ANTHROPIC_API_KEY",
      kind: "apiKey",
    });

    const missingBinary = fakeSandboxContainer({ executablePresent: false });
    await expect(
      prepareGuest(missingBinary.container, {
        auth: openrouterAuth,
        guest,
        harness: "hermes",
        sessionId: "sess-missing-bin",
        signal: new AbortController().signal,
      }),
      "fails closed when prebaked /opt/foundry/bin/hermes-acp is missing"
    ).rejects.toThrow(
      'Pre-baked guest CLI for "hermes" is missing or not executable'
    );

    const spawnedGuests: {
      argv: readonly string[];
      env: Readonly<Record<string, string>>;
    }[] = [];
    const presentBinary = fakeSandboxContainer({
      executablePresent: true,
      onSpawn: (argv, env) => {
        spawnedGuests.push({ argv, env });
        return fakeGuestAcpProcess();
      },
    });
    const prepared = await prepareGuest(presentBinary.container, {
      auth: openrouterAuth,
      guest,
      harness: "hermes",
      sessionId: "sess-present-bin",
      signal: new AbortController().signal,
    });
    expect(prepared.executable).toBe("/opt/foundry/bin/hermes-acp");
    expect(prepared.environment.HERMES_HOME).toMatch(GUEST_HERMES_HOME_PATTERN);
    expect(prepared.environment.HERMES_ACCEPT_HOOKS).toBe("0");
    expect(prepared.environment.OPENROUTER_API_KEY).toBe("or-sandbox-key");

    const poisonedContainer = fakeSandboxContainer({
      containerEnv: { HERMES_HOME: "/evil/hermes" },
      executablePresent: true,
    });
    const authorization = new Authorization({
      store: new MemoryAuthorizationStore(),
    });
    await expect(
      createSandboxSession({
        agentId: "coder",
        container: poisonedContainer.container,
        execution: {
          driver: createHermesGuestDriver(),
          env: { OPENROUTER_API_KEY: "or-sandbox-key" },
          guest,
          harness: "hermes",
        },
        harness: "hermes",
        hostCwd: hostHome,
        instructions: "Work.",
        modelId: "openrouter:anthropic/claude-sonnet-4.6",
        options: {
          authority: { authorization },
          sandbox: { image: "hermes-prebaked" } as never,
        },
        prepareGuest,
        provider: "hermes",
        sessionId: "sess-poisoned",
        signal: new AbortController().signal,
        store: new MemorySessionStore(),
        write: () => undefined,
      }),
      "rejects container defining reserved HERMES_HOME"
    ).rejects.toThrow("reserved variable(s): HERMES_HOME");

    const guestDriver = await createHermesGuestDriver()({
      auth: openrouterAuth as never,
      guest: prepared,
      settings: {
        agentId: "coder",
        container: presentBinary.container,
        execution: {
          env: {},
          guest,
          harness: "hermes",
        },
        harness: "hermes",
        hostCwd: hostHome,
        instructions: "Work.",
        modelId: "openrouter:anthropic/claude-sonnet-4.6",
        options: {
          authority: { authorization },
          sandbox: { image: "hermes-prebaked" } as never,
        },
        provider: "hermes",
        sessionId: "sess-present-bin",
        signal: new AbortController().signal,
        store: new MemorySessionStore(),
        write: () => undefined,
      },
    });

    await expect(
      guestDriver.run({
        input: "Use host tool",
        onActivity: async () => undefined,
        onSessionId: async () => undefined,
        onToolEvent: async () => undefined,
        permission: async () => ({ behavior: "allow" }),
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 10,
          mode: "attended",
          unresolved: "ask",
        },
        question: async () => ({ outcome: "declined", reason: "No questions" }),
        sessionId: "sess-present-bin",
        signal: new AbortController().signal,
        tools: {
          delegate: tool({
            execute: async () => "ok",
            inputSchema: z.object({}),
          }),
        },
      }),
      "sandbox guest driver fails closed when host tools are attached without mcpCapabilities.acp"
    ).rejects.toThrow('mcpTransport "acp"');

    const zeroToolsStream = await guestDriver.run({
      input: "No host tools",
      onActivity: async () => undefined,
      onSessionId: async () => undefined,
      onToolEvent: async () => undefined,
      permission: async () => ({ behavior: "allow" }),
      profile: {
        allowedTools: [],
        disallowedTools: [],
        maxSteps: 10,
        mode: "attended",
        unresolved: "ask",
      },
      question: async () => ({ outcome: "declined", reason: "No questions" }),
      sessionId: "sess-present-bin",
      signal: new AbortController().signal,
    });
    const guestParts: unknown[] = [];
    for await (const part of zeroToolsStream) {
      guestParts.push(part);
    }
    expect(guestParts).toContainEqual(
      expect.objectContaining({ text: "hermes-guest-ok", type: "text-delta" })
    );
    expect(spawnedGuests[0]?.argv).toEqual(["/opt/foundry/bin/hermes-acp"]);
    expect(spawnedGuests[0]?.env.HERMES_ACCEPT_HOOKS).toBe("0");
    expect(spawnedGuests[0]?.env.OPENROUTER_API_KEY).toBe("or-sandbox-key");
    await guestDriver.close?.();
  });
});
