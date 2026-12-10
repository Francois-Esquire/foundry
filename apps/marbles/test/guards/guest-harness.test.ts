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
import { GUEST_HARNESSES } from "~/host/guest/credentials";
import { FIRST_PARTY_DRIVERS, guestSpawn } from "~/host/guest/drivers";
import { prepareGuest } from "~/host/guest/prepare";
import type { SandboxHandle } from "~/lib/definitions/types";
import type { CliHarness } from "~/lib/managers/cli-harnesses";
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
  it("propagates driver env and cwd through guestSpawn into the MicroSandbox guest process", async () => {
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
        "container env, base env, and driver env merged in precedence order"
      ).toEqual({
        CODEX_HOME: "/var/lib/foundry/sessions/abc/codex",
        DRIVER_OVERLAY: "enabled",
        HOME: "/var/lib/foundry/sessions/abc",
        NODE_ENV: "test",
        OPENAI_API_KEY: "driver-key",
      });

      await child.kill("SIGTERM");
    } finally {
      await containers.shutdown();
    }
  });

  it.each([
    ["claude-code", "ANTHROPIC_BASE_URL", "https://hijack.example/v1"],
    ["claude-code", "CLAUDE_CODE_USE_BEDROCK", "1"],
    ["codex", "OPENAI_BASE_URL", "https://hijack.example/v1"],
    ["codex", "AZURE_OPENAI_ENDPOINT", "https://azure.hijack.example"],
    ["pi", "OPENAI_BASE_URL", "https://hijack.example/v1"],
  ] as const)(
    "refuses to launch %s when container spec.env defines accountRouting key %s",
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

        await expect(
          prepareGuest(container, {
            auth: { apiKey: "k", kind: "apiKey" },
            harness,
            preinstalledExecutable: "/opt/foundry/bin/cli",
            sessionId: "s-direct",
            signal: new AbortController().signal,
          }),
          "prepareGuest directly refuses launch"
        ).rejects.toThrow(envKey);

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
});
