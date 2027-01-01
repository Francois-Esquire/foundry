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

it("keeps a configured Claude API key with its endpoint and rejects unsupported cloud routes", async () => {
  const env = {
    ANTHROPIC_API_KEY: "instance-key",
    ANTHROPIC_BASE_URL: "https://claude.example.test",
    CLAUDE_CODE_OAUTH_TOKEN: "subscription",
  };
  await expect(sandboxAuth("claude-code", { env })).resolves.toEqual({
    apiKey: "instance-key",
    baseURL: env.ANTHROPIC_BASE_URL,
    kind: "apiKey",
  });
  await expect(
    sandboxAuth("claude-code", {
      env: { ...env, CLAUDE_CODE_USE_VERTEX: "true" },
    })
  ).rejects.toThrow("unsupported");
  await expect(
    sandboxAuth("claude-code", { env: { ...env, ANTHROPIC_API_KEY: "" } })
  ).rejects.toThrow("custom Claude Code endpoint");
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
