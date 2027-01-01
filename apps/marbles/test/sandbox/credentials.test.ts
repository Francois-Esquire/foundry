import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { piCredential, sandboxAuth } from "~/host/sandbox/credentials";

it("accepts an explicitly supplied Claude setup token via session options or provider env and rejects missing credentials without reading host login files", async () => {
  const root = mkdtempSync(join(tmpdir(), "marbles-claude-no-read-"));
  const claudeDir = join(root, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(
    join(claudeDir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "host-file-secret",
        expiresAt: Date.now() + 3_600_000,
        refreshToken: "host-only-refresh",
      },
    })
  );
  const saved = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "host-process-token";
  try {
    await expect(
      sandboxAuth("claude-code", { oauthToken: "setup-token" }),
      "session oauthToken"
    ).resolves.toEqual({ kind: "oauth", token: "setup-token" });
    await expect(
      sandboxAuth("claude-code", {
        env: { CLAUDE_CODE_OAUTH_TOKEN: "instance-token" },
      }),
      "provider env CLAUDE_CODE_OAUTH_TOKEN"
    ).resolves.toEqual({ kind: "oauth", token: "instance-token" });
    for (const [label, env] of [
      ["empty env", {}],
      ["host HOME with .credentials.json", { HOME: root }],
      [
        "CLAUDE_CONFIG_DIR with .credentials.json",
        { CLAUDE_CONFIG_DIR: claudeDir },
      ],
      ["blank CLAUDE_CODE_OAUTH_TOKEN", { CLAUDE_CODE_OAUTH_TOKEN: "   " }],
    ] as const) {
      const failure = sandboxAuth("claude-code", { env });
      await expect(
        failure,
        `${label}: names claude setup-token`
      ).rejects.toThrow("claude setup-token");
      await expect(
        failure,
        `${label}: names CLAUDE_CODE_OAUTH_TOKEN`
      ).rejects.toThrow("CLAUDE_CODE_OAUTH_TOKEN");
      await expect(
        failure,
        `${label}: names oauthToken setting`
      ).rejects.toThrow("oauthToken");
      await expect(failure, `${label}: mentions API key`).rejects.toThrow(
        "API key"
      );
      await expect(
        failure,
        `${label}: never leaks file secret`
      ).rejects.not.toThrow("host-file-secret");
    }
  } finally {
    if (saved === undefined) {
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    } else {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = saved;
    }
    rmSync(root, { force: true, recursive: true });
  }
});

it("resolves the selected Pi model credential on the host", async () => {
  const readKey = vi.fn(async () => "  current-key\n");
  expect(await piCredential("openai/gpt-5", readKey)).toBe("current-key");
  expect(readKey).toHaveBeenCalledWith("openai/gpt-5");
});

it("rejects blank Pi credentials and redacts CLI failures", async () => {
  await expect(piCredential(undefined, async () => "  ")).rejects.toThrow(
    "Pi login is unavailable"
  );
  const failure = piCredential(undefined, async () => {
    throw new Error("private-key-in-cli-output");
  });
  await expect(failure).rejects.toThrow("Pi login is unavailable");
  await expect(failure).rejects.not.toThrow("private-key-in-cli-output");
});

it("keeps a configured Claude API key with its endpoint and validates cloud routes", async () => {
  const env = {
    ANTHROPIC_API_KEY: "instance-key",
    ANTHROPIC_BASE_URL: "https://claude.example.test",
    ANTHROPIC_CUSTOM_HEADERS: "X-Org: acme",
    CLAUDE_CODE_OAUTH_TOKEN: "subscription",
  };
  await expect(sandboxAuth("claude-code", { env })).resolves.toEqual({
    apiKey: "instance-key",
    baseURL: env.ANTHROPIC_BASE_URL,
    customHeaders: "X-Org: acme",
    kind: "apiKey",
  });
  await expect(
    sandboxAuth("claude-code", {
      env: { ...env, CLAUDE_CODE_USE_VERTEX: "true" },
    })
  ).rejects.toThrow("Vertex AI is unsupported in sandboxes");
  await expect(
    sandboxAuth("claude-code", { env: { ...env, ANTHROPIC_API_KEY: "" } })
  ).rejects.toThrow("custom Claude Code endpoint");
  await expect(
    sandboxAuth("claude-code", {
      env: {
        ANTHROPIC_API_KEY: "instance-key",
        ANTHROPIC_BASE_URL: "http://gateway.corp.example/v1",
      },
    }),
    "rejects non-loopback plaintext HTTP endpoint"
  ).rejects.toThrow("Use an HTTPS URL");
  await expect(
    sandboxAuth("claude-code", {
      env: {
        ANTHROPIC_API_KEY: "instance-key",
        ANTHROPIC_BASE_URL: "https://user:pass@gateway.corp.example/v1",
      },
    }),
    "rejects embedded URL credentials"
  ).rejects.toThrow("without embedded credentials");
  await expect(
    sandboxAuth("claude-code", {
      env: {
        ANTHROPIC_API_KEY: "instance-key",
        ANTHROPIC_BASE_URL: "http://localhost:8080/v1",
      },
    }),
    "allows localhost HTTP for local proxy testing"
  ).resolves.toEqual({
    apiKey: "instance-key",
    baseURL: "http://localhost:8080/v1",
    kind: "apiKey",
  });
});

it("supports corporate bearer gateways, trusted user/managed settings.json precedence, and Bedrock/Foundry sandboxes", async () => {
  const root = mkdtempSync(join(tmpdir(), "marbles-claude-corp-"));
  const claudeDir = join(root, "claude-config");
  const managedPath = join(root, "managed-settings.json");
  mkdirSync(claudeDir, { recursive: true });

  try {
    await expect(
      sandboxAuth("claude-code", {
        env: {
          ANTHROPIC_AUTH_TOKEN: "gateway-bearer",
          ANTHROPIC_BASE_URL: "https://llm.corp.example/v1",
          ANTHROPIC_CUSTOM_HEADERS: "X-Tenant: core",
        },
      }),
      "direct corporate bearer gateway"
    ).resolves.toEqual({
      baseURL: "https://llm.corp.example/v1",
      customHeaders: "X-Tenant: core",
      kind: "bearer",
      token: "gateway-bearer",
    });

    writeFileSync(
      join(claudeDir, "settings.json"),
      JSON.stringify({
        apiKeyHelper: "printf 'must-not-run\\n'",
        env: {
          ANTHROPIC_AUTH_TOKEN: "user-settings-bearer",
          ANTHROPIC_BASE_URL: "https://user-gw.example",
          CLAUDE_CODE_OAUTH_TOKEN: "ignored-oauth-from-settings",
        },
      })
    );
    writeFileSync(
      managedPath,
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: "https://managed-gw.example",
          ANTHROPIC_CUSTOM_HEADERS: "X-Managed: true",
        },
      })
    );
    await expect(
      sandboxAuth("claude-code", {
        env: {
          CLAUDE_CODE_MANAGED_SETTINGS_PATH: managedPath,
          CLAUDE_CONFIG_DIR: claudeDir,
        },
      }),
      "managed settings override user settings"
    ).resolves.toEqual({
      baseURL: "https://managed-gw.example",
      customHeaders: "X-Managed: true",
      kind: "bearer",
      token: "user-settings-bearer",
    });

    await expect(
      sandboxAuth("claude-code", {
        env: {
          ANTHROPIC_API_KEY: "host-api-key",
          ANTHROPIC_MODEL: "corp-claude-sonnet",
          CLAUDE_CODE_MANAGED_SETTINGS_PATH: managedPath,
          CLAUDE_CONFIG_DIR: claudeDir,
        },
      }),
      "host API key preserves managed gateway URL, custom headers, and model overrides"
    ).resolves.toEqual({
      apiKey: "host-api-key",
      baseURL: "https://managed-gw.example",
      customHeaders: "X-Managed: true",
      kind: "apiKey",
      modelEnv: { ANTHROPIC_MODEL: "corp-claude-sonnet" },
    });

    await expect(
      sandboxAuth("claude-code", {
        env: {
          ANTHROPIC_API_KEY: "isolated-personal-key",
          CLAUDE_CODE_MANAGED_SETTINGS_PATH: managedPath,
          CLAUDE_CONFIG_DIR: claudeDir,
        },
        ignoreHostSettings: true,
      }),
      "bound personal API account ignores corporate settings.json and managed-settings.json"
    ).resolves.toEqual({
      apiKey: "isolated-personal-key",
      kind: "apiKey",
    });

    await expect(
      sandboxAuth("claude-code", {
        apiKey: "session-override-key",
        env: {
          ANTHROPIC_BASE_URL: "https://managed-gw.example",
          ANTHROPIC_CUSTOM_HEADERS: "Authorization: Bearer unrelated",
        },
      }),
      "per-session API key override does not inherit ambient custom headers"
    ).resolves.toEqual({
      apiKey: "session-override-key",
      baseURL: "https://managed-gw.example",
      kind: "apiKey",
    });

    await expect(
      sandboxAuth("claude-code", {
        env: {
          CLAUDE_CODE_MANAGED_SETTINGS_PATH: managedPath,
          CLAUDE_CONFIG_DIR: claudeDir,
        },
        sandboxAuthDir: "/var/lib/foundry/auth/claude/personal",
      }),
      "explicit mounted sandboxAuthDir is not hijacked by corporate settings.json"
    ).resolves.toEqual({
      configDir: "/var/lib/foundry/auth/claude/personal",
      kind: "sandbox-login",
    });

    writeFileSync(
      join(claudeDir, "settings.json"),
      JSON.stringify({
        env: { CLAUDE_CODE_USE_VERTEX: "1" },
      })
    );
    writeFileSync(managedPath, JSON.stringify({}));
    await expect(
      sandboxAuth("claude-code", {
        env: {
          CLAUDE_CODE_MANAGED_SETTINGS_PATH: managedPath,
          CLAUDE_CONFIG_DIR: claudeDir,
        },
      }),
      "CLAUDE_CODE_USE_VERTEX in settings.json fails closed"
    ).rejects.toThrow("Vertex AI is unsupported in sandboxes");

    writeFileSync(
      join(claudeDir, "settings.json"),
      JSON.stringify({
        apiKeyHelper: "printf 'must-not-run\\n'",
        env: {
          CLAUDE_CODE_OAUTH_TOKEN: "never-lifted-from-settings",
        },
      })
    );
    writeFileSync(managedPath, JSON.stringify({}));
    await expect(
      sandboxAuth("claude-code", {
        env: {
          CLAUDE_CODE_MANAGED_SETTINGS_PATH: managedPath,
          CLAUDE_CONFIG_DIR: claudeDir,
        },
      }),
      "CLAUDE_CODE_OAUTH_TOKEN and apiKeyHelper in settings.json are ignored"
    ).rejects.toThrow("Claude Code sandbox is not signed in");

    writeFileSync(
      join(claudeDir, "settings.json"),
      JSON.stringify({
        env: {
          AWS_BEARER_TOKEN_BEDROCK: "settings-bedrock",
          AWS_REGION: "us-east-1",
          CLAUDE_CODE_USE_BEDROCK: "1",
        },
      })
    );
    await expect(
      sandboxAuth("claude-code", {
        env: {
          CLAUDE_CODE_MANAGED_SETTINGS_PATH: managedPath,
          CLAUDE_CODE_OAUTH_TOKEN: "explicit-env-oauth",
          CLAUDE_CONFIG_DIR: claudeDir,
        },
      }),
      "explicit host CLAUDE_CODE_OAUTH_TOKEN is not displaced by settings Bedrock route"
    ).resolves.toEqual({
      kind: "oauth",
      token: "explicit-env-oauth",
    });

    await expect(
      sandboxAuth("claude-code", {
        env: {
          ANTHROPIC_CUSTOM_HEADERS: "X-Org: bedrock",
          AWS_ACCESS_KEY_ID: "unused-static-id",
          AWS_BEARER_TOKEN_BEDROCK: "bedrock-token",
          AWS_REGION: "us-east-1",
          AWS_SECRET_ACCESS_KEY: "unused-static-secret",
          CLAUDE_CODE_USE_BEDROCK: "1",
        },
      }),
      "Bedrock bearer auth preserves custom headers and omits unused static AWS keys"
    ).resolves.toEqual({
      env: {
        ANTHROPIC_CUSTOM_HEADERS: "X-Org: bedrock",
        AWS_BEARER_TOKEN_BEDROCK: "bedrock-token",
        AWS_REGION: "us-east-1",
        CLAUDE_CODE_USE_BEDROCK: "1",
      },
      kind: "cloud",
      provider: "bedrock",
    });
    await expect(
      sandboxAuth("claude-code", {
        env: { AWS_REGION: "us-east-1", CLAUDE_CODE_USE_BEDROCK: "1" },
      }),
      "Bedrock rejects missing credentials"
    ).rejects.toThrow("AWS_BEARER_TOKEN_BEDROCK");

    await expect(
      sandboxAuth("claude-code", {
        env: {
          ANTHROPIC_CUSTOM_HEADERS: "X-Org: foundry",
          ANTHROPIC_FOUNDRY_API_KEY: "foundry-key",
          ANTHROPIC_FOUNDRY_RESOURCE: "corp-foundry",
          CLAUDE_CODE_USE_FOUNDRY: "1",
        },
      }),
      "Microsoft Foundry auth preserves custom headers"
    ).resolves.toEqual({
      env: {
        ANTHROPIC_CUSTOM_HEADERS: "X-Org: foundry",
        ANTHROPIC_FOUNDRY_API_KEY: "foundry-key",
        ANTHROPIC_FOUNDRY_RESOURCE: "corp-foundry",
        CLAUDE_CODE_USE_FOUNDRY: "1",
      },
      kind: "cloud",
      provider: "foundry",
    });

    await expect(
      sandboxAuth("claude-code", {
        env: {
          CLAUDE_CODE_USE_BEDROCK: "1",
          CLAUDE_CODE_USE_FOUNDRY: "1",
        },
      }),
      "rejects multiple cloud providers enabled together"
    ).rejects.toThrow("Multiple Claude Code cloud providers");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("takes a sandbox's Codex login from the instance's CODEX_HOME, else its HOME", async () => {
  const root = mkdtempSync(join(tmpdir(), "marbles-codex-login-"));
  const login = (dir: string, token: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "auth.json"),
      JSON.stringify({
        tokens: { access_token: token, account_id: "acct", refresh_token: "r" },
      })
    );
  };
  try {
    login(join(root, "work"), "work-token");
    login(join(root, "home", ".codex"), "home-token");
    await expect(
      sandboxAuth("codex", { env: { CODEX_HOME: join(root, "work") } })
    ).resolves.toMatchObject({ tokens: { accessToken: "work-token" } });
    await expect(
      sandboxAuth("codex", { env: { HOME: join(root, "home") } })
    ).resolves.toMatchObject({ tokens: { accessToken: "home-token" } });
    await expect(
      sandboxAuth("codex", { env: { CODEX_HOME: join(root, "missing") } })
    ).rejects.toThrow("Codex subscription login is unavailable");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("asks the instance's configured Pi binary for its key", async () => {
  const root = mkdtempSync(join(tmpdir(), "marbles-pi-login-"));
  const bin = join(root, "my-pi");
  writeFileSync(bin, "#!/bin/sh\necho configured-pi-key\n");
  chmodSync(bin, 0o755);
  try {
    await expect(
      sandboxAuth("pi", { bin, env: { PATH: "/nonexistent" } })
    ).resolves.toEqual({ apiKey: "configured-pi-key", kind: "apiKey" });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
