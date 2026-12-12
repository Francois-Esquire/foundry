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
import { Models } from "@foundry/models";
import type { Container, SandboxPipedProcess } from "@foundry/sandbox";
import { createUsage } from "@foundry/usage";
import { tool } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { collectCatalog } from "~/authoring/catalog";
import { defineProvider } from "~/authoring/providers";
import {
  ANTIGRAVITY_RESERVED_ENVIRONMENT,
  authenticateAntigravityGuest,
  createAntigravityGuestDescriptor,
  createAntigravityGuestDriver,
} from "~/host/guest/antigravity";
import { prepareGuest } from "~/host/guest/prepare";
import { BUILTIN_PROVIDER_EXPORTS } from "~/lib/providers/builtins";
import { antigravity } from "~/providers/antigravity";
import { DEFAULT_PROVIDERS } from "~/providers/defaults";
import {
  createProviderUsageCache,
  gateUsage,
} from "~/workspace/provider-usage";

const dirs: string[] = [];
const GUEST_GEMINI_HOME_PATTERN =
  /^\/var\/lib\/foundry\/sessions\/[0-9a-f]{64}\/gemini$/;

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

function fakeAgyScript(logPath: string, usageCountPath: string): string {
  return `import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args[0] === "usage" && args[1] === "--json") {
  appendFileSync(${JSON.stringify(usageCountPath)}, "1\\n");
  process.stdout.write(JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini",
            buckets: [
              { id: "g5", window: "5h", remaining_fraction: 0.75, reset_time: "2026-12-12T04:00:00Z" },
              { id: "gw", window: "weekly", remaining_fraction: 0.5, reset_time: "1970-01-01T00:00:00Z" },
            ],
          },
        ],
      },
    },
  }));
  process.exit(0);
}
const seen = {
  argv: args,
  cwd: process.cwd(),
  env: {
    AGY_ACP_FORCE_FILE_STORAGE: process.env.AGY_ACP_FORCE_FILE_STORAGE ?? null,
    AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? null,
    AMBIENT_SECRET: process.env.AMBIENT_SECRET ?? null,
    BROWSER: process.env.BROWSER ?? null,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null,
    GEMINI_HOME: process.env.GEMINI_HOME ?? null,
    GOOGLE_API_KEY: process.env.GOOGLE_API_KEY ?? null,
    GOOGLE_CLOUD_PROJECT: process.env.GOOGLE_CLOUD_PROJECT ?? null,
  },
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
        agentCapabilities: {
          _meta: { antigravity: { systemPrompt: { append: true } } },
          loadSession: true,
          mcpCapabilities: {},
          sessionCapabilities: { resume: {} },
        },
        protocolVersion: 1,
      },
    });
  } else if (req.method === "authenticate") {
    send({ id: req.id, jsonrpc: "2.0", result: {} });
  } else if (req.method === "session/new") {
    writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(seen));
    send({
      id: req.id,
      jsonrpc: "2.0",
      result: {
        configOptions: [
          {
            category: "model",
            currentValue: "gemini-4-pro",
            id: "model",
            options: [
              { name: "Gemini 4 Pro", value: "gemini-4-pro" },
              { name: "Gemini 3 Flash", value: "gemini-3-flash" },
            ],
            type: "select",
          },
          {
            category: "thought_level",
            currentValue: "medium",
            id: "thinking_level",
            options: [
              { name: "Medium", value: "medium" },
              { name: "High", value: "high" },
            ],
            type: "select",
          },
        ],
        modes: {
          availableModes: [{ id: "default" }, { id: "auto" }],
          currentModeId: "default",
        },
        sessionId: "agy-sess-1",
      },
    });
  } else if (req.method === "session/set_config_option") {
    send({ id: req.id, jsonrpc: "2.0", result: { configOptions: [] } });
  } else if (req.method === "session/prompt") {
    writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(seen));
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "agy-sess-1",
        update: {
          content: { text: "antigravity-local-ok", type: "text" },
          sessionUpdate: "agent_message_chunk",
        },
      },
    });
    send({ id: req.id, jsonrpc: "2.0", result: { stopReason: "end_turn" } });
  }
}`;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("Marbles Antigravity provider plugin, usageAccess, local drivers, and fail-closed sandbox", () => {
  it("supports detect/list/create, gates usageAccess fail-closed, and runs local OAuth vs isolated API-key turns", async () => {
    const root = tempDir("marbles-agy-");
    const binDir = join(root, "bin");
    mkdirSync(binDir, { recursive: true });
    const launchLog = join(root, "agy-launch.json");
    const usageLog = join(root, "agy-usage-calls.txt");
    const fakeBin = writeExecutable(
      join(binDir, "agy"),
      fakeAgyScript(launchLog, usageLog)
    );

    vi.stubEnv("AMBIENT_SECRET", "must-not-leak");
    vi.stubEnv("GEMINI_API_KEY", "ambient-gemini-key");

    expect(BUILTIN_PROVIDER_EXPORTS.antigravity).toBe("antigravity");
    expect(DEFAULT_PROVIDERS.slice(0, 3).map((plugin) => plugin.id)).toEqual([
      "claude-code",
      "codex",
      "pi",
    ]);
    expect(DEFAULT_PROVIDERS.map((plugin) => plugin.id)).toContain(
      "antigravity"
    );
    expect(
      collectCatalog({
        agyA: defineProvider(antigravity),
        agyB: defineProvider(antigravity),
      }).providers.size
    ).toBe(0);
    expect(() =>
      collectCatalog({ shadow: defineProvider({ ...antigravity }) })
    ).toThrow('provider "antigravity" is one Marbles provides by default');

    expect(antigravity.detect?.({ env: { PATH: "" } })).toBeNull();
    expect(antigravity.diagnose?.({ env: { PATH: "" } })).toContain(
      "agy not on PATH"
    );
    expect(antigravity.detect?.({ env: { PATH: binDir } })).toEqual({
      binPath: fakeBin,
    });
    expect(
      antigravity.settings.safeParse({
        apiKey: "MY_KEY",
        auth: "oauth-personal",
      }).success,
      "rejects combining OAuth with an API key"
    ).toBe(false);
    expect(
      antigravity.settings.safeParse({ geminiHome: "relative/path" }).success,
      "rejects non-absolute geminiHome"
    ).toBe(false);

    const listed = await antigravity.list?.({
      env: { HOME: root, PATH: binDir },
      settings: { auth: "oauth-personal", binPath: fakeBin },
      signal: new AbortController().signal,
    });
    expect(listed?.map((model) => model.id)).toEqual([
      "gemini-4-pro",
      "gemini-3-flash",
    ]);

    const oauthGeminiHome = join(root, "oauth-gemini-home");
    mkdirSync(join(oauthGeminiHome, "antigravity-acp"), { recursive: true });
    writeFileSync(
      join(oauthGeminiHome, "antigravity-acp", "antigravity-oauth-token"),
      "scoped-oauth-token"
    );
    const oauthInstance = antigravity.create({
      env: {
        GEMINI_API_KEY: "should-strip-for-oauth",
        GOOGLE_CLOUD_PROJECT: "gcp-strip",
        HOME: root,
        PATH: binDir,
      },
      id: "antigravity",
      models: listed ?? [],
      scope: "machine",
      settings: {
        auth: "oauth-personal",
        binPath: fakeBin,
        geminiHome: oauthGeminiHome,
        thoughtLevel: "high",
      },
    });
    expect(oauthInstance.provider.available).toBe(true);
    expect(oauthInstance.usage).toBeDefined();

    let usageAllowed = false;
    const rawUsage = createUsage();
    if (oauthInstance.usage) {
      rawUsage.add(oauthInstance.usage);
    }
    const gated = gateUsage(rawUsage, () => usageAllowed);
    const cache = createProviderUsageCache({
      models: new Models({ providers: [oauthInstance.provider] }),
      usage: gated,
      usageAccess: () => usageAllowed,
    });

    const deniedReport = await cache.read();
    expect(
      deniedReport.accounts.find((entry) => entry.name === "antigravity")
        ?.unsupported
    ).toContain("disabled in settings");
    expect(
      existsSync(usageLog),
      "usageAccess=false never spawns agy usage --json"
    ).toBe(false);

    usageAllowed = true;
    const allowedReport = await cache.read({ force: true });
    const agyAccount = allowedReport.accounts.find(
      (entry) => entry.name === "antigravity"
    );
    expect(agyAccount?.billing).toBe("allowance");
    expect(agyAccount?.modelWindows).toHaveLength(2);
    expect(readFileSync(usageLog, "utf8").trim().split("\n")).toHaveLength(1);

    const oauthExec = oauthInstance.execution;
    if (!oauthExec?.localDriver) {
      throw new Error("Expected local Antigravity driver");
    }
    const oauthDriver = await oauthExec.localDriver({
      agentId: "agent-agy-oauth",
      cwd: root,
      env: oauthExec.env,
      instructions: "OAuth local instructions.",
      modelId: "gemini-4-pro",
      sessionId: "sess-agy-oauth",
      signal: new AbortController().signal,
    });
    try {
      const stream = await oauthDriver.run({
        input: "hello oauth",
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
        sessionId: "sess-agy-oauth",
        signal: new AbortController().signal,
      });
      let output = "";
      for await (const part of stream) {
        if (part.type === "text-delta") {
          output += part.text;
        }
      }
      expect(output).toBe("antigravity-local-ok");
      const launch = JSON.parse(readFileSync(launchLog, "utf8")) as {
        readonly argv: readonly string[];
        readonly env: Record<string, string | null>;
        readonly methods: {
          readonly method: string;
          readonly params?: Record<string, unknown>;
        }[];
      };
      expect(launch.argv).toEqual([
        "acp",
        "--gemini-dir",
        oauthGeminiHome,
        "--app-data-dir",
        "antigravity-acp",
      ]);
      expect(launch.env).toEqual({
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        AMBIENT_SECRET: null,
        BROWSER: null,
        GEMINI_API_KEY: null,
        GEMINI_HOME: oauthGeminiHome,
        GOOGLE_API_KEY: null,
        GOOGLE_CLOUD_PROJECT: null,
      });
      expect(
        launch.methods.find((entry) => entry.method === "authenticate")?.params
      ).toEqual({ methodId: "oauth-personal" });
    } finally {
      await oauthDriver.close?.();
    }

    const hostGeminiHome = join(root, "host-gemini");
    mkdirSync(hostGeminiHome, { recursive: true });
    const apiKeyListed = await antigravity.list?.({
      env: {
        GEMINI_API_KEY: "ambient-key-for-list",
        GEMINI_HOME: hostGeminiHome,
        GOOGLE_API_KEY: "must-strip-google-key",
        HOME: root,
        PATH: binDir,
      },
      settings: { binPath: fakeBin },
      signal: new AbortController().signal,
    });
    expect(apiKeyListed?.map((model) => model.id)).toEqual([
      "gemini-4-pro",
      "gemini-3-flash",
    ]);
    const listLaunch = JSON.parse(readFileSync(launchLog, "utf8")) as {
      readonly env: Record<string, string | null>;
      readonly methods: {
        readonly method: string;
        readonly params?: Record<string, unknown>;
      }[];
    };
    expect(listLaunch.env.GEMINI_API_KEY).toBe("ambient-key-for-list");
    expect(listLaunch.env.GOOGLE_API_KEY).toBeNull();
    expect(listLaunch.env.GEMINI_HOME).not.toBe(hostGeminiHome);
    expect(listLaunch.env.GEMINI_HOME).toContain(
      join(root, ".foundry", "marbles", "accounts", "antigravity")
    );
    expect(listLaunch.env.BROWSER).toContain("process.exit(0)");

    const explicitHomeAmbientKey = antigravity.create({
      env: {
        GEMINI_API_KEY: "ambient-preserved-key",
        GOOGLE_API_KEY: "must-strip-google-key",
        HOME: root,
        PATH: binDir,
      },
      id: "antigravity-explicit-home",
      models: listed ?? [],
      scope: "workspace",
      settings: { binPath: fakeBin, geminiHome: hostGeminiHome },
    });
    expect(explicitHomeAmbientKey.execution?.env.GEMINI_API_KEY).toBe(
      "ambient-preserved-key"
    );
    expect(
      explicitHomeAmbientKey.execution?.env.GOOGLE_API_KEY
    ).toBeUndefined();
    expect(await explicitHomeAmbientKey.usage?.limits()).toMatchObject({
      billing: "metered",
      limits: [],
    });

    const apiKeyInstance = antigravity.create({
      env: {
        GEMINI_HOME: hostGeminiHome,
        GOOGLE_API_KEY: "must-strip-google-key",
        HOME: root,
        MY_GEMINI_KEY: "scoped-gemini-key",
        PATH: binDir,
      },
      id: "antigravity-key",
      models: listed ?? [],
      scope: "workspace",
      settings: { apiKey: "MY_GEMINI_KEY", binPath: fakeBin },
    });
    expect(await apiKeyInstance.usage?.limits()).toMatchObject({
      billing: "metered",
      limits: [],
    });

    const generated = await apiKeyInstance.textGenerator?.generate({
      prompt: "short title",
    });
    expect(generated?.text).toBe("antigravity-local-ok");
    const textGenLaunch = JSON.parse(readFileSync(launchLog, "utf8")) as {
      readonly env: Record<string, string | null>;
    };
    expect(textGenLaunch.env.GEMINI_API_KEY).toBe("scoped-gemini-key");
    expect(textGenLaunch.env.GOOGLE_API_KEY).toBeNull();
    expect(textGenLaunch.env.GEMINI_HOME).not.toBe(hostGeminiHome);
    expect(textGenLaunch.env.GEMINI_HOME).toContain(
      join(root, ".foundry", "marbles", "accounts", "antigravity")
    );

    const apiKeyExec = apiKeyInstance.execution;
    if (!apiKeyExec?.localDriver) {
      throw new Error("Expected API-key local Antigravity driver");
    }
    const apiKeyDriver = await apiKeyExec.localDriver({
      agentId: "agent-agy-key",
      cwd: root,
      env: apiKeyExec.env,
      instructions: "API key instructions.",
      modelId: "gemini-4-pro",
      sessionId: "sess-agy-key",
      signal: new AbortController().signal,
    });
    try {
      const stream = await apiKeyDriver.run({
        input: "hello api key",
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
        sessionId: "sess-agy-key",
        signal: new AbortController().signal,
      });
      let apiKeyOutput = "";
      for await (const part of stream) {
        if (part.type === "text-delta") {
          apiKeyOutput += part.text;
        }
      }
      expect(apiKeyOutput).toBe("antigravity-local-ok");
      const launch = JSON.parse(readFileSync(launchLog, "utf8")) as {
        readonly env: Record<string, string | null>;
        readonly methods: {
          readonly method: string;
          readonly params?: Record<string, unknown>;
        }[];
      };
      expect(launch.env.AMBIENT_SECRET).toBeNull();
      expect(launch.env.GEMINI_API_KEY).toBe("scoped-gemini-key");
      expect(launch.env.GEMINI_HOME).not.toBe(hostGeminiHome);
      expect(launch.env.GEMINI_HOME).toContain(
        join(root, ".foundry", "marbles", "accounts", "antigravity")
      );
      expect(
        launch.methods.find((entry) => entry.method === "authenticate")?.params
      ).toEqual({ methodId: "gemini-api-key" });
    } finally {
      await apiKeyDriver.close?.();
    }
  });

  it("fails closed in sandbox against host OAuth/Keychain forwarding and reserved env while accepting scoped API keys", async () => {
    const descriptor = createAntigravityGuestDescriptor();
    expect(descriptor.stateDir).toBe("gemini");
    expect(descriptor.provisioning).toBe("prebaked");
    expect(descriptor.prebakedExecutable).toBe("/opt/foundry/bin/agy");
    for (const requiredKey of [
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_GENAI_USE_VERTEXAI",
      "GOOGLE_CLOUD_PROJECT",
      "GOOGLE_CLOUD_LOCATION",
      "GEMINI_HOME",
      "AGY_ACP_CCPA_PROJECT",
      "HTTPS_PROXY",
      "SSL_CERT_FILE",
    ]) {
      expect(ANTIGRAVITY_RESERVED_ENVIRONMENT).toContain(requiredKey);
    }

    await expect(
      authenticateAntigravityGuest({ env: { HOME: "/Users/me" } }),
      "refuses host OAuth when no explicit API key exists"
    ).rejects.toThrow("refuse host OAuth / Keychain forwarding");
    await expect(
      authenticateAntigravityGuest(
        { env: { GEMINI_API_KEY: "ignored" } },
        "oauth-personal"
      ),
      "refuses oauth-personal in sandbox"
    ).rejects.toThrow("refuse host OAuth / Keychain forwarding");
    await expect(
      authenticateAntigravityGuest(
        { env: { GEMINI_API_KEY: "ignored" } },
        "oauth-business"
      ),
      "refuses oauth-business in sandbox"
    ).rejects.toThrow("refuse host OAuth / Keychain forwarding");
    await expect(
      authenticateAntigravityGuest({ oauthToken: "host-oauth-token" }),
      "refuses oauthToken override in sandbox"
    ).rejects.toThrow("refuse host OAuth / Keychain forwarding");
    await expect(
      authenticateAntigravityGuest({
        apiKey: "   ",
        env: { GEMINI_API_KEY: "must-not-fall-back" },
      }),
      "blank explicit guest apiKey fails closed instead of falling through to env"
    ).rejects.toThrow("refuse host OAuth / Keychain forwarding");

    const googleOnlyInstance = antigravity.create({
      env: {
        GOOGLE_API_KEY: "sandbox-google-only",
        HOME: "/Users/me",
        PATH: "",
      },
      id: "antigravity-platform",
      models: [],
      scope: "workspace",
      settings: { binPath: "/opt/foundry/bin/agy" },
    });
    expect(googleOnlyInstance.execution?.apiKey).toBeUndefined();
    expect(
      await googleOnlyInstance.execution?.guest?.authenticate?.({
        ...(googleOnlyInstance.execution.apiKey === undefined
          ? {}
          : { apiKey: googleOnlyInstance.execution.apiKey }),
        env: googleOnlyInstance.execution.env,
      }),
      "GOOGLE_API_KEY-only instance with no auth setting resolves agent-platform in sandbox"
    ).toEqual({
      apiKey: "sandbox-google-only",
      authMethodId: "agent-platform",
      kind: "apiKey",
    });

    const geminiAuth = await authenticateAntigravityGuest({
      env: { GEMINI_API_KEY: "sandbox-gemini-key" },
    });
    expect(geminiAuth).toEqual({
      apiKey: "sandbox-gemini-key",
      authMethodId: "gemini-api-key",
      kind: "apiKey",
    });

    const platformAuth = await authenticateAntigravityGuest({
      env: { GOOGLE_API_KEY: "sandbox-google-key" },
    });
    expect(platformAuth).toEqual({
      apiKey: "sandbox-google-key",
      authMethodId: "agent-platform",
      kind: "apiKey",
    });

    const execCalls: string[][] = [];
    const spawnRequests: {
      readonly argv: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
    }[] = [];
    const guestState: {
      advertiseAcpMcp: boolean;
      hostToolInvocations: number;
      mcpToolResponse?: Record<string, unknown>;
    } = { advertiseAcpMcp: false, hostToolInvocations: 0 };
    const fakeContainer = {
      commands: {
        exec: vi.fn(async (argv: string[]) => {
          execCalls.push(argv);
          return { exitCode: 0, stderr: "", stdout: "" };
        }),
      },
      env: {},
      files: { copyIn: vi.fn(async () => undefined) },
      processes: {
        spawn: vi.fn(async (argv: readonly string[], opts) => {
          spawnRequests.push({ argv, env: opts?.environment });
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const emitter = new EventEmitter();
          let resolveExited!: (value: { exitCode: number | null }) => void;
          const exited = new Promise<{ exitCode: number | null }>((resolve) => {
            resolveExited = resolve;
          });
          let pendingPromptId: number | undefined;
          let mcpConnectionId: string | undefined;
          const writeJson = (payload: unknown): void => {
            stdout.write(`${JSON.stringify(payload)}\n`);
          };
          const finishPrompt = (text: string): void => {
            if (pendingPromptId === undefined) {
              return;
            }
            const id = pendingPromptId;
            pendingPromptId = undefined;
            writeJson({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "guest-sess-1",
                update: {
                  content: { text, type: "text" },
                  sessionUpdate: "agent_message_chunk",
                },
              },
            });
            writeJson({
              id,
              jsonrpc: "2.0",
              result: { stopReason: "end_turn" },
            });
          };
          stdin.on("data", (chunk: Buffer) => {
            for (const line of chunk.toString("utf8").split("\n")) {
              if (!line.trim()) {
                continue;
              }
              const req = JSON.parse(line) as {
                id?: number;
                method?: string;
                result?: Record<string, unknown>;
              };
              if (!req.method && req.id === 100) {
                mcpConnectionId = String(req.result?.connectionId ?? "");
                writeJson({
                  id: 101,
                  jsonrpc: "2.0",
                  method: "mcp/message",
                  params: {
                    connectionId: mcpConnectionId,
                    method: "initialize",
                    params: {
                      capabilities: {},
                      clientInfo: { name: "fake-agy", version: "1.0.0" },
                      protocolVersion: "2025-03-26",
                    },
                  },
                });
              } else if (!req.method && req.id === 101) {
                writeJson({
                  jsonrpc: "2.0",
                  method: "mcp/message",
                  params: {
                    connectionId: mcpConnectionId,
                    method: "notifications/initialized",
                  },
                });
                writeJson({
                  id: 102,
                  jsonrpc: "2.0",
                  method: "mcp/message",
                  params: {
                    connectionId: mcpConnectionId,
                    method: "tools/call",
                    params: {
                      _meta: { toolCallId: "host-tc-1" },
                      arguments: {},
                      name: "host_ping",
                    },
                  },
                });
              } else if (!req.method && req.id === 102) {
                guestState.mcpToolResponse = req.result;
                finishPrompt("guest-mcp-ok");
              } else if (req.method === "initialize") {
                writeJson({
                  id: req.id,
                  jsonrpc: "2.0",
                  result: {
                    agentCapabilities: {
                      mcpCapabilities: guestState.advertiseAcpMcp
                        ? { acp: true }
                        : {},
                    },
                    protocolVersion: 1,
                  },
                });
              } else if (
                req.method === "authenticate" ||
                req.method === "session/set_mode" ||
                req.method === "session/set_model" ||
                req.method === "session/set_config_option"
              ) {
                writeJson({ id: req.id, jsonrpc: "2.0", result: {} });
              } else if (req.method === "session/new") {
                writeJson({
                  id: req.id,
                  jsonrpc: "2.0",
                  result: { sessionId: "guest-sess-1" },
                });
              } else if (req.method === "session/prompt") {
                pendingPromptId = req.id;
                if (guestState.advertiseAcpMcp) {
                  writeJson({
                    id: 100,
                    jsonrpc: "2.0",
                    method: "mcp/connect",
                    params: { serverId: "foundry" },
                  });
                } else {
                  finishPrompt("guest-ok");
                }
              }
            }
          });
          return Object.assign(emitter, {
            exited,
            kill: () => {
              stdout.end();
              stderr.end();
              resolveExited({ exitCode: 0 });
              emitter.emit("exit", 0, null);
            },
            stderr,
            stdin,
            stdout,
          }) as unknown as SandboxPipedProcess;
        }),
      },
      row: { id: "ctr-1", nativeId: "vm-1" },
    } as unknown as Container;

    const prepared = await prepareGuest(fakeContainer, {
      auth: geminiAuth,
      guest: descriptor,
      harness: "antigravity",
      sessionId: "sandbox-sess-1",
      signal: new AbortController().signal,
    });
    expect(prepared.executable).toBe("/opt/foundry/bin/agy");
    expect(prepared.environment).toMatchObject({
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      GEMINI_API_KEY: "sandbox-gemini-key",
    });
    expect(prepared.environment.GEMINI_HOME).toMatch(GUEST_GEMINI_HOME_PATTERN);
    expect(execCalls).toContainEqual(["test", "-f", "/opt/foundry/bin/agy"]);
    expect(execCalls).toContainEqual(["test", "-x", "/opt/foundry/bin/agy"]);

    const guestDriver = await createAntigravityGuestDriver()({
      auth: geminiAuth,
      guest: prepared,
      settings: {
        agentId: "agent-guest",
        container: fakeContainer,
        execution: {
          env: { GEMINI_API_KEY: "sandbox-gemini-key" },
          guest: descriptor,
          harness: "antigravity",
        },
        harness: "antigravity",
        hostCwd: "/host",
        instructions: "Guest rules.",
        modelId: "gemini-4-pro",
        options: {
          authority: {} as never,
          sandbox: {} as never,
        },
        provider: "antigravity",
        sessionId: "sandbox-sess-1",
        signal: new AbortController().signal,
        store: {} as never,
        write: () => undefined,
      },
    });
    try {
      const stream = await guestDriver.run({
        input: "hello guest",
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
        sessionId: "sandbox-sess-1",
        signal: new AbortController().signal,
      });
      let guestText = "";
      for await (const part of stream) {
        if (part.type === "text-delta") {
          guestText += part.text;
        }
      }
      expect(guestText).toBe("guest-ok");
      expect(spawnRequests[0]?.argv).toEqual([
        "/opt/foundry/bin/agy",
        "acp",
        "--gemini-dir",
        prepared.environment.GEMINI_HOME,
        "--app-data-dir",
        "antigravity-acp",
      ]);

      await expect(
        guestDriver.run({
          input: "host tool in sandbox",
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
          sessionId: "sandbox-sess-1",
          signal: new AbortController().signal,
          tools: {
            host_ping: tool({
              execute: async () => "pong",
              inputSchema: z.object({}),
            }),
          },
        }),
        "sandbox driver fails closed when host tools are attached and agy lacks mcpCapabilities.acp"
      ).rejects.toThrow("does not support MCP-over-ACP");
    } finally {
      await guestDriver.close?.();
    }

    guestState.advertiseAcpMcp = true;
    const mcpGuestDriver = await createAntigravityGuestDriver()({
      auth: geminiAuth,
      guest: prepared,
      settings: {
        agentId: "agent-guest-mcp",
        container: fakeContainer,
        execution: {
          env: { GEMINI_API_KEY: "sandbox-gemini-key" },
          guest: descriptor,
          harness: "antigravity",
        },
        harness: "antigravity",
        hostCwd: "/host",
        instructions: "Guest MCP rules.",
        modelId: "gemini-4-pro",
        options: {
          authority: {} as never,
          sandbox: {} as never,
        },
        provider: "antigravity",
        sessionId: "sandbox-sess-mcp",
        signal: new AbortController().signal,
        store: {} as never,
        write: () => undefined,
      },
    });
    try {
      const mcpStream = await mcpGuestDriver.run({
        input: "host tool over acp",
        onActivity: async () => undefined,
        onSessionId: async () => undefined,
        onToolEvent: async () => undefined,
        permission: async (request) =>
          request.toolName === "host_ping"
            ? { behavior: "allow" }
            : { behavior: "deny", message: "unused" },
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 5,
          mode: "attended",
          unresolved: "ask",
        },
        question: async () => ({ outcome: "declined", reason: "unused" }),
        sessionId: "sandbox-sess-mcp",
        signal: new AbortController().signal,
        tools: {
          host_ping: tool({
            execute: async () => {
              guestState.hostToolInvocations += 1;
              return "pong";
            },
            inputSchema: z.object({}),
          }),
        },
      });
      let mcpText = "";
      for await (const part of mcpStream) {
        if (part.type === "text-delta") {
          mcpText += part.text;
        }
      }
      expect(mcpText).toBe("guest-mcp-ok");
      expect(guestState.hostToolInvocations).toBe(1);
      expect(JSON.stringify(guestState.mcpToolResponse)).toContain("pong");
    } finally {
      await mcpGuestDriver.close?.();
    }
  });
});
