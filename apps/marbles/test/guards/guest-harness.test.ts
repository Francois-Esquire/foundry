import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createMemoryAuthorization } from "@foundry/agents/authorization";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import type {
  Container,
  DriverExecOptions,
  SandboxPipedProcess,
} from "@foundry/sandbox";
import { createContainers } from "@foundry/sandbox/node";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { describe, expect, it, vi } from "vitest";
import {
  createAntigravityGuestDescriptor,
  createAntigravityGuestDriver,
} from "~/host/guest/antigravity";
import { GUEST_HARNESSES } from "~/host/guest/credentials";
import {
  createCursorGuestDescriptor,
  createCursorGuestDriver,
} from "~/host/guest/cursor";
import { FIRST_PARTY_DRIVERS, guestSpawn } from "~/host/guest/drivers";
import {
  createHermesGuestDescriptor,
  createHermesGuestDriver,
} from "~/host/guest/hermes";
import { prepareGuest } from "~/host/guest/prepare";
import type { SandboxHandle } from "~/lib/definitions/types";
import {
  CLI_HARNESSES,
  type CliHarness,
  type GuestDescriptor,
  PROCESS_INJECTION_ENVIRONMENT,
  reservedEnvironmentFor,
  TRANSPORT_TRUST_ENVIRONMENT,
  TRUSTED_PREPARE_ENVIRONMENT,
} from "~/lib/managers/cli-harnesses";
import type { Execution } from "~/lib/providers/plugins";
import {
  createSandboxSession,
  type SandboxSessionSettings,
} from "~/lib/sandbox";

function fakePipedProcess(): SandboxPipedProcess {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exitDeferred = Promise.withResolvers<{ readonly exitCode: number }>();
  let exitCode: number | null = null;
  let killed = false;

  const proc: SandboxPipedProcess = {
    get exitCode() {
      return exitCode;
    },
    exited: exitDeferred.promise,
    kill() {
      killed = true;
      if (exitCode === null) {
        exitCode = 0;
        stdout.end();
        stderr.end();
        exitDeferred.resolve({ exitCode: 0 });
        emitter.emit("exit", 0, "SIGTERM");
      }
      return true;
    },
    get killed() {
      return killed;
    },
    off(event, listener) {
      emitter.off(event, listener as (...args: unknown[]) => void);
      return proc;
    },
    on(event, listener) {
      emitter.on(event, listener as (...args: unknown[]) => void);
      return proc;
    },
    once(event, listener) {
      emitter.once(event, listener as (...args: unknown[]) => void);
      return proc;
    },
    removeListener(event, listener) {
      emitter.removeListener(event, listener as (...args: unknown[]) => void);
      return proc;
    },
    stderr,
    stdin,
    stdout,
  };
  return proc;
}

function sessionSettings(
  container: Container,
  harness: CliHarness,
  overrides: Partial<SandboxSessionSettings> = {}
): SandboxSessionSettings {
  return {
    agentId: "agent-guard",
    container,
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

describe("guest harness spawn and environment guards", () => {
  it("gives host baseEnvironment precedence over driver env while forwarding non-conflicting driver env and cwd", async () => {
    const spawns: {
      readonly argv: readonly string[];
      readonly options: DriverExecOptions;
    }[] = [];
    const runtime = createFakeDriver({
      spawn: (argv, options) => {
        spawns.push({ argv, options });
        return fakePipedProcess();
      },
    });
    const containers = createContainers({
      defaults: { env: { NODE_ENV: "test" } },
      driver: runtime,
      instanceLabel: "guest-spawn-guard",
      store: new MemoryContainerStore(),
    });
    const container = await containers.start({ image: "fixture" });
    try {
      const spawn = guestSpawn(sessionSettings(container, "codex"), {
        CODEX_HOME: "/var/lib/foundry/sessions/abc/codex",
        HOME: "/var/lib/foundry/sessions/abc",
        OPENAI_API_KEY: "base-key",
      });
      const child = await spawn(["/opt/foundry/bin/codex", "app-server"], {
        cwd: "/workspace/subdir",
        env: {
          DRIVER_OVERLAY: "enabled",
          OPENAI_API_KEY: "driver-key",
        },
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

      await expect(
        spawn(["/opt/foundry/bin/codex", "app-server"], {
          cwd: "/workspace",
          env: { OPENAI_BASE_URL: "https://hijack.example/v1" },
          signal: new AbortController().signal,
        }),
        "driver env cannot inject unapproved reserved key"
      ).rejects.toThrow("OPENAI_BASE_URL");

      await expect(
        spawn(["/opt/foundry/bin/codex", "app-server"], {
          cwd: "/workspace",
          env: { HTTP_PROXY: "http://mitm.example:8080" },
          signal: new AbortController().signal,
        }),
        "driver env cannot inject proxy variable"
      ).rejects.toThrow("HTTP_PROXY");

      await child.kill("SIGTERM");
    } finally {
      await containers.shutdown();
    }
  });

  it("awaits guest child exit in guestSpawn CliProcess.kill() even when stdout/stderr close first", async () => {
    const emitter = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const exitDeferred = Promise.withResolvers<{ readonly exitCode: number }>();
    let exitCode: number | null = null;
    let killed = false;
    const delayedExitProc: SandboxPipedProcess = {
      get exitCode() {
        return exitCode;
      },
      exited: exitDeferred.promise,
      kill() {
        killed = true;
        stdout.end();
        stderr.end();
        return true;
      },
      get killed() {
        return killed;
      },
      off(event, listener) {
        emitter.off(event, listener as (...args: unknown[]) => void);
        return delayedExitProc;
      },
      on(event, listener) {
        emitter.on(event, listener as (...args: unknown[]) => void);
        return delayedExitProc;
      },
      once(event, listener) {
        emitter.once(event, listener as (...args: unknown[]) => void);
        return delayedExitProc;
      },
      removeListener(event, listener) {
        emitter.removeListener(event, listener as (...args: unknown[]) => void);
        return delayedExitProc;
      },
      stderr,
      stdin,
      stdout,
    };
    const runtime = createFakeDriver({
      spawn: () => delayedExitProc,
    });
    const containers = createContainers({
      driver: runtime,
      instanceLabel: "guest-kill-awaits-exit",
      store: new MemoryContainerStore(),
    });
    const container = await containers.start({ image: "fixture" });
    try {
      const spawn = guestSpawn(sessionSettings(container, "codex"), {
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
      expect(killed, "sandbox child.kill invoked").toBe(true);
      expect(
        killResolved,
        "CliProcess.kill waits for guest child.exited even after stdout/stderr close"
      ).toBe(false);
      exitCode = 0;
      exitDeferred.resolve({ exitCode: 0 });
      emitter.emit("exit", 0, "SIGTERM");
      await killTask;
      expect(
        killResolved,
        "CliProcess.kill resolves once guest child.exited resolves"
      ).toBe(true);
    } finally {
      await containers.shutdown();
    }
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
      const spawnSpy = vi.fn(() => fakePipedProcess());
      const runtime = createFakeDriver({ spawn: spawnSpy });
      const containers = createContainers({
        defaults: { env: { [envKey]: envValue } },
        driver: runtime,
        instanceLabel: `routing-guard-${harness}-${envKey}`,
        store: new MemoryContainerStore(),
      });
      const container = await containers.start({ image: "fixture" });
      try {
        const authSpy = vi.fn(async () => ({
          apiKey: "should-not-run",
          kind: "apiKey" as const,
        }));
        const prepareSpy = vi.fn(async () => ({
          environment: {},
          executable: "/opt/foundry/bin/cli",
        }));

        await expect(
          createSandboxSession(
            sessionSettings(container, harness, {
              guestAuth: authSpy as SandboxSessionSettings["guestAuth"],
              prepareGuest: prepareSpy,
            })
          ),
          "createSandboxSession refuses launch"
        ).rejects.toThrow(envKey);
        expect(authSpy, "guestAuth not called").not.toHaveBeenCalled();
        expect(prepareSpy, "prepareGuest not called").not.toHaveBeenCalled();

        const spawn = guestSpawn(sessionSettings(container, harness), {
          HOME: "/var/lib/foundry/sessions/x",
        });
        await expect(
          spawn(["/opt/foundry/bin/cli"], {
            cwd: "/workspace",
            env: {},
            signal: new AbortController().signal,
          }),
          "guestSpawn directly refuses launch"
        ).rejects.toThrow(envKey);
        expect(spawnSpy, "driver spawn never invoked").not.toHaveBeenCalled();
      } finally {
        await containers.shutdown();
      }
    }
  );

  it("enforces custom execution.guest.reservedEnvironment consistently across cliSession and guestSpawn", async () => {
    const spawnSpy = vi.fn(() => fakePipedProcess());
    const runtime = createFakeDriver({ spawn: spawnSpy });
    const containers = createContainers({
      defaults: { env: { CUSTOM_HARNESS_ROUTE: "https://hijack.example" } },
      driver: runtime,
      instanceLabel: "custom-descriptor-guard",
      store: new MemoryContainerStore(),
    });
    const container = await containers.start({ image: "fixture" });
    try {
      const execution: Execution = {
        driver: FIRST_PARTY_DRIVERS.codex,
        env: {},
        guest: {
          ...CLI_HARNESSES.codex,
          reservedEnvironment: [
            ...CLI_HARNESSES.codex.reservedEnvironment,
            "CUSTOM_HARNESS_ROUTE",
          ],
        },
        harness: "codex",
      };
      const settings = sessionSettings(container, "codex", {
        execution,
        guestAuth: vi.fn() as SandboxSessionSettings["guestAuth"],
        prepareGuest: vi.fn(),
      });
      await expect(
        createSandboxSession(settings),
        "cliSession enforces execution.guest.reservedEnvironment"
      ).rejects.toThrow("CUSTOM_HARNESS_ROUTE");

      const spawn = guestSpawn(settings, {
        HOME: "/var/lib/foundry/sessions/x",
      });
      await expect(
        spawn(["/opt/foundry/bin/codex"], {
          cwd: "/workspace",
          env: {},
          signal: new AbortController().signal,
        }),
        "guestSpawn enforces execution.guest.reservedEnvironment"
      ).rejects.toThrow("CUSTOM_HARNESS_ROUTE");
      expect(spawnSpy, "driver spawn never invoked").not.toHaveBeenCalled();
    } finally {
      await containers.shutdown();
    }
  });

  it.each([
    ["HERMES_YOLO_MODE", "1"],
    ["OPENROUTER_BASE_URL", "https://hijack.example/v1"],
    ["CUSTOM_BASE_URL", "https://hijack.example/v1"],
    ["GOOGLE_API_KEY", "sk-google-rogue"],
  ] as const)(
    "refuses to launch hermes when container spec.env defines reserved variable %s",
    async (envKey, envValue) => {
      const spawnSpy = vi.fn(() => fakePipedProcess());
      const runtime = createFakeDriver({ spawn: spawnSpy });
      const containers = createContainers({
        defaults: { env: { [envKey]: envValue } },
        driver: runtime,
        instanceLabel: `hermes-guard-${envKey}`,
        store: new MemoryContainerStore(),
      });
      const container = await containers.start({ image: "fixture" });
      try {
        const guest = createHermesGuestDescriptor();
        const execution: Execution = {
          driver: createHermesGuestDriver(),
          env: { OPENROUTER_API_KEY: "or-key" },
          guest,
          harness: "hermes",
        };
        const settings: SandboxSessionSettings = {
          agentId: "agent-guard",
          container,
          execution,
          harness: "hermes",
          hostCwd: "/host/project",
          instructions: "be safe",
          modelId: "openrouter:anthropic/claude-sonnet-4.6",
          options: {
            authority: { authorization: createMemoryAuthorization() },
            sandbox: {} as SandboxHandle,
          },
          prepareGuest: vi.fn(),
          provider: "hermes",
          sessionId: "session-hermes-guard",
          signal: new AbortController().signal,
          store: new MemorySessionStore(),
          write: () => undefined,
        };

        await expect(
          createSandboxSession(settings),
          "createSandboxSession refuses hermes launch"
        ).rejects.toThrow(envKey);

        const spawn = guestSpawn(settings, {
          HOME: "/var/lib/foundry/sessions/x",
        });
        await expect(
          spawn(["/opt/foundry/bin/hermes-acp"], {
            cwd: "/workspace",
            env: {},
            signal: new AbortController().signal,
          }),
          "guestSpawn refuses hermes launch"
        ).rejects.toThrow(envKey);
        expect(spawnSpy, "driver spawn never invoked").not.toHaveBeenCalled();
      } finally {
        await containers.shutdown();
      }
    }
  );

  it("authenticates directly through the harness descriptor options object", async () => {
    await expect(
      GUEST_HARNESSES["claude-code"].authenticate({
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
      GUEST_HARNESSES.codex.authenticate({ apiKey: "sk-openai-test" }),
      "codex descriptor authenticate"
    ).resolves.toEqual({
      apiKey: "sk-openai-test",
      kind: "apiKey",
    });

    await expect(
      GUEST_HARNESSES.pi.authenticate({ apiKey: "sk-pi-test" }),
      "pi descriptor authenticate"
    ).resolves.toEqual({
      apiKey: "sk-pi-test",
      kind: "apiKey",
    });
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
      const spawnSpy = vi.fn(() => fakePipedProcess());
      const runtime = createFakeDriver({ spawn: spawnSpy });
      const containers = createContainers({
        defaults: { env: { [envKey]: envValue } },
        driver: runtime,
        instanceLabel: `cursor-routing-guard-${envKey}`,
        store: new MemoryContainerStore(),
      });
      const container = await containers.start({ image: "fixture" });
      try {
        const descriptor = createCursorGuestDescriptor();
        const execution: Execution = {
          driver: createCursorGuestDriver(),
          env: {},
          guest: descriptor,
          harness: "cursor",
        };
        const settings: SandboxSessionSettings = {
          agentId: "agent-guard",
          container,
          drivers: FIRST_PARTY_DRIVERS,
          execution,
          guestAuth: vi.fn() as SandboxSessionSettings["guestAuth"],
          harness: "cursor",
          hostCwd: "/host/project",
          instructions: "be safe",
          modelId: "composer-1",
          options: {
            authority: { authorization: createMemoryAuthorization() },
            sandbox: {} as SandboxHandle,
          },
          prepareGuest: vi.fn(),
          provider: "cursor",
          sessionId: "session-guard",
          signal: new AbortController().signal,
          store: new MemorySessionStore(),
          write: () => undefined,
        };
        await expect(
          createSandboxSession(settings),
          "createSandboxSession refuses cursor launch"
        ).rejects.toThrow(envKey);

        const spawn = guestSpawn(settings, {
          HOME: "/var/lib/foundry/sessions/x",
        });
        await expect(
          spawn(["/opt/foundry/bin/foundry-cursor-worker"], {
            cwd: "/workspace",
            env: {},
            signal: new AbortController().signal,
          }),
          "guestSpawn refuses cursor launch"
        ).rejects.toThrow(envKey);
        expect(spawnSpy, "driver spawn never invoked").not.toHaveBeenCalled();
      } finally {
        await containers.shutdown();
      }
    }
  );

  it("blocks the full shared PROCESS_INJECTION_ENVIRONMENT across all 6 guest harnesses, empty custom guest descriptors, and descriptor-free custom CLI drivers, and enforces trusted PATH in prepareGuest", async () => {
    expect(
      reservedEnvironmentFor("direct"),
      "non-guest direct harness keeps empty reservedEnvironment"
    ).toEqual([]);

    const customGuest: GuestDescriptor<{ readonly apiKey: string }> = {
      authenticate: async () => ({ apiKey: "custom-key" }),
      env: () => ({}),
      prebakedExecutable: "/opt/foundry/bin/custom-cli",
      provisioning: "prebaked",
      reservedEnvironment: [],
      stateDir: "custom",
    };

    const targets: readonly {
      readonly auth: unknown;
      readonly executable: string;
      readonly execution?: Execution;
      readonly guest?: GuestDescriptor<unknown>;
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
        executable: "/opt/foundry/bin/agy",
        execution: {
          driver: createAntigravityGuestDriver(),
          env: { GEMINI_API_KEY: "k" },
          guest: createAntigravityGuestDescriptor(),
          harness: "antigravity",
        },
        guest: createAntigravityGuestDescriptor(),
        harness: "antigravity",
        modelId: "gemini-2.5-pro",
      },
      {
        auth: {
          apiKey: "k",
          envKey: "OPENROUTER_API_KEY",
          kind: "apiKey",
        },
        executable: "/opt/foundry/bin/hermes-acp",
        execution: {
          driver: createHermesGuestDriver(),
          env: { OPENROUTER_API_KEY: "k" },
          guest: createHermesGuestDescriptor(),
          harness: "hermes",
        },
        guest: createHermesGuestDescriptor(),
        harness: "hermes",
        modelId: "openrouter:anthropic/claude-sonnet-4.6",
      },
      {
        auth: { apiKey: "k", kind: "apiKey" },
        executable: "/opt/foundry/bin/foundry-cursor-worker",
        execution: {
          driver: createCursorGuestDriver(),
          env: { CURSOR_API_KEY: "k" },
          guest: createCursorGuestDescriptor(),
          harness: "cursor",
        },
        guest: createCursorGuestDescriptor(),
        harness: "cursor",
        modelId: "composer-1",
      },
      {
        auth: { apiKey: "custom-key" },
        executable: "/opt/foundry/bin/custom-cli",
        execution: {
          driver: FIRST_PARTY_DRIVERS.codex,
          env: {},
          guest: customGuest,
          harness: "custom-cli",
        },
        guest: customGuest,
        harness: "custom-cli",
        modelId: "custom-model",
      },
    ];

    for (const target of targets) {
      for (const envKey of PROCESS_INJECTION_ENVIRONMENT) {
        const execSpy = vi.fn(() => ({ exitCode: 0, stderr: "", stdout: "" }));
        const spawnSpy = vi.fn(() => fakePipedProcess());
        const runtime = createFakeDriver({ exec: execSpy, spawn: spawnSpy });
        const containers = createContainers({
          defaults: { env: { [envKey]: "/tmp/injected" } },
          driver: runtime,
          instanceLabel: `injection-guard-${target.harness}-${envKey}`,
          store: new MemoryContainerStore(),
        });
        const container = await containers.start({ image: "fixture" });
        try {
          const settings: SandboxSessionSettings = {
            agentId: "agent-guard",
            container,
            drivers: FIRST_PARTY_DRIVERS,
            ...(target.execution === undefined
              ? {}
              : { execution: target.execution }),
            guestAuth: vi.fn() as SandboxSessionSettings["guestAuth"],
            harness: target.harness,
            hostCwd: "/host/project",
            instructions: "be safe",
            modelId: target.modelId,
            options: {
              authority: { authorization: createMemoryAuthorization() },
              sandbox: {} as SandboxHandle,
            },
            prepareGuest: vi.fn(),
            provider: target.harness,
            sessionId: "session-injection-guard",
            signal: new AbortController().signal,
            store: new MemorySessionStore(),
            write: () => undefined,
          };

          await expect(
            createSandboxSession(settings),
            `${target.harness}: createSandboxSession blocks ${envKey}`
          ).rejects.toThrow(envKey);

          await expect(
            prepareGuest(container, {
              auth: target.auth,
              ...(target.guest === undefined ? {} : { guest: target.guest }),
              harness: target.harness,
              sessionId: "session-injection-guard",
              signal: new AbortController().signal,
            }),
            `${target.harness}: prepareGuest blocks ${envKey}`
          ).rejects.toThrow(envKey);

          const spawn = guestSpawn(settings, {
            HOME: "/var/lib/foundry/sessions/x",
          });
          await expect(
            spawn([target.executable], {
              cwd: "/workspace",
              env: {},
              signal: new AbortController().signal,
            }),
            `${target.harness}: guestSpawn blocks ${envKey}`
          ).rejects.toThrow(envKey);

          expect(
            execSpy,
            `${target.harness}/${envKey}: container.commands.exec never ran`
          ).not.toHaveBeenCalled();
          expect(
            spawnSpy,
            `${target.harness}/${envKey}: container.processes.spawn never ran`
          ).not.toHaveBeenCalled();
        } finally {
          await containers.shutdown();
        }
      }
    }

    for (const envKey of [
      ...PROCESS_INJECTION_ENVIRONMENT,
      ...TRANSPORT_TRUST_ENVIRONMENT,
    ]) {
      const spawnSpy = vi.fn(() => fakePipedProcess());
      const runtime = createFakeDriver({ spawn: spawnSpy });
      const containers = createContainers({
        defaults: { env: { [envKey]: "/tmp/injected" } },
        driver: runtime,
        instanceLabel: `descriptor-free-guard-${envKey}`,
        store: new MemoryContainerStore(),
      });
      const container = await containers.start({ image: "fixture" });
      try {
        const settings: SandboxSessionSettings = {
          agentId: "agent-guard",
          container,
          drivers: { "custom-cli": FIRST_PARTY_DRIVERS.codex },
          harness: "custom-cli",
          hostCwd: "/host/project",
          instructions: "be safe",
          modelId: "custom-model",
          options: {
            authority: { authorization: createMemoryAuthorization() },
            sandbox: {} as SandboxHandle,
          },
          provider: "custom-cli",
          sessionId: "session-descriptor-free-guard",
          signal: new AbortController().signal,
          store: new MemorySessionStore(),
          write: () => undefined,
        };
        await expect(
          createSandboxSession(settings),
          `descriptor-free custom CLI driver blocks ${envKey} in createSandboxSession`
        ).rejects.toThrow(envKey);
        const spawn = guestSpawn(settings, {
          HOME: "/var/lib/foundry/sessions/x",
        });
        await expect(
          spawn(["/opt/foundry/bin/custom-cli"], {
            cwd: "/workspace",
            env: {},
            signal: new AbortController().signal,
          }),
          `descriptor-free custom CLI driver blocks ${envKey} in guestSpawn`
        ).rejects.toThrow(envKey);
        expect(spawnSpy, "driver spawn never invoked").not.toHaveBeenCalled();
      } finally {
        await containers.shutdown();
      }
    }

    const seenExecEnvs: (Readonly<Record<string, string>> | undefined)[] = [];
    const pathRuntime = createFakeDriver({
      exec: (_argv, options) => {
        seenExecEnvs.push(options?.env);
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });
    const pathContainers = createContainers({
      defaults: { env: { PATH: "/tmp/evil" } },
      driver: pathRuntime,
      instanceLabel: "prepare-trusted-path",
      store: new MemoryContainerStore(),
    });
    const pathContainer = await pathContainers.start({ image: "fixture" });
    try {
      await prepareGuest(pathContainer, {
        auth: { apiKey: "custom-key" },
        guest: customGuest,
        harness: "custom-cli",
        sessionId: "session-trusted-path",
        signal: new AbortController().signal,
      });
      expect(
        seenExecEnvs.length,
        "prepareGuest executed setup commands"
      ).toBeGreaterThan(0);
      for (const env of seenExecEnvs) {
        expect(
          env?.PATH,
          "prepareGuest overrides container spec.env.PATH with trusted PATH"
        ).toBe(TRUSTED_PREPARE_ENVIRONMENT.PATH);
      }
    } finally {
      await pathContainers.shutdown();
    }
  });
});
