import { PassThrough } from "node:stream";
import { capabilityToScope } from "@foundry/agents/authorization";
import { Authorization } from "@foundry/authorization";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import type { HarnessTurnDriver, StreamPart } from "@foundry/core/agents";
import { Models } from "@foundry/models";
import { CURSOR_CAPABILITIES } from "@foundry/models/drivers/cursor";
import { createUsage } from "@foundry/usage";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CURSOR_PREBAKED_EXECUTABLE,
  CURSOR_RESERVED_ENVIRONMENT,
  createCursorGuestDescriptor,
  createCursorGuestDriver,
} from "~/host/guest/cursor";
import { guardCodexDriverPolicy } from "~/lib/managers/session-controls";
import { BUILTIN_PROVIDER_EXPORTS } from "~/lib/providers/builtins";
import { cursor } from "~/providers/cursor";
import { DEFAULT_PROVIDERS } from "~/providers/defaults";
import { createProviderUsageCache } from "~/workspace/provider-usage";

const APPROVAL_HOOK_ERROR = /approvalHook/;
const AUTH_DENY_ERROR = /Authorization deny restriction/;
const DISALLOWED_DENY_ERROR = /cannot enforce deny restriction/;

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
      DEFAULT_PROVIDERS.map((plugin) => plugin.id),
      "cursor appended after pi and antigravity in DEFAULT_PROVIDERS"
    ).toEqual(["claude-code", "codex", "pi", "antigravity", "cursor"]);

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
  });

  it("isolates sandbox guest credentials, forces sandboxOptions.enabled: false, and fails closed on native tool policy restrictions", async () => {
    const descriptor = createCursorGuestDescriptor();
    expect(descriptor.provisioning).toBe("prebaked");
    expect(descriptor.prebakedExecutable).toBe(CURSOR_PREBAKED_EXECUTABLE);
    expect(descriptor.stateDir).toBe("cursor");
    expect(descriptor.reservedEnvironment).toEqual(
      expect.arrayContaining([
        "CURSOR_API_KEY",
        "CURSOR_AUTH_TOKEN",
        "CURSOR_API_ENDPOINT",
        "CURSOR_BACKEND_URL",
        "CURSOR_RIPGREP_PATH",
        "CURSOR_SDK_SANDBOX_BINARY",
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
        authorization: unknownAuth,
      }),
      "policy guard fails closed on Authorization deny targeting non-attached tool"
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
  });
});
