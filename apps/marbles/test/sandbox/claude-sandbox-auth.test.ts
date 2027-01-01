import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  assertDriverSupports,
  type Container,
  type ContainerSpecInput,
  type Containers,
  resolveContainerSpec,
  type SandboxPipedProcess,
} from "@foundry/sandbox";
import { resolveHostMountSpecs } from "@foundry/sandbox/node";
import { createMicrosandboxDriver } from "@foundry/sandbox/providers/microsandbox";
import { expect, it, vi } from "vitest";
import {
  CLAUDE_SANDBOX_AUTH_MOUNT_ID,
  CLAUDE_SANDBOX_AUTH_TARGET,
  type ClaudeSandboxLoginState,
  claudeAccountAuthDir,
  claudeAccountKey,
  claudeAuthRoot,
  claudeSandboxAuthMounts,
  claudeSandboxAuthStatus,
  claudeSandboxConfigDir,
  clearClaudeSandboxLogin,
  extractClaudeLoginUrl,
  foundryRootFrom,
  hasAnyClaudeSandboxLogin,
  hasClaudeSandboxLogin,
  resolveClaudeSandboxAuthDir,
  startClaudeSandboxLogin,
} from "~/host/claude-sandbox-auth";
import { sandboxAuth } from "~/host/sandbox/credentials";
import { CLI_HARNESSES } from "~/lib/managers/cli-harnesses";
import { persistentSpecHash } from "~/lib/managers/sandbox-policy";
import { diagnoseError } from "~/wizard/errors";
import { onboardingReport } from "~/wizard/onboarding";
import { freshSetup } from "../helpers/setup";

const HASHED_ACCOUNT_KEY = /^acct-[0-9a-f]{16}$/;

function createFakeProcess() {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdinChunks: string[] = [];
  let exitCode: number | null = null;
  let resolveExit!: (value: { readonly exitCode: number }) => void;
  const exited = new Promise<{ readonly exitCode: number }>((resolve) => {
    resolveExit = resolve;
  });
  const finish = (code: number) => {
    if (exitCode !== null) {
      return;
    }
    exitCode = code;
    stdout.end();
    stderr.end();
    emitter.emit("exit", code, null);
    resolveExit({ exitCode: code });
  };
  const stdin = new PassThrough();
  stdin.on("data", (chunk: Buffer) => {
    stdinChunks.push(chunk.toString("utf8"));
  });
  const proc: SandboxPipedProcess = Object.assign(emitter, {
    get exitCode() {
      return exitCode;
    },
    exited,
    kill: () => {
      finish(143);
    },
    stderr,
    stdin,
    stdout,
  }) as unknown as SandboxPipedProcess;
  return { finish, proc, stderr, stdinChunks, stdout };
}

it("manages ~/.foundry/auth/claude-code layout, login lifecycle, mount resolution, and wizard proposals end to end", async () => {
  const foundryRoot = mkdtempSync(join(tmpdir(), "marbles-claude-auth-"));
  try {
    expect(claudeAccountKey(), "default key").toBe("default");
    expect(claudeAccountKey("claude-code"), "default plugin id").toBe(
      "default"
    );
    expect(claudeAccountKey("claude-code:work"), "named account").toBe("work");
    expect(claudeAccountKey("../escape"), "unsafe id hashed").toMatch(
      HASHED_ACCOUNT_KEY
    );
    expect(
      claudeAccountKey(`claude-code:${"x".repeat(80)}`),
      "long ids normalize prefix before hashing"
    ).toBe(claudeAccountKey("x".repeat(80)));
    expect(
      foundryRootFrom({ rootDir: "/Users/me/.foundry/marbles" }),
      "marbles rootDir resolves up to top-level Foundry base directory"
    ).toBe("/Users/me/.foundry");
    expect(
      foundryRootFrom({ env: { FOUNDRY_ROOT: "/custom/foundry" } }),
      "falls back to FOUNDRY_ROOT via layout()"
    ).toBe("/custom/foundry");
    expect(claudeAuthRoot(foundryRoot), "auth root under foundry root").toBe(
      join(foundryRoot, "auth", "claude-code")
    );
    expect(claudeSandboxConfigDir("work"), "mounted config dir").toBe(
      `${CLAUDE_SANDBOX_AUTH_TARGET}/work`
    );

    expect(hasClaudeSandboxLogin(foundryRoot), "initially signed out").toBe(
      false
    );
    expect(
      hasAnyClaudeSandboxLogin(foundryRoot),
      "no accounts signed in yet"
    ).toBe(false);
    expect(
      claudeSandboxAuthMounts(foundryRoot),
      "no mount before sign-in"
    ).toEqual([]);

    expect(
      extractClaudeLoginUrl(
        "\u001b[32mOpen https://claude.ai/oauth/authorize?code=1&scope=user.\u001b[0m"
      ),
      "extracts ANSI-wrapped OAuth URL"
    ).toBe("https://claude.ai/oauth/authorize?code=1&scope=user");
    expect(
      extractClaudeLoginUrl(
        "Visit https://claude.com/cai/oauth/authorize?client_id=abc)"
      ),
      "extracts claude.com OAuth URL"
    ).toBe("https://claude.com/cai/oauth/authorize?client_id=abc");
    expect(
      extractClaudeLoginUrl(
        "Console login: https://console.anthropic.com/oauth/authorize?client_id=con"
      ),
      "extracts Console OAuth URL"
    ).toBe("https://console.anthropic.com/oauth/authorize?client_id=con");

    const states: ClaudeSandboxLoginState[] = [];
    const openedUrls: string[] = [];
    const fake = createFakeProcess();
    let containerClosed = false;
    const spawnedCalls: { readonly argv: readonly string[] }[] = [];
    const fakeContainer = {
      close: async () => {
        containerClosed = true;
      },
      commands: {
        exec: async (argv: readonly string[]) => {
          if (argv[0] === "sh" && argv[2]?.includes("script -qefc")) {
            return { exitCode: 0, stderr: "", stdout: "" };
          }
          if (argv[1] === "auth" && argv[2] === "status") {
            return {
              exitCode: 0,
              stderr: "",
              stdout: JSON.stringify({
                authMethod: "claude.ai",
                email: "dev@example.com",
                loggedIn: true,
                subscriptionType: "max",
              }),
            };
          }
          if (argv[0] === "test" && argv[1] === "-f") {
            return {
              exitCode: argv[2]?.includes("/default/.credentials.json") ? 0 : 1,
              stderr: "",
              stdout: "",
            };
          }
          return { exitCode: 0, stderr: "", stdout: "" };
        },
      },
      id: "login-container-1",
      processes: {
        spawn: async (argv: readonly string[]) => {
          spawnedCalls.push({ argv });
          return fake.proc;
        },
      },
    } as unknown as Container;

    const startedSpecs: ContainerSpecInput[] = [];
    const fakeContainers = {
      shutdown: vi.fn(async () => undefined),
      start: vi.fn(async (spec: ContainerSpecInput) => {
        startedSpecs.push(spec);
        return fakeContainer;
      }),
    } as unknown as Containers;

    const session = startClaudeSandboxLogin({
      containers: async () => fakeContainers,
      email: "dev@example.com",
      foundryRoot,
      loginMode: "sso",
      onState: (state) => states.push(state),
      openBrowser: async (url) => {
        openedUrls.push(url);
        return true;
      },
      prepareSandbox: async () => ({
        environment: { PATH: "/opt/foundry/bin:/usr/bin:/bin" },
        executable: "/opt/foundry/bin/claude",
      }),
    });

    await vi.waitFor(() => {
      expect(spawnedCalls.length).toBe(1);
    });
    expect(startedSpecs[0]?.network, "uses Microsandbox open network").toBe(
      "open"
    );
    expect(
      () =>
        assertDriverSupports(
          resolveContainerSpec({
            defaults: { image: "oven/bun:1-slim" },
            input: startedSpecs[0] ?? {},
            labels: {},
            name: "claude-login",
          }),
          createMicrosandboxDriver().capabilities
        ),
      "login container spec passes real Microsandbox capability admission"
    ).not.toThrow();
    expect(spawnedCalls[0]?.argv[0], "uses script PTY wrapper").toBe("script");
    expect(
      spawnedCalls[0]?.argv[2],
      "passes --sso and --email to claude auth login"
    ).toContain("'--sso' '--email' 'dev@example.com'");
    fake.stdout.write("Docs: https://claude.ai/docs\n");
    expect(
      openedUrls,
      "does not latch on non-OAuth Anthropic banner links"
    ).toEqual([]);
    fake.stdout.write("Visit https://claude.ai/oauth/authorize?client_id=te");
    expect(openedUrls, "does not emit truncated URL mid-chunk").toEqual([]);
    fake.stdout.write("st&state=xyz\nPaste code here > ");

    const urlInfo = await session.url;
    expect(urlInfo, "emits browser-opened URL").toEqual({
      browserOpened: true,
      url: "https://claude.ai/oauth/authorize?client_id=test&state=xyz",
    });
    expect(openedUrls).toEqual([urlInfo.url]);

    const accountDir = claudeAccountAuthDir(foundryRoot);
    expect(
      statSync(accountDir).mode.toString(8).slice(-3),
      "0700 directory perms"
    ).toBe("700");

    session.submitCode("auth-code-123");
    await vi.waitFor(() => {
      expect(fake.stdinChunks.join("")).toBe("auth-code-123\r");
    });
    writeFileSync(join(accountDir, ".credentials.json"), "{}");
    fake.finish(0);

    const result = await session.done;
    expect(result, "completed login result").toEqual({
      accountKey: "default",
      dir: accountDir,
      email: "dev@example.com",
      subscriptionType: "max",
    });
    expect(containerClosed, "ephemeral login container closed").toBe(true);
    expect(states.map((entry) => entry.phase)).toEqual([
      "preparing",
      "preparing",
      "awaiting-code",
      "verifying",
      "verifying",
      "authenticated",
    ]);

    expect(
      claudeSandboxAuthStatus(foundryRoot),
      "status reports signed in"
    ).toEqual({
      accountKey: "default",
      dir: accountDir,
      signedIn: true,
    });
    expect(
      claudeSandboxAuthMounts(foundryRoot),
      "unrequested sandbox receives zero Claude auth mounts"
    ).toEqual([]);
    expect(
      claudeSandboxAuthMounts(foundryRoot, "claude-code"),
      "per-account mount exposes only the selected account directory"
    ).toEqual([
      {
        access: "read-write",
        executable: false,
        id: CLAUDE_SANDBOX_AUTH_MOUNT_ID,
        source: { kind: "host-directory", path: accountDir },
        target: `${CLAUDE_SANDBOX_AUTH_TARGET}/default`,
      },
    ]);
    expect(
      () => claudeSandboxAuthMounts(foundryRoot, "claude-code:work"),
      "rejects mounting unsigned-in account"
    ).toThrow("not signed in");
    expect(
      () => claudeSandboxAuthMounts(foundryRoot, "codex"),
      "rejects unsupported auth provider"
    ).toThrow("Unsupported sandbox auth");
    expect(
      persistentSpecHash({ network: "open" }, "/ws", "read-write"),
      "persistentSpecHash distinguishes auth opt-in"
    ).not.toBe(
      persistentSpecHash(
        { auth: "claude-code", network: "open" },
        "/ws",
        "read-write"
      )
    );
    const workspaceDir = mkdtempSync(join(tmpdir(), "marbles-ws-only-"));
    try {
      await expect(
        resolveHostMountSpecs(
          [
            {
              access: "read-write",
              id: "workspace",
              source: {
                kind: "host-directory",
                path: claudeAuthRoot(foundryRoot),
              },
              target: "/workspace",
            },
          ],
          [workspaceDir],
          { [CLAUDE_SANDBOX_AUTH_MOUNT_ID]: [claudeAuthRoot(foundryRoot)] }
        ),
        "workspace mount cannot escape into Claude auth root"
      ).rejects.toThrow("escapes the trusted host roots");
      await expect(
        resolveHostMountSpecs(
          claudeSandboxAuthMounts(foundryRoot, "claude-code"),
          [workspaceDir],
          { [CLAUDE_SANDBOX_AUTH_MOUNT_ID]: [claudeAuthRoot(foundryRoot)] }
        ),
        "dedicated claude-auth mount is permitted under its scoped root"
      ).resolves.toHaveLength(1);
      await expect(
        resolveHostMountSpecs(
          [
            {
              access: "read-only",
              id: "constructor",
              source: { kind: "host-directory", path: workspaceDir },
              target: "/workspace",
            },
          ],
          [workspaceDir],
          { [CLAUDE_SANDBOX_AUTH_MOUNT_ID]: [claudeAuthRoot(foundryRoot)] }
        ),
        "inherited Object.prototype property names fall back to general roots"
      ).resolves.toHaveLength(1);
    } finally {
      rmSync(workspaceDir, { force: true, recursive: true });
    }

    const resolvedDir = await resolveClaudeSandboxAuthDir({
      container: fakeContainer,
      foundryRoot,
      harness: "claude-code",
      signal: new AbortController().signal,
    });
    expect(resolvedDir, "resolves mounted sandbox config dir").toBe(
      `${CLAUDE_SANDBOX_AUTH_TARGET}/default`
    );
    const resolvedFromDigest = await resolveClaudeSandboxAuthDir({
      authAccount: "claude-code",
      container: {
        ...fakeContainer,
        row: {
          ...fakeContainer.row,
          spec: JSON.stringify({
            labels: { "marbles.sandbox.auth": "claude-code" },
            mounts: claudeSandboxAuthMounts(foundryRoot, "claude-code"),
          }),
        },
      } as unknown as Container,
      foundryRoot,
      harness: "claude-code",
      providerInstanceId: "claude-code@sha256:0123456789abcdef",
      signal: new AbortController().signal,
    });
    expect(
      resolvedFromDigest,
      "mounted sandbox auth takes precedence over config digest providerInstanceId"
    ).toBe(`${CLAUDE_SANDBOX_AUTH_TARGET}/default`);

    const auth = await sandboxAuth("claude-code", {
      sandboxAuthDir: resolvedDir,
    });
    expect(auth, "sandboxAuth selects sandbox-login").toEqual({
      configDir: `${CLAUDE_SANDBOX_AUTH_TARGET}/default`,
      kind: "sandbox-login",
    });
    const env = CLI_HARNESSES["claude-code"].env("/var/lib/foundry/s1", auth);
    expect(env, "sandbox-login sets only CLAUDE_CONFIG_DIR").toEqual({
      CLAUDE_CONFIG_DIR: `${CLAUDE_SANDBOX_AUTH_TARGET}/default`,
    });

    const cleared = await clearClaudeSandboxLogin(foundryRoot);
    expect(cleared, "logout clears auth directory").toBe(true);
    expect(hasClaudeSandboxLogin(foundryRoot), "signed out after clear").toBe(
      false
    );

    const setup = freshSetup();
    const withClaude = {
      ...setup,
      providers: {
        ...setup.providers,
        claudeSandboxSignedIn: false,
        global: [
          {
            enabled: true,
            id: "claude-code",
            label: "Claude Code",
            plugin: "claude-code",
            sandboxSignedIn: false,
            scope: "global" as const,
          },
        ],
        hasActiveProvider: true,
      },
    };
    const onboarding = onboardingReport(withClaude);
    expect(
      onboarding.proposals.some(
        (proposal) => proposal.action.kind === "claude-sandbox-login"
      ),
      "onboarding proposes Claude sandbox sign-in"
    ).toBe(true);

    const namedDiagnosis = diagnoseError(
      'Claude Code sandbox auth "claude-code:work" is not signed in. Run "marbles providers login claude-code --id work" first.',
      withClaude
    );
    expect(
      namedDiagnosis.proposals[0]?.action,
      "wizard diagnosis captures named account id from mount error"
    ).toEqual({ kind: "claude-sandbox-login", providerId: "work" });
  } finally {
    rmSync(foundryRoot, { force: true, recursive: true });
  }
});

it("cancels an in-flight Claude sandbox login and closes its container cleanly", async () => {
  const foundryRoot = mkdtempSync(join(tmpdir(), "marbles-claude-cancel-"));
  try {
    mkdirSync(claudeAuthRoot(foundryRoot), { recursive: true });
    const fake = createFakeProcess();
    let closed = false;
    const fakeContainer = {
      close: async () => {
        closed = true;
      },
      commands: {
        exec: async () => ({ exitCode: 1, stderr: "", stdout: "" }),
      },
      id: "login-cancel-1",
      processes: {
        spawn: async () => fake.proc,
      },
    } as unknown as Container;
    const fakeContainers = {
      shutdown: vi.fn(async () => undefined),
      start: vi.fn(async () => fakeContainer),
    } as unknown as Containers;

    const session = startClaudeSandboxLogin({
      containers: async () => fakeContainers,
      foundryRoot,
      openBrowser: false,
      prepareSandbox: async () => ({
        environment: { PATH: "/opt/foundry/bin:/usr/bin:/bin" },
        executable: "/opt/foundry/bin/claude",
      }),
    });

    await vi.waitFor(() => {
      expect(fakeContainers.start).toHaveBeenCalledTimes(1);
    });
    await session.cancel();
    await expect(session.done).rejects.toThrow("cancelled");
    expect(closed, "container closed on cancel").toBe(true);
  } finally {
    rmSync(foundryRoot, { force: true, recursive: true });
  }
});
