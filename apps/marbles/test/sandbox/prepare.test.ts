import { createContainers } from "@foundry/sandbox/node";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { describe, expect, it, vi } from "vitest";
import { guestAuth } from "~/host/guest/credentials";
import { guestArtifact, prepareGuest } from "~/host/guest/prepare";
import { CLI_HARNESSES } from "~/lib/managers/cli-harnesses";

describe("guest CLI preparation", () => {
  it("pins the SDK paired native binaries for both Linux architectures", () => {
    expect(guestArtifact("pi", "aarch64")).toMatchObject({
      archive: {
        sha256:
          "7fd2ea14fca390ebf9f47438baaef07c4b3d13db7cc8e459831118391b7ea65b",
        url: "https://github.com/earendil-works/pi/releases/download/v1.3.0/pi-linux-arm64.tar.gz",
      },
      executable: "/opt/foundry/pi/pi",
      version: "1.3.0",
    });
    expect(guestArtifact("pi", "x86_64").archive?.sha256).toBe(
      "24f5be328b66d4da36876296989501974f43ab8434fbb57c35c523a3ea505ded"
    );
    expect(guestArtifact("claude-code", "aarch64\n")).toMatchObject({
      executable: "/opt/foundry/bin/claude",
      files: [
        {
          executable: true,
          member: "package/claude",
          path: "/opt/foundry/bin/claude",
        },
      ],
      packageName: "@anthropic-ai/claude-agent-sdk-linux-arm64",
      version: "0.3.330",
    });
    const codex = guestArtifact("codex", "x86_64");
    expect(codex).toMatchObject({
      executable: "/opt/foundry/bin/codex",
      packageName: "@openai/codex",
      version: "0.144.6-linux-x64",
    });
    expect(codex.files).toContainEqual({
      executable: true,
      member: "package/vendor/x86_64-unknown-linux-musl/bin/codex",
      path: "/opt/foundry/bin/codex",
    });
    expect(codex.files).toContainEqual({
      executable: false,
      member: "package/vendor/x86_64-unknown-linux-musl/codex-package.json",
      path: "/opt/foundry/codex-package.json",
    });
    expect(guestArtifact("codex", "aarch64").files[0]?.member).toBe(
      "package/vendor/aarch64-unknown-linux-musl/bin/codex"
    );
    expect(() => guestArtifact("codex", "unknown")).toThrow(
      "Unsupported guest architecture"
    );
    expect(() => guestArtifact("codex", "constructor")).toThrow(
      "Unsupported guest architecture"
    );
  });

  it("installs before use, isolates writable state, and keeps keys out of persisted configuration", async () => {
    let installed = false;
    const runtime = createFakeDriver({
      exec: (command) => {
        if (command[0] === "uname") {
          return { exitCode: 0, stderr: "", stdout: "aarch64\n" };
        }
        if (command[0] === "chmod") {
          installed = true;
        }
        if (command[1] === "--version") {
          return {
            exitCode: installed ? 0 : 127,
            stderr: "",
            stdout: installed ? "2.1.330" : "",
          };
        }
        return { exitCode: 0, stderr: "", stdout: "" };
      },
    });
    const containers = createContainers({
      driver: runtime,
      instanceLabel: "prepare-test",
      store: new MemoryContainerStore(),
    });
    const container = await containers.start({
      image: "fixture",
    });
    try {
      const download = vi.fn(async () => ({
        "/opt/foundry/bin/claude": new Uint8Array([1, 2, 3]),
      }));
      const first = await prepareGuest(container, {
        auth: { apiKey: "key-first", kind: "apiKey" },
        download,
        harness: "claude-code",
        sessionId: "first",
        signal: new AbortController().signal,
      });
      const second = await prepareGuest(container, {
        auth: await guestAuth("claude-code", {
          apiKey: "key-second",
          env: {
            ANTHROPIC_API_KEY: "instance-key",
            ANTHROPIC_BASE_URL: "https://selected.example/v1",
          },
        }),
        download,
        harness: "claude-code",
        sessionId: "second",
        signal: new AbortController().signal,
      });
      expect(download).toHaveBeenCalledTimes(1);
      const codex = await prepareGuest(container, {
        auth: { apiKey: "codex-key", kind: "apiKey" },
        harness: "codex",
        preinstalledExecutable: "/opt/foundry/bin/codex",
        sessionId: "codex",
        signal: new AbortController().signal,
      });
      expect(codex.environment.PATH).toContain("/opt/foundry/codex-path");
      expect(first.environment.PATH).toBe(second.environment.PATH);
      expect(first.environment.PATH).not.toContain("/opt/foundry/codex-path");
      expect(first.environment.CLAUDE_CONFIG_DIR).not.toBe(
        second.environment.CLAUDE_CONFIG_DIR
      );
      expect(first.environment.ANTHROPIC_API_KEY).toBe("key-first");
      expect(second.environment.ANTHROPIC_API_KEY).toBe("key-second");
      expect(second.environment.ANTHROPIC_BASE_URL).toBe(
        "https://selected.example/v1"
      );
      expect(JSON.stringify(container.row)).not.toContain("key-first");
      expect(
        JSON.stringify([...(runtime.handles[0]?.files ?? [])])
      ).not.toContain("key-first");
      expect(first.environment.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    } finally {
      await containers.shutdown();
    }
  });
});

describe("guest environments", () => {
  it("sends each harness only its own credential", () => {
    expect(
      CLI_HARNESSES.pi.env("/state", { apiKey: "pi-key", kind: "apiKey" })
    ).toEqual({
      FOUNDRY_PI_API_KEY: "pi-key",
      PI_CODING_AGENT_DIR: "/state/pi",
      PI_SKIP_VERSION_CHECK: "1",
      PI_TELEMETRY: "0",
    });
    expect(
      CLI_HARNESSES["claude-code"].env("/state", {
        kind: "oauth",
        token: "subscription",
      })
    ).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "subscription",
      CLAUDE_CONFIG_DIR: "/state/claude",
    });
    expect(
      CLI_HARNESSES.codex.env("/state", { apiKey: "key", kind: "apiKey" })
    ).toEqual({ CODEX_HOME: "/state/codex", OPENAI_API_KEY: "key" });
    expect(
      CLI_HARNESSES.codex.env("/state", {
        kind: "chatgpt",
        tokens: { accessToken: "token", chatgptAccountId: "account" },
      })
    ).toEqual({ CODEX_HOME: "/state/codex" });
  });
});

describe("guest authentication", () => {
  it("prefers the session's key and refuses a blank credential", async () => {
    for (const [harness, variable] of [
      ["claude-code", "ANTHROPIC_BASE_URL"],
      ["codex", "OPENAI_BASE_URL"],
    ] as const) {
      await expect(
        guestAuth(harness, { env: { [variable]: "relative-endpoint" } })
      ).rejects.toThrow(`Invalid ${variable} for sandbox sessions`);
    }
    await expect(
      guestAuth("codex", { apiKey: "key", oauthToken: "ignored" })
    ).resolves.toEqual({ apiKey: "key", kind: "apiKey" });
    await expect(guestAuth("claude-code", { apiKey: "  " })).rejects.toThrow(
      "claude-code requires explicit per-session authentication"
    );
    await expect(
      guestAuth("claude-code", { oauthToken: "explicit" })
    ).resolves.toEqual({ kind: "oauth", token: "explicit" });
    await expect(guestAuth("claude-code", { oauthToken: " " })).rejects.toThrow(
      "explicit per-session authentication"
    );
    await expect(guestAuth("codex", { apiKey: "\t " })).rejects.toThrow(
      "codex requires explicit per-session authentication"
    );
  });

  it("authenticates through descriptor options and falls through for an empty key", async () => {
    const tokens = { accessToken: "access", chatgptAccountId: "account" };
    const authenticators = {
      "claude-code": vi.fn(async ({ oauthToken }: { oauthToken?: string }) => ({
        kind: "oauth" as const,
        token: oauthToken ?? "keychain",
      })),
      codex: vi.fn(async () => ({ kind: "chatgpt" as const, tokens })),
      pi: vi.fn(async () => ({ apiKey: "pi-key", kind: "apiKey" as const })),
    };
    await expect(
      guestAuth("codex", { apiKey: "" }, authenticators)
    ).resolves.toEqual({
      kind: "chatgpt",
      tokens,
    });
    await expect(
      guestAuth(
        "claude-code",
        { apiKey: "", oauthToken: "explicit" },
        authenticators
      )
    ).resolves.toEqual({ kind: "oauth", token: "explicit" });
    await expect(guestAuth("claude-code", {}, authenticators)).resolves.toEqual(
      {
        kind: "oauth",
        token: "keychain",
      }
    );
    await expect(
      guestAuth("codex", { apiKey: "key" }, authenticators)
    ).resolves.toEqual({
      apiKey: "key",
      kind: "apiKey",
    });
    await expect(
      guestAuth(
        "codex",
        {
          apiKey: "key",
          env: { OPENAI_BASE_URL: "https://custom.example/v1" },
        },
        authenticators
      )
    ).rejects.toThrow("unsupported in a sandbox");
    expect(authenticators.codex).toHaveBeenCalledOnce();
  });
});
