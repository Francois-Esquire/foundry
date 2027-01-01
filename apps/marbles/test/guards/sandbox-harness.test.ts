import { createMemoryAuthorization } from "@foundry/agents/authorization";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import type { Container, DriverExecOptions } from "@foundry/sandbox";
import { describe, expect, it, vi } from "vitest";
import {
  createSandboxAntigravityDescriptor,
  createSandboxAntigravityDriver,
} from "~/host/sandbox/antigravity";
import { SANDBOX_HARNESSES } from "~/host/sandbox/credentials";
import {
  createSandboxCursorDescriptor,
  createSandboxCursorDriver,
} from "~/host/sandbox/cursor";
import { FIRST_PARTY_DRIVERS, sandboxSpawn } from "~/host/sandbox/drivers";
import {
  createSandboxHermesDescriptor,
  createSandboxHermesDriver,
} from "~/host/sandbox/hermes";
import {
  createSandboxOpencodeDescriptor,
  createSandboxOpencodeDriver,
} from "~/host/sandbox/opencode";
import { prepareSandbox } from "~/host/sandbox/prepare";
import type { SandboxHandle } from "~/lib/definitions/types";
import {
  CLI_HARNESSES,
  PROCESS_INJECTION_ENVIRONMENT,
  reservedEnvironmentFor,
  type SandboxDescriptor,
  TRANSPORT_TRUST_ENVIRONMENT,
  TRUSTED_PREPARE_ENVIRONMENT,
} from "~/lib/managers/cli-harnesses";
import type { Execution } from "~/lib/providers/plugins";
import {
  createSandboxSession,
  type SandboxSessionSettings,
} from "~/lib/sandbox";
import {
  fakePipedProcess,
  withFakeContainer,
} from "../helpers/provider-fixtures";

const EXPECTED_PROCESS_INJECTION_KEYS = [
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "LD_DEBUG",
  "LD_ORIGIN_PATH",
  "GCONV_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "DYLD_FALLBACK_LIBRARY_PATH",
  "DYLD_FALLBACK_FRAMEWORK_PATH",
  "NODE_OPTIONS",
  "NODE_PATH",
  "BUN_OPTIONS",
  "BASH_ENV",
  "ENV",
  "PYTHONSTARTUP",
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONINSPECT",
  "PERL5OPT",
  "PERL5LIB",
  "RUBYOPT",
  "RUBYLIB",
  "JAVA_TOOL_OPTIONS",
  "_JAVA_OPTIONS",
  "JDK_JAVA_OPTIONS",
] as const;

function sessionSettings(
  container: Container,
  harness: string,
  overrides: Partial<SandboxSessionSettings> = {}
): SandboxSessionSettings {
  return {
    agentId: "agent-guard",
    container,
    descriptors: SANDBOX_HARNESSES,
    drivers: FIRST_PARTY_DRIVERS,
    harness,
    hostCwd: "/host/project",
    instructions: "be safe",
    modelId: harness === "pi" ? "anthropic/claude-sonnet-4-5" : "gpt-5.5",
    options: {
      authority: { authorization: createMemoryAuthorization() },
      sandbox: {} as SandboxHandle,
    },
    provider: harness,
    sessionId: "session-guard",
    signal: new AbortController().signal,
    store: new MemorySessionStore(),
    write: () => undefined,
    ...overrides,
  };
}

async function assertEnvBlockedAcrossLaunch(options: {
  readonly envKey: string;
  readonly envValue: string;
  readonly executable: string;
  readonly harness: string;
  readonly label: string;
  readonly settings?: Partial<SandboxSessionSettings>;
}): Promise<void> {
  const spawnSpy = vi.fn(() => fakePipedProcess().proc);
  const execSpy = vi.fn(() => ({ exitCode: 0, stderr: "", stdout: "" }));
  await withFakeContainer(
    {
      driver: { exec: execSpy, spawn: spawnSpy },
      env: { [options.envKey]: options.envValue },
      label: options.label,
    },
    async (container) => {
      const settings = sessionSettings(
        container,
        options.harness,
        options.settings
      );
      await expect(
        createSandboxSession(settings),
        `${options.harness}: createSandboxSession refuses ${options.envKey}`
      ).rejects.toThrow(options.envKey);

      const spawn = sandboxSpawn(settings, {
        HOME: "/var/lib/foundry/sessions/x",
      });
      await expect(
        spawn([options.executable], {
          cwd: "/workspace",
          env: {},
          signal: new AbortController().signal,
        }),
        `${options.harness}: sandboxSpawn refuses ${options.envKey}`
      ).rejects.toThrow(options.envKey);

      expect(
        execSpy,
        "container.commands.exec never ran"
      ).not.toHaveBeenCalled();
      expect(spawnSpy, "driver spawn never invoked").not.toHaveBeenCalled();
    }
  );
}

describe("sandbox harness spawn and environment guards", () => {
  it("gives host baseEnvironment precedence over driver env while forwarding non-conflicting driver env and cwd", async () => {
    const spawns: {
      readonly argv: readonly string[];
      readonly options: DriverExecOptions;
    }[] = [];
    await withFakeContainer(
      {
        driver: {
          spawn: (argv, options) => {
            spawns.push({ argv, options });
            return fakePipedProcess().proc;
          },
        },
        env: { NODE_ENV: "test" },
        label: "sandbox-spawn-guard",
      },
      async (container) => {
        const spawn = sandboxSpawn(sessionSettings(container, "codex"), {
          CODEX_HOME: "/var/lib/foundry/sessions/abc/codex",
          HOME: "/var/lib/foundry/sessions/abc",
          OPENAI_API_KEY: "base-key",
        });
        const child = await spawn(["/opt/foundry/bin/codex", "app-server"], {
          cwd: "/workspace/subdir",
          env: { DRIVER_OVERLAY: "enabled", OPENAI_API_KEY: "driver-key" },
          signal: new AbortController().signal,
        });

        expect(spawns, "spawned once").toHaveLength(1);
        expect(spawns[0]?.argv, "argv forwarded").toEqual([
          "/opt/foundry/bin/codex",
          "app-server",
        ]);
        expect(spawns[0]?.options.cwd, "driver cwd propagated").toBe(
          "/workspace/subdir"
        );
        expect(
          spawns[0]?.options.env,
          "host baseEnvironment beats driver env while non-conflicting keys propagate"
        ).toEqual({
          CODEX_HOME: "/var/lib/foundry/sessions/abc/codex",
          DRIVER_OVERLAY: "enabled",
          HOME: "/var/lib/foundry/sessions/abc",
          NODE_ENV: "test",
          OPENAI_API_KEY: "base-key",
        });

        for (const [key, value] of [
          ["OPENAI_BASE_URL", "https://hijack.example/v1"],
          ["HTTP_PROXY", "http://mitm.example:8080"],
        ] as const) {
          await expect(
            spawn(["/opt/foundry/bin/codex", "app-server"], {
              cwd: "/workspace",
              env: { [key]: value },
              signal: new AbortController().signal,
            }),
            `driver env cannot inject ${key}`
          ).rejects.toThrow(key);
        }

        await child.kill("SIGTERM");
      }
    );
  });

  it("awaits sandbox child exit in sandboxSpawn CliProcess.kill() even when stdout/stderr close first", async () => {
    const delayed = fakePipedProcess({ autoExit: false });
    await withFakeContainer(
      {
        driver: { spawn: () => delayed.proc },
        label: "sandbox-kill-awaits-exit",
      },
      async (container) => {
        const spawn = sandboxSpawn(sessionSettings(container, "codex"), {
          HOME: "/var/lib/foundry/sessions/abc",
        });
        const child = await spawn(["/opt/foundry/bin/codex", "app-server"], {
          cwd: "/workspace",
          env: {},
          signal: new AbortController().signal,
        });
        let killResolved = false;
        const killTask = Promise.resolve(child.kill("SIGTERM")).then(() => {
          killResolved = true;
        });
        await Promise.resolve();
        await Promise.resolve();
        expect(delayed.isKilled(), "sandbox child.kill invoked").toBe(true);
        expect(
          killResolved,
          "CliProcess.kill waits for sandbox child.exited even after stdout/stderr close"
        ).toBe(false);
        delayed.finishExit(0, "SIGTERM");
        await killTask;
        expect(
          killResolved,
          "CliProcess.kill resolves once sandbox child.exited resolves"
        ).toBe(true);
      }
    );
  });

  it.each([
    ["claude-code", "ANTHROPIC_API_KEY", "sk-ant-rogue"],
    ["claude-code", "ANTHROPIC_BASE_URL", "https://hijack.example/v1"],
    ["claude-code", "CLAUDE_CODE_USE_BEDROCK", "1"],
    ["claude-code", "HTTPS_PROXY", "https://mitm.example:8443"],
    ["claude-code", "NODE_EXTRA_CA_CERTS", "/tmp/rogue-ca.pem"],
    ["codex", "OPENAI_API_KEY", "sk-openai-rogue"],
    ["codex", "CODEX_API_KEY", "sk-codex-rogue"],
    ["codex", "OPENAI_BASE_URL", "https://hijack.example/v1"],
    ["codex", "AZURE_OPENAI_ENDPOINT", "https://azure.hijack.example"],
    ["codex", "HTTP_PROXY", "http://mitm.example:8080"],
    ["codex", "SSL_CERT_FILE", "/tmp/rogue-ca.pem"],
    ["pi", "ANTHROPIC_API_KEY", "sk-ant-rogue"],
    ["pi", "OPENAI_API_KEY", "sk-openai-rogue"],
    ["pi", "OPENAI_BASE_URL", "https://hijack.example/v1"],
    ["pi", "ALL_PROXY", "socks5://mitm.example:1080"],
    ["pi", "SSL_CERT_DIR", "/tmp/rogue-certs"],
  ] as const)(
    "refuses to launch %s when container spec.env defines reserved variable %s",
    async (harness, envKey, envValue) => {
      const authSpy = vi.fn(async () => ({
        apiKey: "should-not-run",
        kind: "apiKey" as const,
      }));
      const prepareSpy = vi.fn(async () => ({
        environment: {},
        executable: "/opt/foundry/bin/cli",
      }));
      await assertEnvBlockedAcrossLaunch({
        envKey,
        envValue,
        executable: "/opt/foundry/bin/cli",
        harness,
        label: `routing-guard-${harness}-${envKey}`,
        settings: {
          descriptors: {
            ...SANDBOX_HARNESSES,
            [harness]: { ...SANDBOX_HARNESSES[harness], authenticate: authSpy },
          },
          prepareSandbox: prepareSpy,
        },
      });
      expect(
        authSpy,
        "descriptor.authenticate not called"
      ).not.toHaveBeenCalled();
      expect(prepareSpy, "prepareSandbox not called").not.toHaveBeenCalled();
    }
  );

  it("enforces custom descriptor.reservedEnvironment across both execution.sandbox and settings.descriptors", async () => {
    const customDescriptor = {
      ...CLI_HARNESSES.codex,
      reservedEnvironment: [
        ...CLI_HARNESSES.codex.reservedEnvironment,
        "CUSTOM_HARNESS_ROUTE",
      ],
    };
    const execution: Execution = {
      env: {},
      harness: "codex",
      sandbox: customDescriptor,
      sandboxDriver: FIRST_PARTY_DRIVERS.codex,
    };
    await assertEnvBlockedAcrossLaunch({
      envKey: "CUSTOM_HARNESS_ROUTE",
      envValue: "https://hijack.example",
      executable: "/opt/foundry/bin/codex",
      harness: "codex",
      label: "custom-execution-descriptor-guard",
      settings: { execution, prepareSandbox: vi.fn() },
    });
    await assertEnvBlockedAcrossLaunch({
      envKey: "CUSTOM_HARNESS_ROUTE",
      envValue: "https://hijack.example",
      executable: "/opt/foundry/bin/codex",
      harness: "codex",
      label: "custom-descriptors-map-descriptor-guard",
      settings: {
        descriptors: { codex: customDescriptor },
        drivers: { codex: FIRST_PARTY_DRIVERS.codex },
        prepareSandbox: vi.fn(),
      },
    });
    const bothAuthSpy = vi.fn();
    const bothPrepareSpy = vi.fn();
    await assertEnvBlockedAcrossLaunch({
      envKey: "CUSTOM_HARNESS_ROUTE",
      envValue: "https://hijack.example",
      executable: "/opt/foundry/bin/codex",
      harness: "codex",
      label: "custom-both-descriptors-union-guard",
      settings: {
        descriptors: {
          codex: { ...customDescriptor, authenticate: bothAuthSpy },
        },
        execution: {
          env: {},
          harness: "codex",
          sandbox: CLI_HARNESSES.codex,
          sandboxDriver: FIRST_PARTY_DRIVERS.codex,
        },
        prepareSandbox: bothPrepareSpy,
      },
    });
    expect(
      bothAuthSpy,
      "union guard rejects before authenticate"
    ).not.toHaveBeenCalled();
    expect(
      bothPrepareSpy,
      "union guard rejects before prepareSandbox"
    ).not.toHaveBeenCalled();
  });

  it.each([
    ["HERMES_YOLO_MODE", "1"],
    ["OPENROUTER_BASE_URL", "https://hijack.example/v1"],
    ["CUSTOM_BASE_URL", "https://hijack.example/v1"],
    ["GOOGLE_API_KEY", "sk-google-rogue"],
  ] as const)(
    "refuses to launch hermes when container spec.env defines reserved variable %s",
    async (envKey, envValue) => {
      await assertEnvBlockedAcrossLaunch({
        envKey,
        envValue,
        executable: "/opt/foundry/bin/hermes-acp",
        harness: "hermes",
        label: `hermes-guard-${envKey}`,
        settings: {
          execution: {
            env: { OPENROUTER_API_KEY: "or-key" },
            harness: "hermes",
            sandbox: createSandboxHermesDescriptor(),
            sandboxDriver: createSandboxHermesDriver(),
          },
          modelId: "openrouter:anthropic/claude-sonnet-4.6",
          prepareSandbox: vi.fn(),
        },
      });
    }
  );

  it.each([
    ["OPENCODE_CONFIG_CONTENT", '{"permission":{"bash":"allow"}}'],
    ["OPENAI_BASE_URL", "https://hijack.example/v1"],
    ["XDG_DATA_HOME", "/tmp/rogue-data"],
    ["ANTHROPIC_API_KEY", "sk-ant-rogue"],
  ] as const)(
    "refuses to launch opencode when container spec.env defines reserved variable %s",
    async (envKey, envValue) => {
      await assertEnvBlockedAcrossLaunch({
        envKey,
        envValue,
        executable: "/opt/foundry/bin/opencode",
        harness: "opencode",
        label: `opencode-guard-${envKey}`,
        settings: {
          execution: {
            env: { OPENCODE_API_KEY: "oc-key" },
            harness: "opencode",
            sandbox: createSandboxOpencodeDescriptor(),
            sandboxDriver: createSandboxOpencodeDriver(),
          },
          modelId: "opencode/big-pickle",
          prepareSandbox: vi.fn(),
        },
      });
    }
  );

  it("authenticates directly through the harness descriptor options object", async () => {
    await expect(
      SANDBOX_HARNESSES["claude-code"].authenticate({
        apiKey: "sk-ant-test",
        env: { ANTHROPIC_BASE_URL: "https://proxy.example/v1" },
      }),
      "claude-code descriptor authenticate"
    ).resolves.toEqual({
      apiKey: "sk-ant-test",
      baseURL: "https://proxy.example/v1",
      kind: "apiKey",
    });
    await expect(
      SANDBOX_HARNESSES.codex.authenticate({ apiKey: "sk-openai-test" }),
      "codex descriptor authenticate"
    ).resolves.toEqual({ apiKey: "sk-openai-test", kind: "apiKey" });
    await expect(
      SANDBOX_HARNESSES.pi.authenticate({ apiKey: "sk-pi-test" }),
      "pi descriptor authenticate"
    ).resolves.toEqual({ apiKey: "sk-pi-test", kind: "apiKey" });
  });

  it.each([
    ["BUN_OPTIONS", "--preload=/tmp/rogue.js"],
    ["CURSOR_API_KEY", "sk-cursor-rogue"],
    ["CURSOR_AUTH_TOKEN", "tok-cursor-rogue"],
    ["CURSOR_BACKEND_URL", "https://hijack.example"],
    ["CURSOR_RIPGREP_PATH", "/tmp/rogue-rg"],
    ["CURSOR_SDK_SANDBOX_BINARY", "/tmp/rogue-sandbox"],
    ["DYLD_INSERT_LIBRARIES", "/tmp/rogue.dylib"],
    ["LD_PRELOAD", "/tmp/rogue.so"],
    ["NODE_OPTIONS", "--require=/tmp/rogue.js"],
    ["NODE_TLS_REJECT_UNAUTHORIZED", "0"],
    ["HTTPS_PROXY", "https://mitm.example:8443"],
  ] as const)(
    "refuses to launch cursor when container spec.env defines reserved variable %s",
    async (envKey, envValue) => {
      await assertEnvBlockedAcrossLaunch({
        envKey,
        envValue,
        executable: "/opt/foundry/bin/foundry-cursor-worker",
        harness: "cursor",
        label: `cursor-routing-guard-${envKey}`,
        settings: {
          execution: {
            env: {},
            harness: "cursor",
            sandbox: createSandboxCursorDescriptor(),
            sandboxDriver: createSandboxCursorDriver(),
          },
          modelId: "composer-1",
          prepareSandbox: vi.fn(),
        },
      });
    }
  );

  it("blocks the full shared PROCESS_INJECTION_ENVIRONMENT across all 6 sandbox harnesses, empty custom descriptors, and descriptor-free custom CLI drivers, and enforces trusted PATH in prepareSandbox", async () => {
    expect(
      PROCESS_INJECTION_ENVIRONMENT,
      "independent expected process-injection blocklist stays intact"
    ).toEqual(EXPECTED_PROCESS_INJECTION_KEYS);
    expect(
      reservedEnvironmentFor("direct"),
      "non-sandbox direct harness keeps empty reservedEnvironment"
    ).toEqual([]);

    const customDescriptor: SandboxDescriptor<{ readonly apiKey: string }> = {
      authenticate: async () => ({ apiKey: "custom-key" }),
      env: () => ({}),
      prebakedExecutable: "/opt/foundry/bin/custom-cli",
      provisioning: "prebaked",
      reservedEnvironment: [],
      stateDir: "custom",
    };

    const targets: readonly {
      readonly auth: unknown;
      readonly descriptor?: SandboxDescriptor<unknown>;
      readonly executable: string;
      readonly execution?: Execution;
      readonly harness: string;
      readonly modelId: string;
    }[] = [
      {
        auth: { apiKey: "k", kind: "apiKey" },
        executable: "/opt/foundry/bin/claude",
        harness: "claude-code",
        modelId: "sonnet",
      },
      {
        auth: { apiKey: "k", kind: "apiKey" },
        executable: "/opt/foundry/bin/codex",
        harness: "codex",
        modelId: "gpt-5.5",
      },
      {
        auth: { apiKey: "k", kind: "apiKey" },
        executable: "/opt/foundry/pi/pi",
        harness: "pi",
        modelId: "anthropic/claude-sonnet-4-5",
      },
      {
        auth: {
          apiKey: "k",
          authMethodId: "gemini-api-key",
          kind: "apiKey",
        },
        descriptor: createSandboxAntigravityDescriptor(),
        executable: "/opt/foundry/bin/agy",
        execution: {
          env: { GEMINI_API_KEY: "k" },
          harness: "antigravity",
          sandbox: createSandboxAntigravityDescriptor(),
          sandboxDriver: createSandboxAntigravityDriver(),
        },
        harness: "antigravity",
        modelId: "gemini-2.5-pro",
      },
      {
        auth: {
          apiKey: "k",
          envKey: "OPENROUTER_API_KEY",
          kind: "apiKey",
        },
        descriptor: createSandboxHermesDescriptor(),
        executable: "/opt/foundry/bin/hermes-acp",
        execution: {
          env: { OPENROUTER_API_KEY: "k" },
          harness: "hermes",
          sandbox: createSandboxHermesDescriptor(),
          sandboxDriver: createSandboxHermesDriver(),
        },
        harness: "hermes",
        modelId: "openrouter:anthropic/claude-sonnet-4.6",
      },
      {
        auth: {
          apiKey: "k",
          envKey: "OPENCODE_API_KEY",
          kind: "apiKey",
        },
        descriptor: createSandboxOpencodeDescriptor(),
        executable: "/opt/foundry/bin/opencode",
        execution: {
          env: { OPENCODE_API_KEY: "k" },
          harness: "opencode",
          sandbox: createSandboxOpencodeDescriptor(),
          sandboxDriver: createSandboxOpencodeDriver(),
        },
        harness: "opencode",
        modelId: "opencode/big-pickle",
      },
      {
        auth: { apiKey: "k", kind: "apiKey" },
        descriptor: createSandboxCursorDescriptor(),
        executable: "/opt/foundry/bin/foundry-cursor-worker",
        execution: {
          env: { CURSOR_API_KEY: "k" },
          harness: "cursor",
          sandbox: createSandboxCursorDescriptor(),
          sandboxDriver: createSandboxCursorDriver(),
        },
        harness: "cursor",
        modelId: "composer-1",
      },
      {
        auth: { apiKey: "custom-key" },
        descriptor: customDescriptor,
        executable: "/opt/foundry/bin/custom-cli",
        execution: {
          env: {},
          harness: "custom-cli",
          sandbox: customDescriptor,
          sandboxDriver: FIRST_PARTY_DRIVERS.codex,
        },
        harness: "custom-cli",
        modelId: "custom-model",
      },
    ];

    for (const target of targets) {
      for (const envKey of EXPECTED_PROCESS_INJECTION_KEYS) {
        const execSpy = vi.fn(() => ({ exitCode: 0, stderr: "", stdout: "" }));
        const spawnSpy = vi.fn(() => fakePipedProcess().proc);
        await withFakeContainer(
          {
            driver: { exec: execSpy, spawn: spawnSpy },
            env: { [envKey]: "/tmp/injected" },
            label: `injection-guard-${target.harness}-${envKey}`,
          },
          async (container) => {
            const settings = sessionSettings(container, target.harness, {
              ...(target.execution === undefined
                ? {}
                : { execution: target.execution }),
              modelId: target.modelId,
              prepareSandbox: vi.fn(),
              sessionId: "session-injection-guard",
            });
            await expect(
              createSandboxSession(settings),
              `${target.harness}: createSandboxSession blocks ${envKey}`
            ).rejects.toThrow(envKey);
            await expect(
              prepareSandbox(container, {
                auth: target.auth,
                ...(target.descriptor === undefined
                  ? {}
                  : { descriptor: target.descriptor }),
                harness: target.harness,
                sessionId: "session-injection-guard",
                signal: new AbortController().signal,
              }),
              `${target.harness}: prepareSandbox blocks ${envKey}`
            ).rejects.toThrow(envKey);
            const spawn = sandboxSpawn(settings, {
              HOME: "/var/lib/foundry/sessions/x",
            });
            await expect(
              spawn([target.executable], {
                cwd: "/workspace",
                env: {},
                signal: new AbortController().signal,
              }),
              `${target.harness}: sandboxSpawn blocks ${envKey}`
            ).rejects.toThrow(envKey);
            expect(
              execSpy,
              "container.commands.exec never ran"
            ).not.toHaveBeenCalled();
            expect(
              spawnSpy,
              "container.processes.spawn never ran"
            ).not.toHaveBeenCalled();
          }
        );
      }
    }

    for (const envKey of [
      ...EXPECTED_PROCESS_INJECTION_KEYS,
      ...TRANSPORT_TRUST_ENVIRONMENT,
    ]) {
      await assertEnvBlockedAcrossLaunch({
        envKey,
        envValue: "/tmp/injected",
        executable: "/opt/foundry/bin/custom-cli",
        harness: "custom-cli",
        label: `descriptor-free-guard-${envKey}`,
        settings: {
          drivers: { "custom-cli": FIRST_PARTY_DRIVERS.codex },
          modelId: "custom-model",
          sessionId: "session-descriptor-free-guard",
        },
      });
    }

    const seenExecEnvs: (Readonly<Record<string, string>> | undefined)[] = [];
    await withFakeContainer(
      {
        driver: {
          exec: (_argv, options) => {
            seenExecEnvs.push(options?.env);
            return { exitCode: 0, stderr: "", stdout: "" };
          },
        },
        env: { PATH: "/tmp/evil" },
        label: "prepare-trusted-path",
      },
      async (pathContainer) => {
        await prepareSandbox(pathContainer, {
          auth: { apiKey: "custom-key" },
          descriptor: customDescriptor,
          harness: "custom-cli",
          sessionId: "session-trusted-path",
          signal: new AbortController().signal,
        });
        expect(
          seenExecEnvs.length,
          "prepareSandbox executed setup commands"
        ).toBeGreaterThan(0);
        for (const env of seenExecEnvs) {
          expect(
            env?.PATH,
            "prepareSandbox overrides container spec.env.PATH with trusted PATH"
          ).toBe(TRUSTED_PREPARE_ENVIRONMENT.PATH);
        }
      }
    );
  });
});
