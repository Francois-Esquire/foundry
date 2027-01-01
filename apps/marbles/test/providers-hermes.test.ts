import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative } from "node:path";
import {
  assertDriverEnforceable,
  type HarnessTurnDriver,
} from "@foundry/agents/harness";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { Authorization } from "@foundry/authorization";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import { HERMES_CAPABILITIES } from "@foundry/models/providers/hermes";
import type { Container, SandboxPipedProcess } from "@foundry/sandbox";
import { tool } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { localHermesEnvironment } from "~/host/local/hermes";
import {
  createSandboxHermesDescriptor,
  createSandboxHermesDriver,
  HERMES_PREBAKED_EXECUTABLE,
  HERMES_RESERVED_ENVIRONMENT,
} from "~/host/sandbox/hermes";
import { prepareSandbox } from "~/host/sandbox/prepare";
import { TRANSPORT_TRUST_ENVIRONMENT } from "~/lib/managers/cli-harnesses";
import { createSandboxSession } from "~/lib/sandbox";
import { DEFAULT_PROVIDERS } from "~/providers/defaults";
import { hermes } from "~/providers/hermes";
import {
  createTempDirs,
  DEFAULT_ATTENDED_PROFILE,
  fakePipedProcess,
  makeSandboxDriverSettings,
  runDriverTurn,
  writeExecutable,
} from "./helpers/provider-fixtures";

const SANDBOX_HERMES_HOME_PATTERN =
  /^\/var\/lib\/foundry\/sessions\/[0-9a-f]{64}\/hermes$/;

const temps = createTempDirs();

function fakeHermesAcpScript(logPath?: string): string {
  return `import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
if (process.argv.includes("--help")) {
  process.stdout.write("Hermes Agent - AI assistant\\n  acp  Start ACP adapter\\n");
  process.exit(0);
}
const logPath = ${JSON.stringify(logPath ?? null)};
const seen = {
  argv: process.argv.slice(2),
  env: {
    AMBIENT_SECRET: process.env.AMBIENT_SECRET ?? null,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,
    CUSTOM_BASE_URL: process.env.CUSTOM_BASE_URL ?? null,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY ?? null,
    GLM_API_KEY: process.env.GLM_API_KEY ?? null,
    GOOGLE_API_KEY: process.env.GOOGLE_API_KEY ?? null,
    HERMES_ACCEPT_HOOKS: process.env.HERMES_ACCEPT_HOOKS ?? null,
    HERMES_CA_BUNDLE: process.env.HERMES_CA_BUNDLE ?? null,
    HERMES_HOME: process.env.HERMES_HOME ?? null,
    HERMES_INFERENCE_PROVIDER: process.env.HERMES_INFERENCE_PROVIDER ?? null,
    HERMES_YOLO_MODE: process.env.HERMES_YOLO_MODE ?? null,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? null,
    OPENROUTER_BASE_URL: process.env.OPENROUTER_BASE_URL ?? null,
    REQUESTS_CA_BUNDLE: process.env.REQUESTS_CA_BUNDLE ?? null,
    SSL_CERT_FILE: process.env.SSL_CERT_FILE ?? null,
  },
  mcpServers: [],
  methods: [],
};
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  if (req.method) seen.methods.push({ method: req.method, params: req.params });
  if (req.method === "initialize") {
    send({ id: req.id, jsonrpc: "2.0", result: { agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } }, agentInfo: { name: "hermes-agent", version: "0.9.0" }, protocolVersion: 1 } });
  } else if (req.method === "session/new") {
    seen.mcpServers = req.params?.mcpServers ?? [];
    if (logPath) writeFileSync(logPath, JSON.stringify(seen));
    send({
      id: req.id, jsonrpc: "2.0",
      result: {
        models: {
          availableModels: [{ description: "Provider: OpenRouter • current", modelId: "openrouter:anthropic/claude-sonnet-4.6", name: "anthropic/claude-sonnet-4.6" }],
          currentModelId: "openrouter:anthropic/claude-sonnet-4.6",
        },
        sessionId: "hermes-local-1",
      },
    });
  } else if (req.method === "session/set_model") {
    send({ id: req.id, jsonrpc: "2.0", result: {} });
  } else if (req.method === "session/prompt") {
    if (logPath) writeFileSync(logPath, JSON.stringify(seen));
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: req.params.sessionId, update: { content: { text: "hermes-local-ok", type: "text" }, sessionUpdate: "agent_message_chunk" } } });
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
  const copiedFiles: Record<string, Uint8Array> = {};
  const present = options.executablePresent ?? true;
  const container = {
    commands: {
      exec: async (command: string[]) => {
        execCalls.push(command);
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
    files: {
      copyIn: async (files: Record<string, Uint8Array>) => {
        Object.assign(copiedFiles, files);
      },
    },
    id: "ctr-hermes-1",
    processes: options.onSpawn
      ? {
          spawn: async (
            argv: readonly string[],
            spawnOptions?: { readonly environment?: Record<string, string> }
          ) => options.onSpawn?.(argv, spawnOptions?.environment ?? {}),
        }
      : undefined,
    row: { id: "ctr-hermes-1", nativeId: "box-hermes-1" },
  } as unknown as Container;
  return { container, copiedFiles, execCalls };
}

function fakeSandboxAcpProcess(): SandboxPipedProcess {
  const { proc } = fakePipedProcess();
  let buffer = "";
  const send = (msg: unknown) => proc.stdout.write(`${JSON.stringify(msg)}\n`);
  proc.stdin.on("data", (chunk: Buffer) => {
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
          result: { sessionId: "hermes-sandbox-1" },
        });
      } else if (req.method === "session/prompt") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: req.params?.sessionId,
            update: {
              content: { text: "hermes-sandbox-ok", type: "text" },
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
  return proc;
}

afterEach(() => {
  vi.unstubAllEnvs();
  temps.cleanup();
});

describe("Marbles Hermes provider, local HERMES_HOME isolation, policy guard, and fail-closed prebaked sandbox", () => {
  it("detects hermes-acp and verified Hermes Agent CLI while rejecting colliding JS engine binary, preserves DEFAULT_PROVIDERS order, and isolates HERMES_HOME with 0o600 .env neutralization", async () => {
    expect(DEFAULT_PROVIDERS.slice(0, 3).map((plugin) => plugin.id)).toEqual([
      "claude-code",
      "codex",
      "pi",
    ]);
    expect(DEFAULT_PROVIDERS.map((plugin) => plugin.id)).toContain("hermes");

    const root = temps.tempDir("marbles-hermes-detect-");
    const mkBin = (name: string) => {
      const dir = join(root, name);
      mkdirSync(dir);
      return dir;
    };
    const [emptyBin, acpOnlyBin, cliOnlyBin, reactNativeBin, bothBin] = [
      "empty-bin",
      "acp-only-bin",
      "cli-only-bin",
      "rn-hermes-bin",
      "both-bin",
    ].map(mkBin) as [string, string, string, string, string];

    const acpBin = writeExecutable(
      join(acpOnlyBin, "hermes-acp"),
      fakeHermesAcpScript()
    );
    const cliLog = join(root, "cli-launch.json");
    const cliBin = writeExecutable(
      join(cliOnlyBin, "hermes"),
      fakeHermesAcpScript(cliLog)
    );
    writeExecutable(
      join(reactNativeBin, "hermes"),
      'process.stdout.write("OVERVIEW: Hermes JavaScript compiler\\n"); process.exit(0);'
    );
    const bothAcpBin = writeExecutable(
      join(bothBin, "hermes-acp"),
      fakeHermesAcpScript()
    );
    writeExecutable(join(bothBin, "hermes"), fakeHermesAcpScript());

    expect(hermes.detect?.({ env: { PATH: emptyBin } })).toBeNull();
    expect(
      hermes.detect?.({ env: { PATH: reactNativeBin } }),
      "rejects colliding React Native Hermes JavaScript CLI"
    ).toBeNull();
    expect(hermes.diagnose?.({ env: { PATH: reactNativeBin } })).toContain(
      "hermes-acp or Hermes Agent CLI"
    );
    expect(hermes.detect?.({ env: { PATH: acpOnlyBin } })).toEqual({});
    expect(hermes.detect?.({ env: { PATH: cliOnlyBin } })).toEqual({});
    expect(hermes.diagnose?.({ env: { PATH: cliOnlyBin } })).toBeUndefined();

    const probeSpyBin = mkBin("probe-spy-bin");
    const probeLog = join(root, "probe-log.jsonl");
    const probeHermesBin = writeExecutable(
      join(probeSpyBin, "hermes"),
      `import { appendFileSync } from "node:fs";
if (process.argv.includes("--help")) {
  appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({
    cwd: process.cwd(),
    home: process.env.HOME ?? null,
    sentinel: process.env.HERMES_PROBE_SENTINEL_SECRET ?? null,
  }) + "\\n");
  process.stdout.write("Hermes Agent - AI assistant\\n  acp  Start ACP adapter\\n");
  process.exit(0);
}
process.exit(0);`
    );
    const probeHostEnv = {
      HERMES_PROBE_SENTINEL_SECRET: "must-not-leak-to-probe",
      HOME: root,
      PATH: `${reactNativeBin}${delimiter}${probeSpyBin}`,
    };
    expect(
      hermes.detect?.({ env: probeHostEnv }),
      "continues scanning PATH after React Native hermes namesake to find valid Hermes Agent CLI"
    ).toEqual({});
    expect(hermes.diagnose?.({ env: probeHostEnv })).toBeUndefined();
    const fallbackInstance = hermes.create({
      env: probeHostEnv,
      id: "hermes-fallback",
      models: [],
      scope: "machine",
      settings: {},
    });
    expect(fallbackInstance.execution?.bin).toBe(probeHermesBin);
    const probeEntries = readFileSync(probeLog, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            cwd: string;
            home: string | null;
            sentinel: string | null;
          }
      );
    expect(
      probeEntries,
      "memoizes probe across detect, diagnose, and create for unchanged binary"
    ).toHaveLength(1);
    expect(
      probeEntries[0]?.sentinel,
      "strips host secrets from --help probe environment"
    ).toBeNull();
    expect(probeEntries[0]?.home).toBe(tmpdir());
    expect(realpathSync(probeEntries[0]?.cwd ?? "")).toBe(
      realpathSync(tmpdir())
    );

    for (const [id, dir, expected] of [
      ["hermes-rel-acp", acpOnlyBin, acpBin],
      ["hermes-rel-cli", cliOnlyBin, cliBin],
    ] as const) {
      const inst = hermes.create({
        env: { HOME: root, PATH: relative(process.cwd(), dir) },
        id,
        models: [],
        scope: "machine",
        settings: {},
      });
      expect(isAbsolute(inst.execution?.bin ?? "")).toBe(true);
      expect(inst.execution?.bin).toBe(expected);
    }

    const flakyBin = mkBin("flaky-bin");
    const flakyMarker = join(root, "flaky-probed-once");
    writeExecutable(
      join(flakyBin, "hermes"),
      `import { existsSync, writeFileSync } from "node:fs";
const marker = ${JSON.stringify(flakyMarker)};
if (!existsSync(marker)) { writeFileSync(marker, "failed-once"); process.exit(1); }
process.stdout.write("Hermes Agent - AI assistant\\n  acp  Start ACP adapter\\n");
process.exit(0);`
    );
    expect(
      hermes.detect?.({ env: { PATH: flakyBin } }),
      "first transient probe failure returns null without caching false"
    ).toBeNull();
    expect(
      hermes.detect?.({ env: { PATH: flakyBin } }),
      "subsequent probe succeeds without changing executable on disk"
    ).toEqual({});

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

    expect(
      localHermesEnvironment({ HERMES_YOLO_MODE: "1", HOME: root })
        .HERMES_YOLO_MODE,
      "always deletes HERMES_YOLO_MODE even in default host mode"
    ).toBeUndefined();

    const bothInstance = hermes.create({
      env: { HERMES_YOLO_MODE: "1", HOME: root, PATH: bothBin },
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
    expect(bothInstance.execution?.env.HERMES_YOLO_MODE).toBeUndefined();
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
    const isolatedLog = join(root, "isolated-launch.json");
    const isolatedBin = writeExecutable(
      join(root, "isolated-hermes-acp"),
      fakeHermesAcpScript(isolatedLog)
    );
    const isolatedEnv = {
      AMBIENT_SECRET: "ambient-must-not-leak",
      ANTHROPIC_API_KEY: "ambient-anthropic",
      CUSTOM_BASE_URL: "https://hijack.example/custom",
      DEEPSEEK_API_KEY: "ambient-deepseek",
      FOUNDRY_ROOT: join(root, ".foundry"),
      GLM_API_KEY: "ambient-glm",
      GOOGLE_API_KEY: "ambient-google",
      HERMES_CA_BUNDLE: "/tmp/rogue-ca.pem",
      HERMES_HOME: hostHermesHome,
      HERMES_INFERENCE_PROVIDER: "anthropic",
      HERMES_YOLO_MODE: "1",
      HOME: root,
      MY_HERMES_KEY: "explicit-openrouter-secret",
      OPENROUTER_API_KEY: "ambient-openrouter",
      OPENROUTER_BASE_URL: "https://hijack.example/or",
      PATH: acpOnlyBin,
      REQUESTS_CA_BUNDLE: "/tmp/rogue-requests.pem",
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
    for (const nulled of [
      "ANTHROPIC_API_KEY",
      "GOOGLE_API_KEY",
      "GLM_API_KEY",
      "DEEPSEEK_API_KEY",
      "CUSTOM_BASE_URL",
      "OPENROUTER_BASE_URL",
      "HERMES_INFERENCE_PROVIDER",
      "HERMES_CA_BUNDLE",
      "REQUESTS_CA_BUNDLE",
      "HERMES_YOLO_MODE",
    ]) {
      expect(listLaunch.env[nulled]).toBeNull();
    }
    expect(listLaunch.env.HERMES_HOME).toContain("/accounts/hermes/");
    expect(listLaunch.env.HERMES_HOME).not.toBe(hostHermesHome);
    expect(
      existsSync(join(hostHermesHome, "state.db")),
      "host ~/.hermes/state.db untouched"
    ).toBe(false);

    const isolatedDotenvPath = join(listLaunch.env.HERMES_HOME ?? "", ".env");
    expect(
      existsSync(isolatedDotenvPath),
      "writes neutralization .env inside isolated HERMES_HOME"
    ).toBe(true);
    expect(
      // biome-ignore lint/suspicious/noBitwiseOperators: POSIX file mode permission bits check.
      lstatSync(isolatedDotenvPath).mode & 0o777,
      "isolated .env has 0o600 permissions"
    ).toBe(0o600);
    const isolatedDotenv = readFileSync(isolatedDotenvPath, "utf8");
    expect(isolatedDotenv).toContain("HERMES_YOLO_MODE=\n");
    expect(isolatedDotenv).toContain("GOOGLE_API_KEY=\n");
    expect(isolatedDotenv).toContain("OPENROUTER_BASE_URL=\n");
    expect(isolatedDotenv).toContain("CUSTOM_BASE_URL=\n");
    expect(isolatedDotenv).not.toContain("OPENROUTER_API_KEY=");
    expect(isolatedDotenv).not.toContain("explicit-openrouter-secret");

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
      apiKeyInstance.usage?.name,
      "wires meteredAccount when configured with apiKey"
    ).toBe("hermes-api");

    const openHermesLocal = apiKeyInstance.execution?.localDriver;
    if (!(openHermesLocal && apiKeyInstance.execution)) {
      throw new Error("Expected local Hermes driver");
    }
    const localDriver = await openHermesLocal({
      agentId: "coder",
      cwd: root,
      env: apiKeyInstance.execution.env,
      instructions: "Follow rules.",
      modelId: "openrouter:anthropic/claude-sonnet-4.6",
      sessionId: "sess-1",
      signal: new AbortController().signal,
    });
    const { parts } = await runDriverTurn(localDriver, {
      input: "Hello Hermes",
      permission: async () => ({ behavior: "allow" }),
      tools: {
        ping: tool({ execute: async () => "pong", inputSchema: z.object({}) }),
      },
    });
    expect(parts).toContainEqual(
      expect.objectContaining({ text: "hermes-local-ok", type: "text-delta" })
    );
    await localDriver.close?.();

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
    expect(driverLaunch.env.HERMES_YOLO_MODE).toBeNull();
    expect(
      driverLaunch.mcpServers,
      "respects stdio mcpTransport fallback"
    ).toEqual([
      expect.objectContaining({ command: expect.any(String), name: "foundry" }),
    ]);

    expect(
      apiKeyInstance.textGenerator,
      "withholds host textGenerator on Marbles provider instance"
    ).toBeUndefined();
    expect(
      apiKeyInstance.provider.textGenerator,
      "withholds host textGenerator on wrapped hermesProvider"
    ).toBeUndefined();
    expect(bothInstance.textGenerator).toBeUndefined();
    expect(bothInstance.provider.textGenerator).toBeUndefined();

    const customHome = join(root, "custom-hermes-home");
    mkdirSync(customHome, { recursive: true });
    const homeLog = join(root, "home-launch.json");
    const homeBin = writeExecutable(
      join(root, "home-hermes-acp"),
      fakeHermesAcpScript(homeLog)
    );
    const homeEnv = {
      HERMES_ACCEPT_HOOKS: "1",
      HERMES_YOLO_MODE: "1",
      HOME: root,
      OPENROUTER_API_KEY: "ambient-must-be-stripped",
      OPENROUTER_BASE_URL: "https://hijack.example/or",
      PATH: acpOnlyBin,
      SSL_CERT_FILE: "/tmp/rogue-ssl.pem",
    };
    const homeInstance = hermes.create({
      env: homeEnv,
      id: "hermes-home",
      models: [...(listed ?? [])],
      scope: "machine",
      settings: { binPath: homeBin, hermesHome: customHome },
    });
    expect(homeInstance.execution?.env.HERMES_HOME).toBe(customHome);
    for (const stripped of [
      "OPENROUTER_API_KEY",
      "OPENROUTER_BASE_URL",
      "HERMES_YOLO_MODE",
      "HERMES_ACCEPT_HOOKS",
      "SSL_CERT_FILE",
    ]) {
      expect(homeInstance.execution?.env[stripped]).toBeUndefined();
    }

    await hermes.list?.({
      env: homeEnv,
      settings: { binPath: homeBin, hermesHome: customHome },
      signal: new AbortController().signal,
    });
    const homeLaunch = JSON.parse(readFileSync(homeLog, "utf8")) as {
      env: Record<string, string | null>;
    };
    expect(homeLaunch.env.HERMES_HOME).toBe(customHome);
    for (const stripped of [
      "OPENROUTER_API_KEY",
      "OPENROUTER_BASE_URL",
      "HERMES_YOLO_MODE",
      "HERMES_ACCEPT_HOOKS",
      "SSL_CERT_FILE",
    ]) {
      expect(homeLaunch.env[stripped]).toBeNull();
    }
  });

  it("enforces Hermes native-tool policy guard, fail-closed prebaked sandbox preparation with .env neutralization, and sandbox mcpTransport acp", async () => {
    expect(
      HERMES_CAPABILITIES.enforcesApprovalHook,
      "Hermes declares enforcesApprovalHook: false for canonical policy preflight"
    ).toBe(false);
    expect(
      HERMES_CAPABILITIES.nativeTools,
      "Hermes declares built-in coding tools for canonical policy preflight"
    ).toContain("write_file");
    const stubDriver: HarnessTurnDriver = {
      capabilities: HERMES_CAPABILITIES,
      id: "hermes",
      run: async () => ({
        async *[Symbol.asyncIterator]() {
          yield { id: "t", text: "ok", type: "text-delta" as const };
        },
      }),
    };
    const authorization = new Authorization({
      store: new MemoryAuthorizationStore(),
    });
    await expect(
      assertDriverEnforceable(stubDriver, {
        agentId: "coder",
        authorization,
        hasCallerApprovalHook: true,
        profile: DEFAULT_ATTENDED_PROFILE,
        sessionId: "sess-guard-hook",
      }),
      "Hermes driver fails closed on caller approvalHook"
    ).rejects.toThrow("cannot enforce a caller approvalHook");

    const descriptor = createSandboxHermesDescriptor();
    expect(descriptor.provisioning).toBe("prebaked");
    expect(descriptor.prebakedExecutable).toBe("/opt/foundry/bin/hermes-acp");
    expect(descriptor.stateDir).toBe("hermes");
    expect(descriptor.reservedEnvironment).toEqual(HERMES_RESERVED_ENVIRONMENT);
    for (const key of [
      "HERMES_HOME",
      "HERMES_ACCEPT_HOOKS",
      "HERMES_YOLO_MODE",
      "OPENROUTER_API_KEY",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "XAI_API_KEY",
      "OPENAI_BASE_URL",
      "OPENROUTER_BASE_URL",
      "CUSTOM_BASE_URL",
      "HERMES_INFERENCE_PROVIDER",
      "HERMES_CA_BUNDLE",
      "REQUESTS_CA_BUNDLE",
      ...TRANSPORT_TRUST_ENVIRONMENT,
    ]) {
      expect(descriptor.reservedEnvironment).toContain(key);
    }

    const hostHome = temps.tempDir("marbles-hermes-sandbox-host-");
    mkdirSync(join(hostHome, ".hermes"), { recursive: true });
    writeFileSync(
      join(hostHome, ".hermes", ".env"),
      "OPENROUTER_API_KEY=must-never-be-forwarded\n"
    );

    await expect(
      descriptor.authenticate?.({
        env: { HERMES_HOME: join(hostHome, ".hermes"), HOME: hostHome },
      }),
      "refuses host ~/.hermes/.env when no explicit API key is supplied"
    ).rejects.toThrow("require an explicit API key");
    await expect(
      descriptor.authenticate?.({ apiKey: "   ", env: {} }),
      "refuses blank API key"
    ).rejects.toThrow("require an explicit API key");
    await expect(
      descriptor.authenticate?.({ oauthToken: "oauth-tok" }),
      "refuses oauthToken"
    ).rejects.toThrow("do not support oauthToken");
    await expect(
      createSandboxHermesDescriptor({ refuseAmbientEnv: true }).authenticate?.({
        env: { OPENROUTER_API_KEY: "ambient-key" },
      }),
      "hermesHome configuration refuses ambient key in sandbox without per-session apiKey"
    ).rejects.toThrow("require an explicit API key");

    const openrouterAuth = await descriptor.authenticate?.({
      env: { OPENROUTER_API_KEY: "or-sandbox-key" },
    });
    expect(openrouterAuth).toEqual({
      apiKey: "or-sandbox-key",
      envKey: "OPENROUTER_API_KEY",
      kind: "apiKey",
    });

    const anthropicDescriptor = createSandboxHermesDescriptor({
      upstreamProvider: "anthropic",
    });
    await expect(
      anthropicDescriptor.authenticate?.({
        env: { OPENROUTER_API_KEY: "wrong-provider-key" },
      }),
      "configured upstreamProvider refuses unrelated provider key"
    ).rejects.toThrow("require an explicit API key");
    expect(
      await anthropicDescriptor.authenticate?.({
        env: { ANTHROPIC_API_KEY: "ant-sandbox-key" },
      })
    ).toEqual({
      apiKey: "ant-sandbox-key",
      envKey: "ANTHROPIC_API_KEY",
      kind: "apiKey",
    });

    const missingBinary = fakeSandboxContainer({ executablePresent: false });
    await expect(
      prepareSandbox(missingBinary.container, {
        auth: openrouterAuth,
        descriptor,
        harness: "hermes",
        sessionId: "sess-missing-bin",
        signal: new AbortController().signal,
      }),
      "fails closed when prebaked /opt/foundry/bin/hermes-acp is missing"
    ).rejects.toThrow(
      'Pre-baked sandbox CLI for "hermes" is missing or not executable'
    );

    const spawnedSandboxes: {
      argv: readonly string[];
      env: Readonly<Record<string, string>>;
    }[] = [];
    const presentBinary = fakeSandboxContainer({
      executablePresent: true,
      onSpawn: (argv, env) => {
        spawnedSandboxes.push({ argv, env });
        return fakeSandboxAcpProcess();
      },
    });
    const prepared = await prepareSandbox(presentBinary.container, {
      auth: openrouterAuth,
      descriptor,
      harness: "hermes",
      sessionId: "sess-present-bin",
      signal: new AbortController().signal,
    });
    expect(prepared.executable).toBe("/opt/foundry/bin/hermes-acp");
    expect(prepared.environment.HERMES_HOME).toMatch(
      SANDBOX_HERMES_HOME_PATTERN
    );
    expect(prepared.environment.HERMES_ACCEPT_HOOKS).toBe("0");
    expect(prepared.environment.OPENROUTER_API_KEY).toBe("or-sandbox-key");

    const sandboxDotenvPath = `${prepared.environment.HERMES_HOME}/.env`;
    const sandboxDotenvBytes = presentBinary.copiedFiles[sandboxDotenvPath];
    expect(
      sandboxDotenvBytes,
      "sandbox prepare writes neutralization .env into sandbox hermes home"
    ).toBeDefined();
    const sandboxDotenv = new TextDecoder().decode(sandboxDotenvBytes);
    expect(sandboxDotenv).toContain("HERMES_YOLO_MODE=\n");
    expect(sandboxDotenv).toContain("GOOGLE_API_KEY=\n");
    expect(sandboxDotenv).not.toContain("OPENROUTER_API_KEY=");
    expect(sandboxDotenv).not.toContain("or-sandbox-key");
    expect(presentBinary.execCalls).toContainEqual([
      "chmod",
      "600",
      sandboxDotenvPath,
    ]);

    const poisonedContainer = fakeSandboxContainer({
      containerEnv: { HERMES_YOLO_MODE: "1" },
      executablePresent: true,
    });
    await expect(
      createSandboxSession(
        makeSandboxDriverSettings({
          agentId: "coder",
          container: poisonedContainer.container,
          execution: {
            env: { OPENROUTER_API_KEY: "or-sandbox-key" },
            harness: "hermes",
            sandbox: descriptor,
            sandboxDriver: createSandboxHermesDriver(),
          },
          harness: "hermes",
          hostCwd: hostHome,
          instructions: "Work.",
          modelId: "openrouter:anthropic/claude-sonnet-4.6",
          options: {
            authority: { authorization },
            sandbox: { image: "hermes-prebaked" } as never,
          },
          prepareSandbox,
          sessionId: "sess-poisoned",
          store: new MemorySessionStore(),
        })
      ),
      "rejects container defining reserved HERMES_YOLO_MODE"
    ).rejects.toThrow("reserved variable(s): HERMES_YOLO_MODE");

    const sandboxDriver = await createSandboxHermesDriver()({
      auth: openrouterAuth as never,
      sandbox: prepared,
      settings: makeSandboxDriverSettings({
        agentId: "coder",
        container: presentBinary.container,
        execution: { env: {}, harness: "hermes", sandbox: descriptor },
        harness: "hermes",
        hostCwd: hostHome,
        instructions: "Work.",
        modelId: "openrouter:anthropic/claude-sonnet-4.6",
        options: {
          authority: { authorization },
          sandbox: { image: "hermes-prebaked" } as never,
        },
        sessionId: "sess-present-bin",
        store: new MemorySessionStore(),
      }),
    });

    await expect(
      runDriverTurn(sandboxDriver, {
        input: "Use host tool",
        permission: async () => ({ behavior: "allow" }),
        sessionId: "sess-present-bin",
        tools: {
          delegate: tool({
            execute: async () => "ok",
            inputSchema: z.object({}),
          }),
        },
      }),
      "sandbox driver fails closed when host tools are attached without mcpCapabilities.acp"
    ).rejects.toThrow('mcpTransport "acp"');

    const { parts: sandboxParts } = await runDriverTurn(sandboxDriver, {
      input: "No host tools",
      permission: async () => ({ behavior: "allow" }),
      sessionId: "sess-present-bin",
    });
    expect(sandboxParts).toContainEqual(
      expect.objectContaining({ text: "hermes-sandbox-ok", type: "text-delta" })
    );
    expect(spawnedSandboxes[0]?.argv).toEqual(["/opt/foundry/bin/hermes-acp"]);
    expect(spawnedSandboxes[0]?.env.HERMES_ACCEPT_HOOKS).toBe("0");
    expect(spawnedSandboxes[0]?.env.OPENROUTER_API_KEY).toBe("or-sandbox-key");
    await sandboxDriver.close?.();
  });
});
