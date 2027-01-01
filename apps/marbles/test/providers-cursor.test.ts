import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertDriverEnforceable,
  createDriverSession,
} from "@foundry/agents/harness";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import { Authorization } from "@foundry/authorization";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import type { HarnessTurnDriver } from "@foundry/core/agents";
import { Models } from "@foundry/models";
import {
  assertCursorPolicyEnforceable,
  CURSOR_CAPABILITIES,
} from "@foundry/models/drivers/cursor";
import { createUsage } from "@foundry/usage";
import { tool } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createLocalCursorDriver } from "~/host/local/cursor";
import {
  CURSOR_PREBAKED_EXECUTABLE,
  CURSOR_RESERVED_ENVIRONMENT,
  createSandboxCursorDescriptor,
  createSandboxCursorDriver,
} from "~/host/sandbox/cursor";
import type { SandboxHandle } from "~/lib/definitions/types";
import { BUILTIN_PROVIDER_EXPORTS } from "~/lib/providers/builtins";
import { createSandboxSession } from "~/lib/sandbox";
import { cursor } from "~/providers/cursor";
import { DEFAULT_PROVIDERS } from "~/providers/defaults";
import { createProviderUsageCache } from "~/workspace/provider-usage";
import {
  createTempDirs,
  fakePipedProcess,
  makeSandboxDriverSettings,
  runDriverTurn,
  withFakeContainer,
  writeExecutable,
} from "./helpers/provider-fixtures";

const APPROVAL_HOOK_ERROR = /approvalHook/;
const AUTH_DENY_ERROR = /Authorization deny restriction/;
const DISALLOWED_DENY_ERROR = /cannot enforce deny restriction/;
const BACKEND_MISMATCH_ERROR = /different backend URL/;

const temps = createTempDirs();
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
  temps.cleanup();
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
      .mockImplementation(async (input) =>
        String(input).endsWith("/v1/models")
          ? new Response(
              JSON.stringify({
                items: [{ displayName: "Composer 1", id: "composer-1" }],
              }),
              { status: 200 }
            )
          : new Response("unexpected", { status: 404 })
      );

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
    const report = await createProviderUsageCache({
      models: new Models({ providers: [instance.provider] }),
      usage: usageInstance,
      usageAccess: false,
    }).read({ force: true });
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
      "usageAccess=false never queries cursor usage"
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
    expect(
      cursor.create({
        env,
        id: "cursor",
        models: models ?? [],
        scope: "machine",
        settings: {},
      }).provider.available,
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

  it("isolates sandbox credentials, forces sandboxOptions.enabled: false, and fails closed on native tool policy restrictions", async () => {
    const descriptor = createSandboxCursorDescriptor();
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

    const sandboxEnv = descriptor.env(
      "/var/lib/foundry/sessions/s1",
      auth as { apiKey: string; kind: "apiKey" }
    );
    expect(
      sandboxEnv,
      "sandbox env isolates SQLite state without leaking apiKey"
    ).toEqual({ CURSOR_STATE_DIR: "/var/lib/foundry/sessions/s1/cursor" });
    expect(
      Object.values(sandboxEnv).join(" "),
      "apiKey absent from sandbox shell env"
    ).not.toContain("scoped-sandbox-key");

    const openRequests: Record<string, unknown>[] = [];
    const { finishExit, proc: spawned } = fakePipedProcess();
    let lineBuf = "";
    spawned.stdin.on("data", (chunk: Buffer) => {
      lineBuf += chunk.toString("utf8");
      const lines = lineBuf.split("\n");
      lineBuf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) {
          continue;
        }
        const msg = JSON.parse(line) as Record<string, unknown>;
        const send = (payload: unknown) =>
          spawned.stdout.write(`${JSON.stringify(payload)}\n`);
        if (msg.method === "open") {
          openRequests.push(msg.params as Record<string, unknown>);
          send({
            id: msg.id,
            jsonrpc: "2.0",
            result: { agentId: "sandbox-agent-1", sessionId: "gs-1" },
          });
        } else if (msg.method === "send") {
          const sendId = String((msg.params as Record<string, unknown>).sendId);
          send({
            id: msg.id,
            jsonrpc: "2.0",
            result: { agentId: "sandbox-agent-1", runId: "r1", sendId },
          });
          queueMicrotask(() =>
            send({
              jsonrpc: "2.0",
              method: "cursor/runDone",
              params: {
                ok: true,
                result: { id: "r1", status: "finished" },
                sendId,
              },
            })
          );
        } else if (msg.method === "close") {
          send({ id: msg.id, jsonrpc: "2.0", result: { ok: true } });
          finishExit(0);
        }
      }
    });

    const sandboxDriver = await createSandboxCursorDriver()({
      auth: { apiKey: "scoped-sandbox-key", kind: "apiKey" },
      sandbox: {
        environment: sandboxEnv,
        executable: CURSOR_PREBAKED_EXECUTABLE,
      },
      settings: makeSandboxDriverSettings({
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
              return spawned;
            },
          },
        } as never,
        execution: { env: {}, harness: "cursor", sandbox: descriptor },
        harness: "cursor",
        modelId: "composer-1",
        sessionId: "session-1",
      }),
    });

    const autoProfile = {
      allowedTools: ["Read"],
      disallowedTools: [],
      maxSteps: 4,
      mode: "scheduled" as const,
      runtimeMode: "auto" as const,
      unresolved: "deny" as const,
    };
    const { parts: seenParts } = await runDriverTurn(sandboxDriver, {
      input: "hello",
      permission: async () => ({ behavior: "allow" }),
      profile: autoProfile,
      sessionId: "session-1",
    });
    expect(seenParts.length, "turn stream emitted completion").toBeGreaterThan(
      0
    );
    expect(
      openRequests[0],
      "sandbox driver passes apiKey over RPC and forces sandboxEnabled: false"
    ).toMatchObject({
      apiKey: "scoped-sandbox-key",
      autoReview: true,
      sandboxOptions: { enabled: false },
      stateRoot: "/var/lib/foundry/sessions/s1/cursor",
    });
    await sandboxDriver.close?.();

    const authorization = new Authorization({
      store: new MemoryAuthorizationStore(),
    });
    const stubDriver: HarnessTurnDriver = {
      assertPolicyEnforceable: assertCursorPolicyEnforceable,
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
      profile: autoProfile,
      sessionId: "session-1",
    };

    for (const [label, opts, pattern] of [
      [
        "caller approvalHook",
        { hasCallerApprovalHook: true },
        APPROVAL_HOOK_ERROR,
      ],
      [
        "disallowed native mcp",
        { profile: { ...basePolicy.profile, disallowedTools: ["mcp"] } },
        DISALLOWED_DENY_ERROR,
      ],
    ] as const) {
      await expect(
        assertDriverEnforceable(stubDriver, { ...basePolicy, ...opts }),
        `policy guard fails closed on ${label}`
      ).rejects.toThrow(pattern);
    }

    const denyAuth = async (toolName: string) => {
      const policyAuth = new Authorization({
        store: new MemoryAuthorizationStore(),
      });
      await policyAuth.restrict({
        kind: "deny",
        reason: `Block ${toolName}`,
        scope: {
          action: "tool.call",
          target: { kind: "exact", value: toolName },
        },
      });
      return policyAuth;
    };
    await expect(
      assertDriverEnforceable(stubDriver, {
        ...basePolicy,
        authorization: await denyAuth("mcp"),
      }),
      "policy guard fails closed on Authorization deny targeting native mcp"
    ).rejects.toThrow(AUTH_DENY_ERROR);

    const unknownAuth = await denyAuth("unattached_sdk_tool");
    await expect(
      assertDriverEnforceable(stubDriver, {
        ...basePolicy,
        attachedHostTools: [],
        authorization: unknownAuth,
      }),
      "policy guard fails closed on non-attached tool when inventory is known"
    ).rejects.toThrow(AUTH_DENY_ERROR);
    await expect(
      assertDriverEnforceable(stubDriver, {
        ...basePolicy,
        authorization: unknownAuth,
      }),
      "deferred preflight allows non-native tool restriction until turn inventory is known"
    ).resolves.toBeUndefined();
    const deferredResult = await createDriverSession(
      {
        agentId: "agent-1",
        authorization: unknownAuth,
        model: { harness: "cursor", id: "composer-1", provider: "cursor" },
        profile: basePolicy.profile,
        sessionId: "session-1",
        store: new MemorySessionStore(),
      },
      stubDriver
    ).generate("run without tool");
    expect(deferredResult.status).toBe("error");
    expect(deferredResult.parts).toEqual([
      expect.objectContaining({
        message: expect.stringMatching(AUTH_DENY_ERROR),
        type: "error",
      }),
    ]);

    const hostToolAuth = await denyAuth("my_host_tool");
    await expect(
      assertDriverEnforceable(stubDriver, {
        ...basePolicy,
        attachedHostTools: ["my_host_tool"],
        authorization: hostToolAuth,
      }),
      "policy guard allows Authorization deny strictly targeting attached Foundry host tool"
    ).resolves.toBeUndefined();

    await withFakeContainer(
      { label: "cursor-host-tool-session" },
      async (sessionContainer) => {
        const openedSession = await createSandboxSession(
          makeSandboxDriverSettings({
            agentId: "agent-1",
            container: sessionContainer,
            drivers: { cursor: async () => stubDriver } as never,
            execution: {
              apiKey: "scoped-key",
              env: {},
              harness: "cursor",
              sandbox: descriptor,
              sandboxDriver: async () => stubDriver,
            },
            harness: "cursor",
            hostToolsForSession: () => ({
              my_host_tool: tool({
                description: "Custom host tool",
                execute: async () => "ok",
                inputSchema: z.object({}),
              }),
            }),
            modelId: "composer-1",
            options: {
              authority: { authorization: hostToolAuth },
              profile: {
                ...basePolicy.profile,
                disallowedTools: ["my_host_tool"],
              },
              sandbox: {} as SandboxHandle,
            },
            prepareSandbox: async () => ({
              environment: {},
              executable: CURSOR_PREBAKED_EXECUTABLE,
            }),
            sessionId: "session-host-tool",
            store: new MemorySessionStore(),
          })
        );
        expect(
          openedSession,
          "session opens when disallowedTools and Authorization deny cover attached host tool"
        ).toBeDefined();
        await openedSession.close?.();
      }
    );

    const storedDir = temps.tempDir("marbles-cursor-stored-");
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
    const boundDescriptor = createSandboxCursorDescriptor({
      credentialsPath: credsPath,
    });
    const storedSandboxAuth = await boundDescriptor.authenticate?.({ env: {} });
    expect(
      storedSandboxAuth,
      "sandbox authenticate preserves stored backendUrl"
    ).toEqual({
      apiKey: "stored-bound-key",
      backendUrl: "https://bound.cursor.example.com",
      kind: "apiKey",
    });
    expect(
      boundDescriptor.env(
        "/var/lib/foundry/sessions/s2",
        storedSandboxAuth as {
          apiKey: string;
          backendUrl?: string;
          kind: "apiKey";
        }
      ),
      "sandbox env propagates stored CURSOR_BACKEND_URL without leaking apiKey"
    ).toEqual({
      CURSOR_BACKEND_URL: "https://bound.cursor.example.com",
      CURSOR_STATE_DIR: "/var/lib/foundry/sessions/s2/cursor",
    });
    await expect(
      boundDescriptor.authenticate?.({
        env: { CURSOR_BACKEND_URL: "https://wrong.example.com" },
      }),
      "sandbox authenticate rejects mismatched CURSOR_BACKEND_URL"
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

    const envCaptureOut = join(storedDir, "worker-env.json");
    const envCaptureScript = writeExecutable(
      join(storedDir, "capture-env.mjs"),
      `import { writeFileSync } from "node:fs";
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
});`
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
    const { parts: localParts } = await runDriverTurn(localBoundDriver, {
      input: "hello local",
      permission: async () => ({ behavior: "allow" }),
      profile: autoProfile,
      sessionId: "session-local-ok",
    });
    expect(localParts.length).toBeGreaterThan(0);
    await localBoundDriver.close?.();
    expect(
      JSON.parse(readFileSync(envCaptureOut, "utf8")),
      "local cursor driver propagates stored CURSOR_BACKEND_URL and scrubs CURSOR_API_KEY"
    ).toEqual({
      apiKey: null,
      backendUrl: "https://bound.cursor.example.com",
    });
  });
});
