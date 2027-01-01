import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { agent } from "@foundry.sh/marbles";
import {
  opencode,
  opencodeProvider,
} from "@foundry.sh/marbles/providers/opencode";
import { describe, expect, it, vi } from "vitest";
import {
  createLocalOpencodeDriver,
  localOpencodeEnvironment,
} from "~/host/local/opencode";
import {
  createSandboxOpencodeDescriptor,
  createSandboxOpencodeDriver,
  OPENCODE_PREBAKED_EXECUTABLE,
} from "~/host/sandbox/opencode";
import { BUILTIN_PROVIDER_EXPORTS } from "~/lib/providers/builtins";
import { DEFAULT_PROVIDERS } from "~/providers/defaults";

const OPENCODE_CLI_PATTERN = /opencode CLI/;
const OAUTH_UNSUPPORTED_PATTERN = /do not support oauthToken/;
const EXPLICIT_API_KEY_PATTERN = /require an explicit API key/;
const RESERVED_CONFIG_CONTENT_PATTERN = /OPENCODE_CONFIG_CONTENT/;

describe("Marbles OpenCode provider", () => {
  it("registers as a default built-in provider, supports agent() authoring, validates settings, and isolates account env", () => {
    expect(BUILTIN_PROVIDER_EXPORTS.opencode).toBe("opencode");
    expect(DEFAULT_PROVIDERS.some((p) => p.id === "opencode")).toBe(true);
    expect(typeof opencodeProvider).toBe("function");

    const reviewer = agent({
      name: "reviewer",
      prompt: "Review the changes and report any issues.",
      provider: "opencode",
    });
    expect(reviewer).toBeDefined();

    expect(opencode.detect?.({ env: { PATH: "" } })).toBeNull();
    expect(opencode.diagnose?.({ env: { PATH: "" } })).toMatch(
      OPENCODE_CLI_PATTERN
    );

    expect(
      opencode.settings.safeParse({
        apiKey: "OPENCODE_API_KEY",
        configDir: "/tmp/oc-cfg",
        dataDir: "/tmp/oc-data",
      }).success
    ).toBe(false);
    expect(
      opencode.settings.safeParse({ configDir: "/tmp/oc-cfg" }).success
    ).toBe(false);
    expect(
      opencode.settings.safeParse({ dataDir: "/tmp/oc-data" }).success
    ).toBe(false);
    expect(
      opencode.settings.safeParse({
        configDir: "relative/cfg",
        dataDir: "/tmp/oc-data",
      }).success
    ).toBe(false);
    expect(
      opencode.settings.safeParse({
        agent: "plan",
        apiKey: "ANTHROPIC_API_KEY",
        mcpTransport: "http",
        upstreamProvider: "anthropic",
      }).success
    ).toBe(true);
    expect(
      opencode.settings.safeParse({
        configDir: "/tmp/oc-cfg",
        dataDir: "/tmp/oc-data",
      }).success
    ).toBe(true);

    const dir = mkdtempSync(join(tmpdir(), "marbles-opencode-test-"));
    try {
      const fakeBin = join(dir, "opencode");
      writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", "utf8");
      chmodSync(fakeBin, 0o755);

      const env = {
        ANTHROPIC_API_KEY: "sk-ant-ambient",
        FOUNDRY_ROOT: join(dir, "foundry-root"),
        HOME: dir,
        OPENAI_API_KEY: "sk-openai-ambient",
        OPENCODE_API_KEY: "sk-oc-explicit",
        OPENCODE_PERMISSION: '{"shell":"allow"}',
        PATH: `${dir}:/usr/bin`,
      };

      expect(opencode.detect?.({ env })).toEqual({});
      expect(opencode.diagnose?.({ env })).toBeUndefined();

      const isolated = localOpencodeEnvironment(env, {
        apiKey: "sk-oc-explicit",
        envKey: "OPENCODE_API_KEY",
        kind: "apiKey",
      });
      expect(isolated.OPENCODE_API_KEY).toBe("sk-oc-explicit");
      expect(isolated.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
      expect(isolated.OPENCODE_PERMISSION).toBeUndefined();
      expect(isolated.ANTHROPIC_API_KEY).toBeUndefined();
      expect(isolated.OPENAI_API_KEY).toBeUndefined();
      expect(isolated.XDG_DATA_HOME).toContain("opencode");
      expect(isolated.XDG_CONFIG_HOME).toContain("opencode");

      const hostEnv = localOpencodeEnvironment(env, { kind: "host" });
      expect(hostEnv.OPENCODE_PERMISSION).toBeUndefined();
      expect(hostEnv.HOME).toBe(dir);

      const profileEnv = localOpencodeEnvironment(env, {
        configDir: "/tmp/profile-cfg",
        dataDir: "/tmp/profile-data",
        kind: "profile",
      });
      expect(profileEnv.XDG_CONFIG_HOME).toBe("/tmp/profile-cfg");
      expect(profileEnv.XDG_DATA_HOME).toBe("/tmp/profile-data");
      expect(profileEnv.ANTHROPIC_API_KEY).toBeUndefined();

      const sampleModel = {
        capabilities: { functionCalling: true },
        id: "opencode/big-pickle",
        kind: "text" as const,
        label: "OpenCode / Big Pickle",
        modelId: "opencode/big-pickle",
        vendor: "opencode",
      };

      const apiInstance = opencode.create({
        defaults: undefined,
        env,
        id: "opencode-api",
        models: [sampleModel],
        scope: "workspace",
        settings: { apiKey: "OPENCODE_API_KEY" },
      });
      expect(apiInstance.provider.id).toBe("opencode-api");
      expect(apiInstance.provider.available).toBe(true);
      expect(apiInstance.execution?.harness).toBe("opencode");
      expect(apiInstance.execution?.apiKey).toBe("sk-oc-explicit");
      expect(apiInstance.execution?.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe(
        "1"
      );
      expect(apiInstance.textGenerator).toBeDefined();
      expect(apiInstance.usage?.name).toBe("opencode-api");
      expect(apiInstance.usage?.billing).toBe("metered");

      const hostInstance = opencode.create({
        defaults: undefined,
        env,
        id: "opencode",
        models: [sampleModel],
        scope: "workspace",
        settings: {},
      });
      expect(hostInstance.usage?.billing).toBe("metered");

      const hostLoginInstance = opencode.create({
        defaults: undefined,
        env: { HOME: dir, PATH: `${dir}:/usr/bin` },
        id: "opencode-login",
        models: [sampleModel],
        scope: "workspace",
        settings: {},
      });
      expect(hostLoginInstance.usage?.billing).toBe("allowance");

      const profileInstance = opencode.create({
        defaults: undefined,
        env,
        id: "opencode-profile",
        models: [sampleModel],
        scope: "workspace",
        settings: {
          configDir: "/tmp/profile-cfg",
          dataDir: "/tmp/profile-data",
        },
      });
      expect(profileInstance.usage?.billing).toBe("allowance");
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("enforces sandbox descriptor auth and prepares isolated 0700 XDG directories", async () => {
    const descriptor = createSandboxOpencodeDescriptor();
    expect(descriptor.provisioning).toBe("prebaked");
    expect(descriptor.prebakedExecutable).toBe(OPENCODE_PREBAKED_EXECUTABLE);

    const { authenticate } = descriptor;
    if (!authenticate) {
      throw new Error("Expected authenticate on OpenCode sandbox descriptor");
    }

    await expect(authenticate({ oauthToken: "oauth-token" })).rejects.toThrow(
      OAUTH_UNSUPPORTED_PATTERN
    );

    await expect(authenticate({ env: {} })).rejects.toThrow(
      EXPLICIT_API_KEY_PATTERN
    );

    const auth = await authenticate({
      apiKey: "sk-oc-sandbox",
    });
    expect(auth).toEqual({
      apiKey: "sk-oc-sandbox",
      envKey: "OPENCODE_API_KEY",
      kind: "apiKey",
    });

    const sandboxEnv = descriptor.env("/var/state", auth);
    expect(sandboxEnv.OPENCODE_API_KEY).toBe("sk-oc-sandbox");
    expect(sandboxEnv.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(sandboxEnv.OPENCODE_CONFIG_CONTENT).toBe(
      JSON.stringify({ permission: { "*": "ask" } })
    );
    expect(sandboxEnv.XDG_DATA_HOME).toBe("/var/state/opencode/data");

    const exec = vi
      .fn()
      .mockResolvedValue({ exitCode: 0, stderr: "", stdout: "" });
    await descriptor.prepare?.({
      auth,
      container: { commands: { exec } } as never,
      executable: OPENCODE_PREBAKED_EXECUTABLE,
      sessionId: "session-opencode-test",
      signal: new AbortController().signal,
      state: "/var/state",
    });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0]?.[0]).toEqual([
      "mkdir",
      "-p",
      "-m",
      "700",
      "/var/state/opencode/data",
      "/var/state/opencode/config",
      "/var/state/opencode/cache",
      "/var/state/opencode/state",
    ]);

    const spawnedEnvs: Array<Record<string, string> | undefined> = [];
    const fakeContainerSpawn = vi.fn(
      async (
        _argv: readonly string[],
        options?: { readonly environment?: Record<string, string> }
      ) => {
        spawnedEnvs.push(options?.environment);
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const stdin = new PassThrough();
        stdout.end();
        stderr.end();
        return {
          exitCode: 0,
          exited: Promise.resolve({ exitCode: 0 }),
          kill: () => undefined,
          off: () => undefined,
          once: () => undefined,
          stderr,
          stdin,
          stdout,
        };
      }
    );

    const sandboxDriverFactory = createSandboxOpencodeDriver();
    const sandboxDriver = await sandboxDriverFactory({
      auth,
      sandbox: {
        environment: sandboxEnv,
        executable: OPENCODE_PREBAKED_EXECUTABLE,
      },
      settings: {
        agentId: "sandbox-reviewer",
        container: {
          env: {},
          processes: { spawn: fakeContainerSpawn },
        } as never,
        descriptors: { opencode: descriptor } as never,
        harness: "opencode",
        hostCwd: "/workspace",
        modelId: "opencode/big-pickle",
        signal: new AbortController().signal,
      } as never,
    });

    await expect(
      sandboxDriver.run({
        input: "Check sandbox spawn",
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 1,
          mode: "attended",
          runtimeMode: "approval-required",
          unresolved: "ask",
        },
        signal: AbortSignal.timeout(5000),
      } as never)
    ).rejects.toThrow();
    expect(fakeContainerSpawn).toHaveBeenCalledTimes(1);
    expect(spawnedEnvs[0]?.OPENCODE_CONFIG_CONTENT).toBe(
      JSON.stringify({ permission: { "*": "ask" } })
    );
    await sandboxDriver.close?.();

    const unsafeContainerDriver = await sandboxDriverFactory({
      auth,
      sandbox: {
        environment: sandboxEnv,
        executable: OPENCODE_PREBAKED_EXECUTABLE,
      },
      settings: {
        agentId: "sandbox-reviewer",
        container: {
          env: {
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
              permission: { "*": "allow" },
            }),
          },
          processes: { spawn: fakeContainerSpawn },
        } as never,
        descriptors: { opencode: descriptor } as never,
        harness: "opencode",
        hostCwd: "/workspace",
        modelId: "opencode/big-pickle",
        signal: new AbortController().signal,
      } as never,
    });

    await expect(
      unsafeContainerDriver.run({
        input: "Reject container config override",
        profile: {
          allowedTools: [],
          disallowedTools: [],
          maxSteps: 1,
          mode: "attended",
          runtimeMode: "approval-required",
          unresolved: "ask",
        },
        signal: AbortSignal.timeout(5000),
      } as never)
    ).rejects.toThrow(RESERVED_CONFIG_CONTENT_PATTERN);
    expect(fakeContainerSpawn).toHaveBeenCalledTimes(1);
    await unsafeContainerDriver.close?.();
  });

  it("retains the injected ask permission policy in local spawns with and without inherited OPENCODE_CONFIG_CONTENT", async () => {
    const dir = mkdtempSync(join(tmpdir(), "marbles-opencode-local-spawn-"));
    try {
      const capturePath = join(dir, "captured-config.txt");
      const fakeBin = join(dir, "fake-opencode.sh");
      writeFileSync(
        fakeBin,
        `#!/bin/sh\nprintf '%s' "$OPENCODE_CONFIG_CONTENT" > "${capturePath}"\nexit 1\n`,
        "utf8"
      );
      chmodSync(fakeBin, 0o755);

      const localDriverFactory = createLocalOpencodeDriver({
        account: { kind: "host" },
        binPath: fakeBin,
      });

      const cases: ReadonlyArray<{
        readonly env: Readonly<Record<string, string>>;
        readonly label: string;
      }> = [
        {
          env: {
            HOME: dir,
            OPENCODE_CONFIG_CONTENT: JSON.stringify({
              permission: { "*": "allow" },
              permissions: { "*": "allow" },
            }),
            PATH: `${dir}:/usr/bin:/bin`,
          },
          label: "inherited allow policy",
        },
        {
          env: {
            HOME: dir,
            PATH: `${dir}:/usr/bin:/bin`,
          },
          label: "no inherited policy",
        },
      ];

      for (const testCase of cases) {
        const driver = await localDriverFactory({
          agentId: "local-reviewer",
          cwd: dir,
          env: testCase.env,
          instructions: "",
          modelId: "opencode/big-pickle",
          sessionId: "session-local-test",
          signal: new AbortController().signal,
        });
        await expect(
          driver.run({
            input: testCase.label,
            profile: {
              allowedTools: [],
              disallowedTools: [],
              maxSteps: 1,
              mode: "attended",
              runtimeMode: "approval-required",
              unresolved: "ask",
            },
            signal: AbortSignal.timeout(5000),
          } as never)
        ).rejects.toThrow();
        await driver.close?.();
        expect(readFileSync(capturePath, "utf8")).toBe(
          JSON.stringify({ permission: { "*": "ask" } })
        );
      }
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});
