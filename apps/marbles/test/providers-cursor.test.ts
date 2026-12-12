import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { capabilityToScope } from "@foundry/agents/authorization";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { Authorization } from "@foundry/authorization";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import type { HarnessTurnDriver, StreamPart } from "@foundry/core/agents";
import { Models } from "@foundry/models";
import { CURSOR_CAPABILITIES } from "@foundry/models/drivers/cursor";
import { createContainers } from "@foundry/sandbox/node";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { createFakeDriver } from "@foundry/sandbox/testing";
import { createUsage } from "@foundry/usage";
import { tool } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  CURSOR_PREBAKED_EXECUTABLE,
  CURSOR_RESERVED_ENVIRONMENT,
  createCursorGuestDescriptor,
  createCursorGuestDriver,
} from "~/host/guest/cursor";
import { createLocalCursorDriver } from "~/host/local/cursor";
import type { SandboxHandle } from "~/lib/definitions/types";
import { guardCodexDriverPolicy } from "~/lib/managers/session-controls";
import { BUILTIN_PROVIDER_EXPORTS } from "~/lib/providers/builtins";
import { createSandboxSession } from "~/lib/sandbox";
import { cursor } from "~/providers/cursor";
import { DEFAULT_PROVIDERS } from "~/providers/defaults";
import { createProviderUsageCache } from "~/workspace/provider-usage";

const APPROVAL_HOOK_ERROR = /approvalHook/;
const AUTH_DENY_ERROR = /Authorization deny restriction/;
const DISALLOWED_DENY_ERROR = /cannot enforce deny restriction/;
const BACKEND_MISMATCH_ERROR = /different backend URL/;

let mockCursorSdkInstalled = true;

vi.mock("~/providers/installed", async (importOriginal) => {
  const actual = await importOriginal<typeof import("~/providers/installed")>();
  return {
    providerInstalled: (packageName: string) =>
      packageName === "@cursor/sdk"
        ? mockCursorSdkInstalled
        : actual.providerInstalled(packageName),
  };
});

afterEach(() => {
  mockCursorSdkInstalled = true;
  vi.restoreAllMocks();
});

describe("Marbles Grok Build (cursor) provider", () => {
  it("registers builtin metadata, lists mocked /v1/models, wires usage under usageAccess fail-closed, and handles missing @cursor/sdk gracefully", async () => {
    expect(cursor.id, "canonical id").toBe("cursor");
    expect(cursor.label, "user-facing label").toBe("Grok Build");
    expect(BUILTIN_PROVIDER_EXPORTS.cursor, "exported builtin").toBe("cursor");
    expect(
      DEFAULT_PROVIDERS.slice(0, 3).map((plugin) => plugin.id),
      "core default provider order preserved"
    ).toEqual(["claude-code", "codex", "pi"]);
    expect(
      DEFAULT_PROVIDERS.map((plugin) => plugin.id),
      "cursor registered in DEFAULT_PROVIDERS"
    ).toContain("cursor");

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.endsWith("/v1/models")) {
          return new Response(
            JSON.stringify({
              items: [{ displayName: "Composer 1", id: "composer-1" }],
            }),
            { status: 200 }
          );
        }
        return new Response("unexpected", { status: 404 });
      });

    const env = { CURSOR_API_KEY: "test-cursor-key" };
    expect(
      cursor.detect?.({ env }),
      "detects when @cursor/sdk and key present"
    ).toEqual({});

    const models = await cursor.list?.({
      env,
      settings: {},
      signal: new AbortController().signal,
    });
    expect(
      models?.map((m) => m.id),
      "lists models from /v1/models"
    ).toEqual(["composer-1"]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const instance = cursor.create({
      env,
      id: "cursor",
      models: models ?? [],
      scope: "machine",
      settings: {},
    });
    expect(
      instance.provider.available,
      "provider available with models and sdk"
    ).toBe(true);
    expect(instance.usage, "usage account wired").toBeDefined();

    const usageInstance = createUsage();
    if (instance.usage) {
      usageInstance.add(instance.usage);
    }
    const usageQuery = vi.spyOn(usageInstance, "query");
    const blockedCache = createProviderUsageCache({
      models: new Models({ providers: [instance.provider] }),
      usage: usageInstance,
      usageAccess: false,
    });
    const report = await blockedCache.read({ force: true });
    expect(
      report.accounts,
      "usageAccess=false returns fail-closed disabled account snapshot"
    ).toEqual([
      expect.objectContaining({
        name: "cursor",
        provider: "cursor",
        unsupported: "Local provider usage access is disabled in settings.",
      }),
    ]);
    expect(
      usageQuery,
      "usageAccess=false never queries Cursor usage"
    ).not.toHaveBeenCalled();

    mockCursorSdkInstalled = false;
    expect(
      cursor.detect?.({ env }),
      "detect returns null without @cursor/sdk"
    ).toBeNull();
    expect(
      cursor.diagnose?.({ env }),
      "diagnose reports missing peer"
    ).toContain("@cursor/sdk not installed");
    expect(
      await cursor.list?.({
        env,
        settings: {},
        signal: new AbortController().signal,
      }),
      "list returns empty without @cursor/sdk"
    ).toEqual([]);
    const unavailable = cursor.create({
      env,
      id: "cursor",
      models: models ?? [],
      scope: "machine",
      settings: {},
    });
    expect(
      unavailable.provider.available,
      "provider unavailable without @cursor/sdk"
    ).toBe(false);

    mockCursorSdkInstalled = true;
    const customUsageUrls: string[] = [];
    fetchSpy.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/GetCurrentPeriodUsage")) {
        customUsageUrls.push(
          `${url}|${new Headers(init?.headers).get("authorization") ?? ""}`
        );
        return new Response(
          JSON.stringify({ planUsage: { totalPercentUsed: 33 } }),
          { status: 200 }
        );
      }
      return new Response("unexpected", { status: 404 });
    });
    const customUsageInstance = cursor.create({
      env: {
        CURSOR_API_KEY: "test-cursor-key",
        MY_CUSTOM_CURSOR_TOKEN: "explicit-token-99",
      },
      id: "cursor-custom",
      models: models ?? [],
      scope: "machine",
      settings: {
        apiEndpoint: "https://custom.cursor.example.com",
        authToken: "MY_CUSTOM_CURSOR_TOKEN",
      },
    });
    const customUsage = createUsage();
    if (customUsageInstance.usage) {
      customUsage.add(customUsageInstance.usage);
    }
    const [customSnap] = await customUsage.query();
    expect(customSnap?.failed).toBeUndefined();
    expect(
      customUsageUrls,
      "custom apiEndpoint works with explicit authToken setting"
    ).toEqual([
      "https://custom.cursor.example.com/aiserver.v1.DashboardService/GetCurrentPeriodUsage|Bearer explicit-token-99",
    ]);
  });

  it("isolates sandbox guest credentials, forces sandboxOptions.enabled: false, and fails closed on native tool policy restrictions", async () => {
    const descriptor = createCursorGuestDescriptor();
    expect(descriptor.provisioning).toBe("prebaked");
    expect(descriptor.prebakedExecutable).toBe(CURSOR_PREBAKED_EXECUTABLE);
    expect(descriptor.stateDir).toBe("cursor");
    expect(descriptor.reservedEnvironment).toEqual(
      expect.arrayContaining([
        "BUN_OPTIONS",
        "CURSOR_API_KEY",
        "CURSOR_AUTH_TOKEN",
        "CURSOR_API_ENDPOINT",
        "CURSOR_BACKEND_URL",
        "CURSOR_RIPGREP_PATH",
        "CURSOR_SDK_SANDBOX_BINARY",
        "DYLD_INSERT_LIBRARIES",
        "LD_PRELOAD",
        "NODE_OPTIONS",
        "NODE_TLS_REJECT_UNAUTHORIZED",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NODE_EXTRA_CA_CERTS",
      ])
    );
    expect(CURSOR_RESERVED_ENVIRONMENT).toEqual(descriptor.reservedEnvironment);

    const auth = await descriptor.authenticate?.({
      env: { CURSOR_API_KEY: "scoped-sandbox-key" },
    });
    expect(auth).toEqual({ apiKey: "scoped-sandbox-key", kind: "apiKey" });

    const guestEnv = descriptor.env(
      "/var/lib/foundry/sessions/s1",
      auth as { apiKey: string; kind: "apiKey" }
    );
    expect(
      guestEnv,
      "guest env isolates SQLite state without leaking apiKey"
    ).toEqual({
      CURSOR_STATE_DIR: "/var/lib/foundry/sessions/s1/cursor",
    });
    expect(
      Object.values(guestEnv).join(" "),
      "apiKey absent from guest shell env"
    ).not.toContain("scoped-sandbox-key");

    const openRequests: Record<string, unknown>[] = [];
    const stdinStream = new PassThrough();
    const stdoutStream = new PassThrough();
    const stderrStream = new PassThrough();
    const exitDeferred = Promise.withResolvers<{ exitCode: number }>();
    let lineBuf = "";
    stdinStream.on("data", (chunk: Buffer) => {
      lineBuf += chunk.toString("utf8");
      const lines = lineBuf.split("\n");
      lineBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) {
          continue;
        }
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (msg.method === "open") {
          openRequests.push(msg.params as Record<string, unknown>);
          stdoutStream.write(
            `${JSON.stringify({
              id: msg.id,
              jsonrpc: "2.0",
              result: { agentId: "guest-agent-1", sessionId: "gs-1" },
            })}\n`
          );
        } else if (msg.method === "send") {
          const sendId = String((msg.params as Record<string, unknown>).sendId);
          stdoutStream.write(
            `${JSON.stringify({
              id: msg.id,
              jsonrpc: "2.0",
              result: { agentId: "guest-agent-1", runId: "r1", sendId },
            })}\n`
          );
          queueMicrotask(() => {
            stdoutStream.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                method: "cursor/runDone",
                params: {
                  ok: true,
                  result: { id: "r1", status: "finished" },
                  sendId,
                },
              })}\n`
            );
          });
        } else if (msg.method === "close") {
          stdoutStream.write(
            `${JSON.stringify({
              id: msg.id,
              jsonrpc: "2.0",
              result: { ok: true },
            })}\n`
          );
          stdoutStream.end();
          stderrStream.end();
          exitDeferred.resolve({ exitCode: 0 });
        }
      }
    });
    const spawned = {
      exited: exitDeferred.promise,
      kill: () => {
        stdoutStream.end();
        stderrStream.end();
        exitDeferred.resolve({ exitCode: 0 });
      },
      off: () => spawned,
      once: () => spawned,
      stderr: stderrStream,
      stdin: stdinStream,
      stdout: stdoutStream,
    };

    const guestDriver = await createCursorGuestDriver()({
      auth: { apiKey: "scoped-sandbox-key", kind: "apiKey" },
      guest: {
        environment: guestEnv,
        executable: CURSOR_PREBAKED_EXECUTABLE,
      },
      settings: {
        agentId: "agent-1",
        container: {
          env: {},
          processes: {
            spawn: async (
              _argv: readonly string[],
              opts?: { readonly environment?: Readonly<Record<string, string>> }
            ) => {
              expect(
                opts?.environment?.CURSOR_API_KEY,
                "spawn environment has no CURSOR_API_KEY"
              ).toBeUndefined();
              return spawned as never;
            },
          },
        } as never,
        execution: {
          env: {},
          guest: descriptor,
          harness: "cursor",
        },
        harness: "cursor",
        hostCwd: "/host",
        instructions: "",
        modelId: "composer-1",
        options: {} as never,
        provider: "cursor",
        sessionId: "session-1",
        signal: new AbortController().signal,
        store: {} as never,
        write: () => undefined,
      },
    });

    const stream = await guestDriver.run({
      input: "hello",
      onActivity: async () => undefined,
      onSessionId: async () => undefined,
      onToolEvent: async () => undefined,
      permission: async () => ({ behavior: "allow" }),
      profile: {
        allowedTools: ["Read"],
        disallowedTools: [],
        maxSteps: 4,
        mode: "scheduled",
        runtimeMode: "auto",
        unresolved: "deny",
      },
      question: async () => ({ outcome: "declined", reason: "none" }),
      sessionId: "session-1",
      signal: new AbortController().signal,
    });
    const seenParts: StreamPart[] = [];
    for await (const part of stream) {
      seenParts.push(part);
    }
    expect(seenParts.length, "turn stream emitted completion").toBeGreaterThan(
      0
    );
    expect(
      openRequests[0],
      "guest driver passes apiKey over RPC and forces sandboxEnabled: false"
    ).toMatchObject({
      apiKey: "scoped-sandbox-key",
      autoReview: true,
      sandboxOptions: { enabled: false },
      stateRoot: "/var/lib/foundry/sessions/s1/cursor",
    });
    await guestDriver.close?.();

    const authorization = new Authorization({
      store: new MemoryAuthorizationStore(),
    });
    const stubDriver: HarnessTurnDriver = {
      capabilities: CURSOR_CAPABILITIES,
      id: "cursor",
      run: async () => ({
        async *[Symbol.asyncIterator]() {
          yield* [];
        },
      }),
    };
    const basePolicy = {
      agentId: "agent-1",
      authorization,
      hasCallerApprovalHook: false,
      profile: {
        allowedTools: ["Read"],
        disallowedTools: [],
        maxSteps: 4,
        mode: "scheduled" as const,
        runtimeMode: "auto" as const,
        unresolved: "deny" as const,
      },
      sessionId: "session-1",
    };

    await expect(
      guardCodexDriverPolicy("cursor", stubDriver, {
        ...basePolicy,
        hasCallerApprovalHook: true,
      }),
      "policy guard fails closed with caller approvalHook"
    ).rejects.toThrow(APPROVAL_HOOK_ERROR);

    await expect(
      guardCodexDriverPolicy("cursor", stubDriver, {
        ...basePolicy,
        profile: { ...basePolicy.profile, disallowedTools: ["mcp"] },
      }),
      "policy guard fails closed on disallowed native mcp"
    ).rejects.toThrow(DISALLOWED_DENY_ERROR);

    await authorization.restrict({
      kind: "deny",
      reason: "Block native mcp tool",
      scope: capabilityToScope({
        kind: "tool.call",
        source: "harness",
        tool: "mcp",
      }),
    });
    await expect(
      guardCodexDriverPolicy("cursor", stubDriver, basePolicy),
      "policy guard fails closed on Authorization deny targeting native mcp"
    ).rejects.toThrow(AUTH_DENY_ERROR);

    const unknownAuth = new Authorization({
      store: new MemoryAuthorizationStore(),
    });
    await unknownAuth.restrict({
      kind: "deny",
      reason: "Block unattached tool",
      scope: capabilityToScope({
        kind: "tool.call",
        source: "harness",
        tool: "unattached_sdk_tool",
      }),
    });
    await expect(
      guardCodexDriverPolicy("cursor", stubDriver, {
        ...basePolicy,
        attachedHostTools: [],
        authorization: unknownAuth,
      }),
      "policy guard fails closed on Authorization deny targeting non-attached tool when inventory is known"
    ).rejects.toThrow(AUTH_DENY_ERROR);

    const deferredGuarded = await guardCodexDriverPolicy("cursor", stubDriver, {
      ...basePolicy,
      authorization: unknownAuth,
    });
    await expect(
      deferredGuarded.run({
        input: "run without tool",
        onActivity: async () => undefined,
        onSessionId: async () => undefined,
        onToolEvent: async () => undefined,
        permission: async () => ({ behavior: "allow" }),
        profile: basePolicy.profile,
        question: async () => ({ outcome: "declined", reason: "none" }),
        sessionId: "session-1",
        signal: new AbortController().signal,
      }),
      "deferred policy guard fails closed at run() when denied tool is not attached"
    ).rejects.toThrow(AUTH_DENY_ERROR);

    const hostToolAuth = new Authorization({
      store: new MemoryAuthorizationStore(),
    });
    await hostToolAuth.restrict({
      kind: "deny",
      reason: "Block specific attached host tool",
      scope: capabilityToScope({
        kind: "tool.call",
        source: "harness",
        tool: "my_host_tool",
      }),
    });
    await expect(
      guardCodexDriverPolicy("cursor", stubDriver, {
        ...basePolicy,
        attachedHostTools: ["my_host_tool"],
        authorization: hostToolAuth,
      }),
      "policy guard allows Authorization deny strictly targeting attached Foundry host tool"
    ).resolves.toBeDefined();

    const containers = createContainers({
      driver: createFakeDriver(),
      instanceLabel: "cursor-host-tool-session",
      store: new MemoryContainerStore(),
    });
    const sessionContainer = await containers.start({ image: "fixture" });
    try {
      const openedSession = await createSandboxSession({
        agentId: "agent-1",
        container: sessionContainer,
        drivers: {
          cursor: async () => stubDriver,
        } as never,
        execution: {
          apiKey: "scoped-key",
          driver: async () => stubDriver,
          env: {},
          guest: descriptor,
          harness: "cursor",
        },
        guestAuth: async () => ({ apiKey: "scoped-key", kind: "apiKey" }),
        harness: "cursor",
        hostCwd: "/host",
        hostToolsForSession: () => ({
          my_host_tool: tool({
            description: "Custom host tool",
            execute: async () => "ok",
            inputSchema: z.object({}),
          }),
        }),
        instructions: "",
        modelId: "composer-1",
        options: {
          authority: { authorization: hostToolAuth },
          profile: {
            ...basePolicy.profile,
            disallowedTools: ["my_host_tool"],
          },
          sandbox: {} as SandboxHandle,
        },
        prepareGuest: async () => ({
          environment: {},
          executable: CURSOR_PREBAKED_EXECUTABLE,
        }),
        provider: "cursor",
        sessionId: "session-host-tool",
        signal: new AbortController().signal,
        store: new MemorySessionStore(),
        write: () => undefined,
      });
      expect(
        openedSession,
        "session opens when disallowedTools and Authorization deny cover attached host tool"
      ).toBeDefined();
      await openedSession.close?.();
    } finally {
      await containers.shutdown();
    }

    const storedDir = mkdtempSync(join(tmpdir(), "marbles-cursor-stored-"));
    try {
      const credsPath = join(storedDir, "auth.json");
      writeFileSync(
        credsPath,
        JSON.stringify({
          apiKey: "stored-bound-key",
          apiKeyExpiresAtMs: Date.now() + 60_000,
          backendUrl: "https://bound.cursor.example.com",
          createdAtMs: Date.now(),
          version: 1,
        }),
        { mode: 0o600 }
      );
      const boundDescriptor = createCursorGuestDescriptor({
        credentialsPath: credsPath,
      });
      const storedGuestAuth = await boundDescriptor.authenticate?.({ env: {} });
      expect(
        storedGuestAuth,
        "guest authenticate preserves stored backendUrl"
      ).toEqual({
        apiKey: "stored-bound-key",
        backendUrl: "https://bound.cursor.example.com",
        kind: "apiKey",
      });
      expect(
        boundDescriptor.env(
          "/var/lib/foundry/sessions/s2",
          storedGuestAuth as {
            apiKey: string;
            backendUrl?: string;
            kind: "apiKey";
          }
        ),
        "guest env propagates stored CURSOR_BACKEND_URL without leaking apiKey"
      ).toEqual({
        CURSOR_BACKEND_URL: "https://bound.cursor.example.com",
        CURSOR_STATE_DIR: "/var/lib/foundry/sessions/s2/cursor",
      });
      await expect(
        boundDescriptor.authenticate?.({
          env: { CURSOR_BACKEND_URL: "https://wrong.example.com" },
        }),
        "guest authenticate rejects mismatched CURSOR_BACKEND_URL"
      ).rejects.toThrow(BACKEND_MISMATCH_ERROR);

      const localDriverFactory = createLocalCursorDriver({
        credentialsPath: credsPath,
      });
      await expect(
        localDriverFactory({
          agentId: "agent-local",
          cwd: storedDir,
          env: {
            CURSOR_BACKEND_URL: "https://wrong.example.com",
            FOUNDRY_ROOT: storedDir,
          },
          instructions: "",
          modelId: "composer-1",
          sessionId: "session-local",
          signal: new AbortController().signal,
        }),
        "local cursor driver rejects mismatched CURSOR_BACKEND_URL"
      ).rejects.toThrow(BACKEND_MISMATCH_ERROR);

      const envCaptureScript = join(storedDir, "capture-env.mjs");
      const envCaptureOut = join(storedDir, "worker-env.json");
      writeFileSync(
        envCaptureScript,
        `#!${process.execPath}
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
writeFileSync(${JSON.stringify(envCaptureOut)}, JSON.stringify({ apiKey: process.env.CURSOR_API_KEY ?? null, backendUrl: process.env.CURSOR_BACKEND_URL ?? null }));
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "open") {
    process.stdout.write(JSON.stringify({ id: msg.id, jsonrpc: "2.0", result: { agentId: "a1", sessionId: "s1" } }) + "\\n");
  } else if (msg.method === "send") {
    process.stdout.write(JSON.stringify({ id: msg.id, jsonrpc: "2.0", result: { agentId: "a1", runId: "r1", sendId: msg.params.sendId } }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "cursor/runDone", params: { ok: true, result: { id: "r1", status: "finished" }, sendId: msg.params.sendId } }) + "\\n");
  } else if (msg.method === "close") {
    process.stdout.write(JSON.stringify({ id: msg.id, jsonrpc: "2.0", result: { ok: true } }) + "\\n");
    process.exit(0);
  }
});
`,
        { mode: 0o700 }
      );
      const localBoundDriver = await createLocalCursorDriver({
        credentialsPath: credsPath,
        workerPath: envCaptureScript,
      })({
        agentId: "agent-local-ok",
        cwd: storedDir,
        env: { FOUNDRY_ROOT: storedDir, PATH: process.env.PATH ?? "" },
        instructions: "",
        modelId: "composer-1",
        sessionId: "session-local-ok",
        signal: new AbortController().signal,
      });
      const localStream = await localBoundDriver.run({
        input: "hello local",
        onActivity: async () => undefined,
        onSessionId: async () => undefined,
        onToolEvent: async () => undefined,
        permission: async () => ({ behavior: "allow" }),
        profile: basePolicy.profile,
        question: async () => ({ outcome: "declined", reason: "none" }),
        sessionId: "session-local-ok",
        signal: new AbortController().signal,
      });
      const localParts: StreamPart[] = [];
      for await (const part of localStream) {
        localParts.push(part);
      }
      expect(localParts.length).toBeGreaterThan(0);
      await localBoundDriver.close?.();
      expect(
        JSON.parse(readFileSync(envCaptureOut, "utf8")),
        "local cursor driver propagates stored CURSOR_BACKEND_URL and scrubs CURSOR_API_KEY"
      ).toEqual({
        apiKey: null,
        backendUrl: "https://bound.cursor.example.com",
      });
    } finally {
      rmSync(storedDir, { force: true, recursive: true });
    }
  });
});
