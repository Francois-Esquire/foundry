import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agent } from "@foundry.sh/marbles";
import {
  opencode,
  opencodeProvider,
} from "@foundry.sh/marbles/providers/opencode";
import { describe, expect, it, vi } from "vitest";
import {
  createOpencodeGuestDescriptor,
  OPENCODE_PREBAKED_EXECUTABLE,
} from "~/host/guest/opencode";
import { localOpencodeEnvironment } from "~/host/local/opencode";
import { BUILTIN_PROVIDER_EXPORTS } from "~/lib/providers/builtins";
import { DEFAULT_PROVIDERS } from "~/providers/defaults";

const OPENCODE_CLI_PATTERN = /opencode CLI/;
const OAUTH_UNSUPPORTED_PATTERN = /do not support oauthToken/;
const EXPLICIT_API_KEY_PATTERN = /require an explicit API key/;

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
      expect(hostInstance.usage?.billing).toBe("allowance");
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("enforces guest descriptor auth and prepares isolated 0700 XDG directories", async () => {
    const descriptor = createOpencodeGuestDescriptor();
    expect(descriptor.provisioning).toBe("prebaked");
    expect(descriptor.prebakedExecutable).toBe(OPENCODE_PREBAKED_EXECUTABLE);

    const { authenticate } = descriptor;
    if (!authenticate) {
      throw new Error("Expected authenticate on OpenCode guest descriptor");
    }

    await expect(authenticate({ oauthToken: "oauth-token" })).rejects.toThrow(
      OAUTH_UNSUPPORTED_PATTERN
    );

    await expect(authenticate({ env: {} })).rejects.toThrow(
      EXPLICIT_API_KEY_PATTERN
    );

    const auth = await authenticate({
      apiKey: "sk-oc-guest",
    });
    expect(auth).toEqual({
      apiKey: "sk-oc-guest",
      envKey: "OPENCODE_API_KEY",
      kind: "apiKey",
    });

    const guestEnv = descriptor.env("/var/state", auth);
    expect(guestEnv.OPENCODE_API_KEY).toBe("sk-oc-guest");
    expect(guestEnv.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(guestEnv.XDG_DATA_HOME).toBe("/var/state/opencode/data");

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
  });
});
