import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { contentIdSchema } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  installationIdSchema,
  MODULE_HOST_PRINCIPAL,
  moduleIdSchema,
  runtimeInstanceIdSchema,
} from "@foundry/modules";
import type { ModuleCapabilityInvocationContext } from "@foundry/modules/gateway";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  MCP_LIMITS,
  type McpServerAdapter,
  ModuleMcpHub,
} from "~/main/ecosystem/mcp-hub";
import { WORKS_MCP_ACTION, WorksMcpServer } from "~/main/ecosystem/mcp-server";
import { ModuleBus } from "~/main/ecosystem/module-bus";
import { SecretProxy } from "~/main/ecosystem/secret-proxy";
import { MCP_CAPABILITIES, mcpCapabilities } from "~/main/gateway/mcp";
import {
  MODULE_BUS_CAPABILITIES,
  moduleBusCapabilities,
} from "~/main/gateway/module-bus";
import type { WorksCapability } from "~/main/gateway/provider-kit";
import {
  SECRET_CAPABILITIES,
  secretCapabilities,
} from "~/main/gateway/secrets";
import {
  capabilityProviders,
  worksCapabilityCatalog,
} from "~/main/modules/capabilities";
import { type AuditRun, runLabel, scopedRuns } from "~/shared/audit";
import { startTestExecution } from "../helpers/execution";
import { openFakeVault } from "../helpers/fake-api";
import { installedProcess } from "../helpers/installed-programs";

async function tempDir(prefix: string) {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  onTestFinished(() =>
    rm(directory, { force: true, maxRetries: 5, recursive: true })
  );
  return directory;
}

function makeCtx(
  moduleId: string,
  constraints: unknown,
  invocationId = "inv-1"
): ModuleCapabilityInvocationContext {
  return {
    constraints,
    invocationId,
    principal: {
      contentId: contentIdSchema.parse("content-1"),
      generation: 1,
      installationId: installationIdSchema.parse(`inst-${moduleId}`),
      moduleId: moduleIdSchema.parse(moduleId),
      runtimeInstanceId: runtimeInstanceIdSchema.parse(`rt-${moduleId}`),
    },
    signal: new AbortController().signal,
  };
}

function unary(capabilities: readonly WorksCapability[], name: string) {
  const registration = capabilities.find((cap) => cap.capability === name)
    ?.provider?.registration;
  if (registration?.mode !== "unary") {
    throw new Error(`Expected unary capability ${name}`);
  }
  return {
    call: (input: unknown, context: ModuleCapabilityInvocationContext) =>
      registration.invoke(registration.input.parse(input), context),
  };
}

describe("Ecosystem & Bidirectional MCP, Vault Secret Proxy, and Inter-Module Bus", () => {
  it("governs outbound MCP listTools, callTool, and readResource with allowlists, size bounds, and audit attribution", async () => {
    const execution = await startTestExecution();
    const closed = vi.fn(() => Promise.resolve());
    const linearServer: McpServerAdapter = {
      callTool: (name, args) =>
        Promise.resolve({ content: { args, invoked: name } }),
      close: closed,
      id: "linear",
      listTools: () =>
        Promise.resolve([
          { description: "Search issues", name: "issues.search" },
          { description: "Delete everything", name: "issues.deleteAll" },
        ]),
      readResource: (uri) =>
        Promise.resolve({
          mimeType: "text/plain",
          text:
            uri === "linear://huge"
              ? "x".repeat(MCP_LIMITS.maxResourceBytes + 1)
              : `Resource for ${uri}`,
          uri,
        }),
    };
    const secretServer: McpServerAdapter = {
      callTool: () => Promise.resolve({ content: "secret" }),
      id: "internal-admin",
      listTools: () => Promise.resolve([{ name: "admin.nuke" }]),
    };

    const hub = new ModuleMcpHub({
      execution,
      servers: [linearServer, secretServer],
    });
    const caps = mcpCapabilities(hub);
    const catalog = worksCapabilityCatalog(capabilityProviders(caps));
    expect(catalog.capabilities.map((cap) => cap.capability)).toEqual([
      MCP_CAPABILITIES.listTools,
      MCP_CAPABILITIES.callTool,
      MCP_CAPABILITIES.readResource,
    ]);

    const listTools = unary(caps, MCP_CAPABILITIES.listTools);
    const callTool = unary(caps, MCP_CAPABILITIES.callTool);
    const readResource = unary(caps, MCP_CAPABILITIES.readResource);

    // listTools filters to allowlisted servers and tools
    expect(
      await listTools.call(
        {},
        makeCtx("mod-a", { servers: ["linear"], tools: ["issues.search"] })
      )
    ).toEqual({
      tools: [
        {
          description: "Search issues",
          name: "issues.search",
          server: "linear",
        },
      ],
    });
    await expect(
      listTools.call(
        { server: "internal-admin" },
        makeCtx("mod-a", { servers: ["linear"] })
      )
    ).rejects.toMatchObject({ code: "unauthorized" });

    // callTool allows approved tool and blocks unapproved tool/server
    expect(
      await callTool.call(
        { arguments: { q: "bug" }, server: "linear", tool: "issues.search" },
        makeCtx("mod-a", {
          servers: ["linear"],
          tools: ["linear:issues.search"],
        })
      )
    ).toEqual({
      content: { args: { q: "bug" }, invoked: "issues.search" },
      isError: false,
    });
    await expect(
      callTool.call(
        { server: "linear", tool: "issues.deleteAll" },
        makeCtx("mod-a", {
          servers: ["linear"],
          tools: ["linear:issues.search"],
        })
      )
    ).rejects.toMatchObject({ code: "unauthorized" });

    // readResource enforces URI prefixes and byte cap
    expect(
      await readResource.call(
        { server: "linear", uri: "linear://issues/42" },
        makeCtx("mod-a", {
          servers: ["linear"],
          uriPrefixes: ["linear://issues/"],
        })
      )
    ).toEqual({
      mimeType: "text/plain",
      text: "Resource for linear://issues/42",
      uri: "linear://issues/42",
    });
    await expect(
      readResource.call(
        { server: "linear", uri: "linear://secrets/root" },
        makeCtx("mod-a", {
          servers: ["linear"],
          uriPrefixes: ["linear://issues/"],
        })
      )
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(
      readResource.call(
        { server: "linear", uri: "linear://huge" },
        makeCtx("mod-a", { servers: ["linear"], uriPrefixes: ["linear://"] })
      )
    ).rejects.toMatchObject({ code: "invalid-output" });

    // Dashboard attributes MCP tool invocations to mod-a
    const runs = scopedRuns(
      {
        gaps: [],
        runs: new Map(
          (execution.runs.list() as AuditRun[]).map((run) => [run.id, run])
        ),
      },
      { moduleId: "mod-a" }
    );
    expect(runs.map(runLabel)).toContain("MCP tool");

    await hub.shutdown();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("exposes Works as a governed inbound MCP server gated by @foundry/authorization", async () => {
    const root = await tempDir("works-inbound-mcp-");
    const execution = await startTestExecution();
    const host = installedProcess(new MemoryArtifactStore(), execution, root);
    const created = await host.library.create("Notes Module");
    const bus = new ModuleBus({ execution });
    bus.registerOperation(created.id, "search", {
      description: "Search notes",
      handle: (input) => Promise.resolve({ hits: [input] }),
    });

    const server = new WorksMcpServer({
      access: host.access,
      authorization: host.modules.authorization,
      bus,
      modules: host.library,
    });
    const caller = { id: "claude-code", kind: "mcp.client" };

    expect(
      await server.handle(
        { id: 1, jsonrpc: "2.0", method: "initialize" },
        caller
      )
    ).toMatchObject({
      id: 1,
      result: { serverInfo: { name: "foundry-works" } },
    });

    const listed = await server.handle(
      { id: 2, jsonrpc: "2.0", method: "tools/list" },
      caller
    );
    const toolNames = (
      listed.result as { tools: { name: string }[] }
    ).tools.map((tool) => tool.name);
    expect(toolNames).toEqual([
      "works_modules_access",
      "works_modules_details",
      "works_modules_invoke",
      "works_modules_list",
      "works_modules_operations",
    ]);

    // Unauthorized external caller is denied cleanly
    const deniedReply = await server.handle(
      {
        id: 3,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: {}, name: "works_modules_list" },
      },
      caller
    );
    expect(deniedReply.error?.code).toBe(-32_003);

    // Grant prefix scope for works_modules_* to the external caller
    const grant = await host.modules.authorization.grant({
      holder: { kind: "exact", principal: caller },
      requestedBy: MODULE_HOST_PRINCIPAL,
      scope: {
        action: WORKS_MCP_ACTION,
        target: { kind: "prefix", value: "works_modules_" },
      },
    });

    const listReply = await server.handle(
      {
        id: 4,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: {}, name: "works_modules_list" },
      },
      caller
    );
    expect(listReply.result).toMatchObject({
      isError: false,
      structuredContent: {
        modules: [
          expect.objectContaining({ id: created.id, name: "Notes Module" }),
        ],
      },
    });

    const invokeReply = await server.handle(
      {
        id: 5,
        jsonrpc: "2.0",
        method: "tools/call",
        params: {
          arguments: {
            input: { query: "roadmap" },
            operation: "search",
            targetModuleId: created.id,
          },
          name: "works_modules_invoke",
        },
      },
      caller
    );
    expect(invokeReply.result).toMatchObject({
      isError: false,
      structuredContent: {
        output: { hits: [{ query: "roadmap" }] },
        target: `${created.id}:search`,
      },
    });

    // Revoking the grant immediately blocks subsequent MCP calls
    await host.modules.authorization.revoke(
      { grantId: grant.id, kind: "grant" },
      "Client disconnected"
    );
    const afterRevoke = await server.handle(
      {
        id: 6,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: {}, name: "works_modules_list" },
      },
      caller
    );
    expect(afterRevoke.error?.code).toBe(-32_003);

    await host.sessions.shutdown();
  });

  it("injects Vault secrets in the host without leaking credentials and blocks SSRF/disallowed targets", async () => {
    const execution = await startTestExecution();
    const vault = await openFakeVault();
    await vault.set("claude", "apiKey", "sk-ant-super-secret-value");

    const seenRequests: {
      headers: Headers;
      method: string | undefined;
      redirect: RequestRedirect | undefined;
      url: string;
    }[] = [];
    const fakeFetch: typeof fetch = (input, init) => {
      seenRequests.push({
        headers: new Headers(init?.headers),
        method: init?.method,
        redirect: init?.redirect,
        url: String(input),
      });
      return Promise.resolve(
        new Response(
          JSON.stringify({
            echoed: "sk-ant-super-secret-value",
            ok: true,
          }),
          {
            headers: {
              "content-type": "application/json",
              "set-cookie": "session=secret-cookie",
              "x-request-id": "req-123",
            },
            status: 200,
          }
        )
      );
    };

    const proxy = new SecretProxy({ execution, fetch: fakeFetch, vault });
    const caps = secretCapabilities(proxy);
    const secretFetch = unary(caps, SECRET_CAPABILITIES.fetch);
    const policy = {
      hosts: ["api.anthropic.com"],
      methods: ["POST"],
      secrets: ["claude:apiKey"],
    };

    // Host injects Vault secret, sets redirect:manual, scrubs Set-Cookie and echoed secret
    const result = (await secretFetch.call(
      {
        body: JSON.stringify({ ping: true }),
        headers: { "content-type": "application/json" },
        inject: [
          {
            header: "x-api-key",
            secret: "claude:apiKey",
          },
        ],
        method: "POST",
        url: "https://api.anthropic.com/v1/messages",
      },
      makeCtx("mod-secret", policy)
    )) as {
      body: string;
      headers: Record<string, string>;
      status: number;
      truncated: boolean;
    };

    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.headers.get("x-api-key")).toBe(
      "sk-ant-super-secret-value"
    );
    expect(seenRequests[0]?.redirect).toBe("manual");
    expect(result.status).toBe(200);
    expect(result.headers["x-request-id"]).toBe("req-123");
    expect(result.headers["set-cookie"]).toBeUndefined();
    expect(result.body).not.toContain("sk-ant-super-secret-value");
    expect(result.body).toContain("[REDACTED]");

    // Rejects HTTP, unapproved hosts, SSRF/loopback, unapproved methods, unapproved secrets, and header collisions
    await expect(
      secretFetch.call(
        {
          inject: [{ header: "x-api-key", secret: "claude:apiKey" }],
          method: "POST",
          url: "http://api.anthropic.com/v1/messages",
        },
        makeCtx("mod-secret", policy)
      )
    ).rejects.toMatchObject({ code: "invalid-input" });
    await expect(
      secretFetch.call(
        {
          inject: [{ header: "x-api-key", secret: "claude:apiKey" }],
          method: "POST",
          url: "https://evil.example.com/steal",
        },
        makeCtx("mod-secret", policy)
      )
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(
      secretFetch.call(
        {
          inject: [{ header: "x-api-key", secret: "claude:apiKey" }],
          method: "POST",
          url: "https://127.0.0.1/admin",
        },
        makeCtx("mod-secret", policy)
      )
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(
      secretFetch.call(
        {
          inject: [{ header: "x-api-key", secret: "claude:apiKey" }],
          method: "GET",
          url: "https://api.anthropic.com/v1/messages",
        },
        makeCtx("mod-secret", policy)
      )
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(
      secretFetch.call(
        {
          inject: [{ header: "authorization", secret: "fal:apiKey" }],
          method: "POST",
          url: "https://api.anthropic.com/v1/messages",
        },
        makeCtx("mod-secret", policy)
      )
    ).rejects.toMatchObject({ code: "unauthorized" });
    await expect(
      secretFetch.call(
        {
          headers: { "x-api-key": "spoofed" },
          inject: [{ header: "x-api-key", secret: "claude:apiKey" }],
          method: "POST",
          url: "https://api.anthropic.com/v1/messages",
        },
        makeCtx("mod-secret", policy)
      )
    ).rejects.toMatchObject({ code: "invalid-input" });

    // Audit records host + secret ref without ever recording the secret value
    const runs = execution.runs.list();
    expect(JSON.stringify(runs)).not.toContain("sk-ant-super-secret-value");
    expect((runs as AuditRun[]).map(runLabel)).toContain("Secret proxy fetch");
  });

  it("governs inter-module calls with target allowlists, self-call prevention, and cycle/depth guards", async () => {
    const execution = await startTestExecution();
    const bus = new ModuleBus({ execution });
    const caps = moduleBusCapabilities(bus);
    const callMod = unary(caps, MODULE_BUS_CAPABILITIES.call);

    bus.registerOperation("mod-b", "format", {
      handle: (input) =>
        Promise.resolve({
          formatted: String((input as { text: string }).text).toUpperCase(),
        }),
    });
    bus.registerOperation("mod-cycle", "bounce", {
      handle: async (_input, { signal }) =>
        await bus.call(
          makeCtx("mod-cycle", { targets: ["mod-a:ping"] }).principal,
          { input: {}, operation: "ping", targetModuleId: "mod-a" },
          { targets: ["mod-a:ping"] },
          signal
        ),
    });
    bus.registerOperation("mod-a", "ping", {
      handle: () => Promise.resolve({ pong: true }),
    });

    // Allowed inter-module call succeeds
    expect(
      await callMod.call(
        {
          input: { text: "hello" },
          operation: "format",
          targetModuleId: "mod-b",
        },
        makeCtx("mod-a", { targets: ["mod-b:format"] })
      )
    ).toEqual({
      output: { formatted: "HELLO" },
      target: "mod-b:format",
    });

    // Unlisted target is refused
    await expect(
      callMod.call(
        { operation: "other", targetModuleId: "mod-b" },
        makeCtx("mod-a", { targets: ["mod-b:format"] })
      )
    ).rejects.toMatchObject({ code: "unauthorized" });

    // Self-call is refused
    await expect(
      callMod.call(
        { operation: "ping", targetModuleId: "mod-a" },
        makeCtx("mod-a", { targets: ["mod-a:ping"] })
      )
    ).rejects.toMatchObject({ code: "invalid-input" });

    // Cyclic A -> mod-cycle -> A call is detected and rejected
    await expect(
      callMod.call(
        { operation: "bounce", targetModuleId: "mod-cycle" },
        makeCtx("mod-a", { targets: ["mod-cycle:bounce"] })
      )
    ).rejects.toMatchObject({ code: "invalid-input" });

    expect((execution.runs.list() as AuditRun[]).map(runLabel)).toContain(
      "Inter-module call"
    );
  });
});
