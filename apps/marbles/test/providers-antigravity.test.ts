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
    expect(
      DEFAULT_PROVIDERS.some((plugin) => plugin.id === "antigravity")
    ).toBe(true);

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
    mkdirSync(oauthGeminiHome, { recursive: true });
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
    const apiKeyInstance = antigravity.create({
      env: {
        GEMINI_HOME: hostGeminiHome,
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
          stdin.on("data", (chunk: Buffer) => {
            for (const line of chunk.toString("utf8").split("\n")) {
              if (!line.trim()) {
                continue;
              }
              const req = JSON.parse(line) as {
                id?: number;
                method?: string;
              };
              if (req.method === "initialize") {
                stdout.write(
                  `${JSON.stringify({
                    id: req.id,
                    jsonrpc: "2.0",
                    result: {
                      agentCapabilities: { mcpCapabilities: {} },
                      protocolVersion: 1,
                    },
                  })}\n`
                );
              } else if (
                req.method === "authenticate" ||
                req.method === "session/set_mode" ||
                req.method === "session/set_model" ||
                req.method === "session/set_config_option"
              ) {
                stdout.write(
                  `${JSON.stringify({ id: req.id, jsonrpc: "2.0", result: {} })}\n`
                );
              } else if (req.method === "session/new") {
                stdout.write(
                  `${JSON.stringify({
                    id: req.id,
                    jsonrpc: "2.0",
                    result: { sessionId: "guest-sess-1" },
                  })}\n`
                );
              } else if (req.method === "session/prompt") {
                stdout.write(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: {
                      sessionId: "guest-sess-1",
                      update: {
                        content: { text: "guest-ok", type: "text" },
                        sessionUpdate: "agent_message_chunk",
                      },
                    },
                  })}\n`
                );
                stdout.write(
                  `${JSON.stringify({
                    id: req.id,
                    jsonrpc: "2.0",
                    result: { stopReason: "end_turn" },
                  })}\n`
                );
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
  });
});
