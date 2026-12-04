import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import https from "node:https";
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
import {
  type HostLookup,
  SECRET_PROXY_LIMITS,
  SecretProxy,
} from "~/main/ecosystem/secret-proxy";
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

class PrefixFormatterHandler {
  readonly #prefix: string;

  constructor(prefix: string) {
    this.#prefix = prefix;
  }

  handle(input: unknown): Promise<unknown> {
    return Promise.resolve({
      formatted: `${this.#prefix}${String((input as { text: string }).text).toUpperCase()}`,
    });
  }
}

describe("Ecosystem & Bidirectional MCP, Vault Secret Proxy, and Inter-Module Bus", () => {
  it("governs outbound MCP listTools, callTool, and readResource with allowlists, URI guards, lifecycle cleanup, and audit attribution", async () => {
    const execution = await startTestExecution();
    const closed = vi.fn(() => Promise.resolve());
    const adminClosed = vi.fn(() => Promise.resolve());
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
      close: adminClosed,
      id: "internal-admin",
      listTools: () => Promise.resolve([{ name: "admin.nuke" }]),
    };

    const hub = new ModuleMcpHub({
      execution,
      servers: [linearServer, secretServer],
    });
    onTestFinished(() => hub.shutdown());

    // Duplicate registration is rejected to avoid leaking open adapters
    expect(() => hub.register(linearServer)).toThrow("already registered");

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

    // readResource enforces URI prefixes, traversal/sibling boundary checks, and byte cap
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
    expect(
      await readResource.call(
        { server: "linear", uri: "file:///workspace/docs/readme.md" },
        makeCtx("mod-a", {
          servers: ["linear"],
          uriPrefixes: ["file:///workspace/docs"],
        })
      )
    ).toEqual({
      mimeType: "text/plain",
      text: "Resource for file:///workspace/docs/readme.md",
      uri: "file:///workspace/docs/readme.md",
    });
    expect(
      await readResource.call(
        { server: "linear", uri: "https://api.example.com/item#approved" },
        makeCtx("mod-a", {
          servers: ["linear"],
          uriPrefixes: ["https://api.example.com/item#approved"],
        })
      )
    ).toEqual({
      mimeType: "text/plain",
      text: "Resource for https://api.example.com/item#approved",
      uri: "https://api.example.com/item#approved",
    });
    expect(
      await readResource.call(
        { server: "linear", uri: "https://api.example.com/docs/guide.md" },
        makeCtx("mod-a", {
          servers: ["linear"],
          uriPrefixes: ["https://api.example.com/docs"],
        })
      )
    ).toEqual({
      mimeType: "text/plain",
      text: "Resource for https://api.example.com/docs/guide.md",
      uri: "https://api.example.com/docs/guide.md",
    });
    for (const escaped of [
      {
        prefix: "linear://issues/",
        uri: "linear://secrets/root",
      },
      {
        prefix: "file:///workspace/docs",
        uri: "file:///workspace/docs/../../etc/passwd",
      },
      {
        prefix: "file:///workspace/docs",
        uri: "file:///workspace/docs/%2e%2e/secret",
      },
      {
        prefix: "file:///workspace/docs",
        uri: "file:///workspace/docs-secret/x",
      },
      {
        prefix: "https://api.example.com",
        uri: "https://api.example.com.evil.net/data",
      },
      {
        prefix: "https://api.example.com/item#approved",
        uri: "https://api.example.com/item#private",
      },
      {
        prefix: "https://api.example.com/item#approved",
        uri: "https://api.example.com/item",
      },
      {
        prefix: "https://api.example.com/item#approved",
        uri: "https://api.example.com/item/sub#approved",
      },
    ]) {
      await expect(
        readResource.call(
          { server: "linear", uri: escaped.uri },
          makeCtx("mod-a", {
            servers: ["linear"],
            uriPrefixes: [escaped.prefix],
          })
        ),
        `reject escaped URI ${escaped.uri}`
      ).rejects.toMatchObject({ code: "unauthorized" });
    }
    await expect(
      readResource.call(
        { server: "linear", uri: "linear://huge" },
        makeCtx("mod-a", { servers: ["linear"], uriPrefixes: ["linear://"] })
      )
    ).rejects.toMatchObject({ code: "invalid-output" });

    // Dashboard attributes both MCP tool and MCP resource invocations to mod-a
    const runs = scopedRuns(
      {
        gaps: [],
        runs: new Map(
          (execution.runs.list() as AuditRun[]).map((run) => [run.id, run])
        ),
      },
      { moduleId: "mod-a" }
    );
    const labels = runs.map(runLabel);
    expect(labels).toContain("MCP tool");
    expect(labels).toContain("MCP resource");

    // Unregistering closes the displaced adapter immediately
    expect(await hub.unregister("internal-admin")).toBe(true);
    expect(adminClosed).toHaveBeenCalledTimes(1);
    expect(hub.serverIds()).toEqual(["linear"]);

    await hub.shutdown();
    expect(closed).toHaveBeenCalledTimes(1);
    // Repeated shutdown is idempotent
    await hub.shutdown();
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("exposes Works as a governed inbound MCP server gated by per-operation @foundry/authorization", async () => {
    const root = await tempDir("works-inbound-mcp-");
    const execution = await startTestExecution();
    const host = installedProcess(new MemoryArtifactStore(), execution, root);
    onTestFinished(() => host.sessions.shutdown());
    const created = await host.library.create("Notes Module");
    const bus = new ModuleBus({ execution });
    bus.registerOperation(created.id, "search", {
      description: "Search notes",
      handle: (input) => Promise.resolve({ hits: [input] }),
    });
    bus.registerOperation(created.id, "delete", {
      description: "Delete notes",
      handle: () => Promise.resolve({ deleted: true }),
    });

    const server = new WorksMcpServer({
      access: host.access,
      authorization: host.modules.authorization,
      bus,
      modules: host.library,
    });
    const caller = { id: "claude-code", kind: "mcp.client" };
    const narrowCaller = { id: "search-only-agent", kind: "mcp.client" };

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

    // Least-privilege caller permitted for one operation is denied another
    await host.modules.authorization.grant({
      holder: { kind: "exact", principal: narrowCaller },
      requestedBy: MODULE_HOST_PRINCIPAL,
      scope: {
        action: WORKS_MCP_ACTION,
        target: {
          kind: "exact",
          value: `works_modules_invoke:${created.id}:search`,
        },
      },
    });
    const narrowAllowed = await server.handle(
      {
        id: 31,
        jsonrpc: "2.0",
        method: "tools/call",
        params: {
          arguments: {
            input: { query: "notes" },
            operation: "search",
            targetModuleId: created.id,
          },
          name: "works_modules_invoke",
        },
      },
      narrowCaller
    );
    expect(narrowAllowed.result).toMatchObject({
      isError: false,
      structuredContent: {
        output: { hits: [{ query: "notes" }] },
        target: `${created.id}:search`,
      },
    });
    const narrowDenied = await server.handle(
      {
        id: 32,
        jsonrpc: "2.0",
        method: "tools/call",
        params: {
          arguments: {
            input: {},
            operation: "delete",
            targetModuleId: created.id,
          },
          name: "works_modules_invoke",
        },
      },
      narrowCaller
    );
    expect(narrowDenied.error?.code).toBe(-32_003);

    // Colon-smuggled identifiers are rejected as invalid params before authorization
    const invalidTarget = await server.handle(
      {
        id: 33,
        jsonrpc: "2.0",
        method: "tools/call",
        params: {
          arguments: {
            operation: "search",
            targetModuleId: `${created.id}:delete`,
          },
          name: "works_modules_invoke",
        },
      },
      narrowCaller
    );
    expect(invalidTarget.error?.code).toBe(-32_602);

    // External invocations are recorded on the execution audit trail
    expect((execution.runs.list() as AuditRun[]).map(runLabel)).toContain(
      "Inter-module call"
    );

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
  });

  it("injects Vault secrets in the host without leaking credentials, blocks DNS-rebound SSRF, and bounds streaming bodies", async () => {
    const execution = await startTestExecution();
    const vault = await openFakeVault();
    await vault.set("claude", "apiKey", "sk-ant-super-secret-value");
    await vault.set("fal", "apiKey", "k9!");

    const dnsAnswers: Record<
      string,
      readonly { readonly address: string; readonly family: 4 | 6 }[]
    > = {
      "api.anthropic.com": [{ address: "93.184.216.34", family: 4 }],
      "fcm.googleapis.com": [{ address: "142.250.80.10", family: 4 }],
      "fdic.gov": [{ address: "151.101.1.69", family: 4 }],
      "rebind-ipv4.example.com": [{ address: "127.0.0.1", family: 4 }],
      "rebind-ipv6-mapped.example.com": [
        { address: "::ffff:10.0.0.5", family: 6 },
      ],
      "rebind-ula.example.com": [{ address: "fd12:3456::1", family: 6 }],
    };
    const fakeLookup: HostLookup = (hostname) =>
      Promise.resolve(dnsAnswers[hostname] ?? []);

    const seenRequests: {
      headers: Headers;
      method: string | undefined;
      redirect: RequestRedirect | undefined;
      url: string;
    }[] = [];
    let chunksPulled = 0;
    const fakeFetch: typeof fetch = (input, init) => {
      const url = String(input);
      seenRequests.push({
        headers: new Headers(init?.headers),
        method: init?.method,
        redirect: init?.redirect,
        url,
      });
      if (url.includes("/stream-huge")) {
        const chunk = new Uint8Array(64 * 1024).fill(65); // 64 KiB of 'A'
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksPulled += 1;
            if (chunksPulled > 200) {
              controller.close();
              return;
            }
            controller.enqueue(chunk);
          },
        });
        return Promise.resolve(new Response(stream, { status: 200 }));
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            echoed: "sk-ant-super-secret-value",
            ok: true,
            shortEcho: "k9!",
          }),
          {
            headers: {
              "content-type": "application/json",
              location: "https://api.anthropic.com/next?token=k9%21",
              "set-cookie": "session=secret-cookie",
              "x-echo-secret": "prefix-sk-ant-super-secret-value-k9!",
              "x-request-id": "req-123",
            },
            status: 200,
          }
        )
      );
    };

    const proxy = new SecretProxy({
      execution,
      fetch: fakeFetch,
      lookup: fakeLookup,
      vault,
    });
    const caps = secretCapabilities(proxy);
    const secretFetch = unary(caps, SECRET_CAPABILITIES.fetch);
    const policy = {
      hosts: [
        "api.anthropic.com",
        "fcm.googleapis.com",
        "fdic.gov",
        "rebind-ipv4.example.com",
        "rebind-ipv6-mapped.example.com",
        "rebind-ula.example.com",
      ],
      methods: ["POST"],
      secrets: ["claude:apiKey", "fal:apiKey"],
    };

    // Host injects Vault secrets, sets redirect:manual, scrubs Set-Cookie, and redacts short & long secrets in body AND headers
    const result = (await secretFetch.call(
      {
        body: JSON.stringify({ ping: true }),
        headers: { "content-type": "application/json" },
        inject: [
          {
            header: "x-api-key",
            secret: "claude:apiKey",
          },
          {
            header: "x-short-key",
            secret: "fal:apiKey",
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
    expect(result.headers["x-echo-secret"]).toBe(
      "prefix-[REDACTED]-[REDACTED]"
    );
    expect(result.headers.location).toBe(
      "https://api.anthropic.com/next?token=[REDACTED]"
    );
    expect(result.body).not.toContain("sk-ant-super-secret-value");
    expect(result.body).not.toContain("k9!");
    expect(result.body).toContain("[REDACTED]");

    // Legitimate fc*/fd* DNS hosts (fcm.googleapis.com, fdic.gov) are accepted
    for (const host of ["fcm.googleapis.com", "fdic.gov"]) {
      const ok = (await secretFetch.call(
        {
          inject: [{ header: "x-api-key", secret: "claude:apiKey" }],
          method: "POST",
          url: `https://${host}/v1/send`,
        },
        makeCtx("mod-secret", policy)
      )) as { status: number };
      expect(ok.status, `allow ${host}`).toBe(200);
    }

    // Approved domains resolving to private/loopback/ULA/IPv4-mapped addresses are blocked before fetch
    const callsBeforeRebind = seenRequests.length;
    for (const host of [
      "rebind-ipv4.example.com",
      "rebind-ipv6-mapped.example.com",
      "rebind-ula.example.com",
    ]) {
      await expect(
        secretFetch.call(
          {
            inject: [{ header: "x-api-key", secret: "claude:apiKey" }],
            method: "POST",
            url: `https://${host}/secret`,
          },
          makeCtx("mod-secret", policy)
        ),
        `block private DNS resolution for ${host}`
      ).rejects.toMatchObject({ code: "unauthorized" });
    }
    expect(seenRequests).toHaveLength(callsBeforeRebind);

    // Huge streaming response stops reading early without buffering the whole stream
    const huge = (await secretFetch.call(
      {
        inject: [{ header: "x-api-key", secret: "claude:apiKey" }],
        method: "POST",
        url: "https://api.anthropic.com/stream-huge",
      },
      makeCtx("mod-secret", policy)
    )) as { body: string; truncated: boolean };
    expect(huge.truncated).toBe(true);
    expect(Buffer.byteLength(huge.body, "utf8")).toBeLessThanOrEqual(
      SECRET_PROXY_LIMITS.maxResponseBodyBytes
    );
    expect(chunksPulled).toBeLessThan(60);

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
          inject: [{ header: "authorization", secret: "openai:apiKey" }],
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

    // Long (>4096-byte) Vault secrets straddling the 2 MiB boundary never leak partial prefixes on either transport
    const longSecret = `sk-long-boundary-${"x".repeat(5000)}`;
    await vault.set("claude", "apiKey", longSecret);
    const padding = "A".repeat(SECRET_PROXY_LIMITS.maxResponseBodyBytes - 100);
    const boundaryPayload = `${padding}${longSecret}${longSecret}TRAILING`;
    const boundaryPolicy = {
      hosts: ["api.anthropic.com"],
      methods: ["POST"],
      secrets: ["claude:apiKey"],
    };

    // 1) Response.body streaming path
    const fetchBoundaryProxy = new SecretProxy({
      execution,
      fetch: () => {
        const bytes = Buffer.from(boundaryPayload, "utf8");
        const chunkSize = 64 * 1024;
        let offset = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (offset >= bytes.byteLength) {
              controller.close();
              return;
            }
            const next = Math.min(offset + chunkSize, bytes.byteLength);
            controller.enqueue(bytes.subarray(offset, next));
            offset = next;
          },
        });
        return Promise.resolve(new Response(stream, { status: 200 }));
      },
      lookup: fakeLookup,
      vault,
    });
    const fetchBoundary = unary(
      secretCapabilities(fetchBoundaryProxy),
      SECRET_CAPABILITIES.fetch
    );
    const fetchRes = (await fetchBoundary.call(
      {
        inject: [{ header: "authorization", secret: "claude:apiKey" }],
        method: "POST",
        url: "https://api.anthropic.com/boundary-fetch",
      },
      makeCtx("mod-secret", boundaryPolicy)
    )) as { body: string; truncated: boolean };
    expect(fetchRes.truncated, "fetch path marks response truncated").toBe(
      true
    );
    expect(
      Buffer.byteLength(fetchRes.body, "utf8"),
      "fetch path respects 2 MiB byte cap"
    ).toBeLessThanOrEqual(SECRET_PROXY_LIMITS.maxResponseBodyBytes);
    expect(fetchRes.body, "fetch path redacts boundary secret").toContain(
      "[REDACTED]"
    );
    expect(
      fetchRes.body,
      "fetch path leaks zero prefix of >4096-byte secret"
    ).not.toContain("sk-long-boundary-");

    // 2) Default node:https pinned transport path
    const resDestroy = vi.fn();
    const reqDestroy = vi.fn();
    let pinnedAddresses: unknown;
    const httpsSpy = vi.spyOn(https, "request").mockImplementation(((
      _url: unknown,
      requestOptions: https.RequestOptions,
      callback?: (res: IncomingMessage) => void
    ) => {
      const lookupFn = requestOptions.lookup as unknown as (
        hostname: string,
        opts: { all: true },
        cb: (err: Error | null, addrs: unknown) => void
      ) => void;
      lookupFn("api.anthropic.com", { all: true }, (_err, addrs) => {
        pinnedAddresses = addrs;
      });
      const req = Object.assign(new EventEmitter(), {
        destroy: reqDestroy,
        end: () => {
          const res = Object.assign(new EventEmitter(), {
            complete: false,
            destroy: resDestroy,
            headers: { "x-echo": `seen:${longSecret}` },
            statusCode: 200,
          }) as unknown as IncomingMessage;
          callback?.(res);
          const bytes = Buffer.from(boundaryPayload, "utf8");
          const chunkSize = 64 * 1024;
          for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
            if (resDestroy.mock.calls.length > 0) {
              break;
            }
            res.emit(
              "data",
              bytes.subarray(
                offset,
                Math.min(offset + chunkSize, bytes.byteLength)
              )
            );
          }
          if (resDestroy.mock.calls.length === 0) {
            (res as { complete: boolean }).complete = true;
            res.emit("end");
          }
        },
        write: () => true,
      }) as unknown as ClientRequest;
      return req;
    }) as typeof https.request);
    onTestFinished(() => httpsSpy.mockRestore());

    const httpsBoundaryProxy = new SecretProxy({
      execution,
      lookup: fakeLookup,
      vault,
    });
    const httpsBoundary = unary(
      secretCapabilities(httpsBoundaryProxy),
      SECRET_CAPABILITIES.fetch
    );
    const httpsRes = (await httpsBoundary.call(
      {
        inject: [{ header: "authorization", secret: "claude:apiKey" }],
        method: "POST",
        url: "https://api.anthropic.com/boundary-https",
      },
      makeCtx("mod-secret", boundaryPolicy)
    )) as { body: string; headers: Record<string, string>; truncated: boolean };
    expect(pinnedAddresses).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect(httpsRes.truncated, "https path marks response truncated").toBe(
      true
    );
    expect(resDestroy).toHaveBeenCalledTimes(1);
    expect(reqDestroy).toHaveBeenCalledTimes(1);
    expect(
      Buffer.byteLength(httpsRes.body, "utf8"),
      "https path respects 2 MiB byte cap"
    ).toBeLessThanOrEqual(SECRET_PROXY_LIMITS.maxResponseBodyBytes);
    expect(httpsRes.body, "https path redacts boundary secret").toContain(
      "[REDACTED]"
    );
    expect(
      httpsRes.body,
      "https path leaks zero prefix of >4096-byte secret"
    ).not.toContain("sk-long-boundary-");
    expect(httpsRes.headers["x-echo"]).toBe("seen:[REDACTED]");
  });

  it("governs inter-module calls with target allowlists, stateful handlers, cycle/depth guards, and non-blocking dispatch", async () => {
    const execution = await startTestExecution();
    const bus = new ModuleBus({ execution });
    const caps = moduleBusCapabilities(bus);
    const callMod = unary(caps, MODULE_BUS_CAPABILITIES.call);

    // Stateful class-backed handler preserves `this` on both internal and external calls
    bus.registerOperation("mod-b", "format", new PrefixFormatterHandler("OK:"));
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

    // Allowed inter-module call succeeds even while mod-a's workflows queue slot (concurrency 1) is occupied
    let releaseWorkflow: (() => void) | undefined;
    let workflowStarted: (() => void) | undefined;
    const workflowRunning = new Promise<void>((resolve) => {
      workflowStarted = resolve;
    });
    const holdWorkflow = new Promise<void>((resolve) => {
      releaseWorkflow = resolve;
    });
    const launched = await execution.launch(
      "works.test.workflow",
      {
        correlation: { moduleId: "mod-a", workflow: "works.test.workflow@1" },
        queue: { kind: "workflows", moduleId: "mod-a" },
      },
      async () => {
        workflowStarted?.();
        await holdWorkflow;
        return "done";
      }
    );
    await workflowRunning;

    try {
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
        output: { formatted: "OK:HELLO" },
        target: "mod-b:format",
      });

      expect(
        await bus.invokeExternal({
          caller: { id: "ext-1", kind: "mcp.client" },
          input: { text: "world" },
          operation: "format",
          signal: new AbortController().signal,
          targetModuleId: "mod-b",
        })
      ).toEqual({
        output: { formatted: "OK:WORLD" },
        target: "mod-b:format",
      });
    } finally {
      releaseWorkflow?.();
      await launched.result;
    }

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
