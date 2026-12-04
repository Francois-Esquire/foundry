import {
  ModuleGatewayError,
  type ModulePrincipal,
} from "@foundry/modules/gateway";
import type { WorksExecution } from "~/main/execution/contract";
import { denied } from "~/main/gateway/provider-kit";
import { WORKS_TASKS } from "~/shared/execution";

export const MCP_LIMITS = Object.freeze({
  maxResourceBytes: 2 * 1024 * 1024,
  maxServers: 32,
  maxTools: 128,
  maxUriPrefixes: 32,
});

interface McpToolDescriptor {
  readonly description?: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  readonly name: string;
}

interface McpToolCallResult {
  readonly content: unknown;
  readonly isError?: boolean;
}

interface McpResourceResult {
  readonly mimeType?: string;
  readonly text: string;
  readonly uri: string;
}

export interface McpServerAdapter {
  callTool(
    name: string,
    args: unknown,
    signal: AbortSignal
  ): Promise<McpToolCallResult>;
  close?(): Promise<void>;
  readonly id: string;
  listTools(signal: AbortSignal): Promise<readonly McpToolDescriptor[]>;
  readResource?(uri: string, signal: AbortSignal): Promise<McpResourceResult>;
}

export interface McpListToolsPolicy {
  readonly servers: readonly string[];
  readonly tools: readonly string[];
}

export interface McpCallToolPolicy {
  readonly servers: readonly string[];
  readonly tools: readonly string[];
}

export interface McpReadResourcePolicy {
  readonly servers: readonly string[];
  readonly uriPrefixes: readonly string[];
}

const RAW_URI_TRAVERSAL = /(?:^|[/?#\\])(?:\.|%2e){2}(?:$|[/?#\\])/i;

function toolQualifiedName(server: string, tool: string): string {
  return `${server}:${tool}`;
}

function isToolAllowed(
  server: string,
  tool: string,
  allowlist: readonly string[]
): boolean {
  if (allowlist.length === 0) {
    return true;
  }
  return (
    allowlist.includes(tool) ||
    allowlist.includes(toolQualifiedName(server, tool))
  );
}

function hierarchicalUriMatchesPrefix(
  parsedUri: URL,
  parsedPrefix: URL,
  rawPrefix: string
): boolean {
  if (
    parsedUri.host !== parsedPrefix.host ||
    parsedUri.username !== parsedPrefix.username ||
    parsedUri.password !== parsedPrefix.password
  ) {
    return false;
  }
  if (parsedPrefix.hash !== "" || rawPrefix.includes("#")) {
    return (
      parsedUri.pathname === parsedPrefix.pathname &&
      parsedUri.search === parsedPrefix.search &&
      parsedUri.hash === parsedPrefix.hash
    );
  }
  if (parsedPrefix.search !== "") {
    return (
      parsedUri.pathname === parsedPrefix.pathname &&
      parsedUri.search === parsedPrefix.search &&
      parsedUri.hash === ""
    );
  }
  const prefixPath = parsedPrefix.pathname;
  if (prefixPath === "") {
    return true;
  }
  const uriPath = parsedUri.pathname;
  return prefixPath.endsWith("/")
    ? uriPath.startsWith(prefixPath)
    : uriPath === prefixPath || uriPath.startsWith(`${prefixPath}/`);
}

function uriMatchesPrefix(parsedUri: URL, rawPrefix: string): boolean {
  if (RAW_URI_TRAVERSAL.test(rawPrefix) || rawPrefix.includes("\\")) {
    return false;
  }
  const parsedPrefix = URL.parse(rawPrefix);
  if (parsedPrefix === null || parsedUri.protocol !== parsedPrefix.protocol) {
    return false;
  }
  if (
    rawPrefix.endsWith("://") &&
    parsedPrefix.host === "" &&
    parsedPrefix.pathname === ""
  ) {
    return true;
  }
  if (rawPrefix.includes("://")) {
    return hierarchicalUriMatchesPrefix(parsedUri, parsedPrefix, rawPrefix);
  }
  const prefixHref = parsedPrefix.href;
  const uriHref = parsedUri.href;
  if (prefixHref.endsWith(":") || prefixHref.endsWith("/")) {
    return uriHref.startsWith(prefixHref);
  }
  return (
    uriHref === prefixHref ||
    uriHref.startsWith(`${prefixHref}/`) ||
    uriHref.startsWith(`${prefixHref}:`)
  );
}

function normalizeAndVerifyResourceUri(
  rawUri: string,
  uriPrefixes: readonly string[]
): string {
  if (rawUri.includes("\\") || RAW_URI_TRAVERSAL.test(rawUri)) {
    throw denied(
      `MCP resource URI "${rawUri}" contains disallowed path traversal segments`
    );
  }
  const parsedUri = URL.parse(rawUri);
  if (parsedUri === null) {
    throw new ModuleGatewayError(
      "invalid-input",
      `MCP resource URI "${rawUri}" must be a valid URI`
    );
  }
  if (
    uriPrefixes.length > 0 &&
    !uriPrefixes.some((prefix) => uriMatchesPrefix(parsedUri, prefix))
  ) {
    throw denied(
      `MCP resource URI "${rawUri}" is outside this Module's approved URI prefixes`
    );
  }
  return parsedUri.href;
}

export class ModuleMcpHub {
  readonly #execution: Pick<WorksExecution, "dispatch">;
  readonly #servers = new Map<string, McpServerAdapter>();

  constructor(options: {
    readonly execution: Pick<WorksExecution, "dispatch">;
    readonly servers?: readonly McpServerAdapter[];
  }) {
    this.#execution = options.execution;
    for (const server of options.servers ?? []) {
      this.register(server);
    }
  }

  register(server: McpServerAdapter): void {
    const id = server.id.trim();
    if (id.length === 0) {
      throw new Error("MCP server id must be non-empty");
    }
    if (this.#servers.has(id)) {
      throw new Error(
        `MCP server "${id}" is already registered; unregister it before replacing`
      );
    }
    this.#servers.set(id, server);
  }

  async unregister(serverId: string): Promise<boolean> {
    const existing = this.#servers.get(serverId);
    if (existing === undefined) {
      return false;
    }
    this.#servers.delete(serverId);
    await existing.close?.();
    return true;
  }

  serverIds(): readonly string[] {
    return [...this.#servers.keys()].sort();
  }

  async listTools(
    policy: McpListToolsPolicy,
    serverFilter: string | undefined,
    signal: AbortSignal
  ): Promise<
    readonly {
      readonly description?: string;
      readonly inputSchema?: Readonly<Record<string, unknown>>;
      readonly name: string;
      readonly server: string;
    }[]
  > {
    if (serverFilter !== undefined && !policy.servers.includes(serverFilter)) {
      throw denied(
        `MCP server "${serverFilter}" is not in this Module's approved server allowlist`
      );
    }
    const targets =
      serverFilter === undefined ? policy.servers : [serverFilter];
    const tools: {
      readonly description?: string;
      readonly inputSchema?: Readonly<Record<string, unknown>>;
      readonly name: string;
      readonly server: string;
    }[] = [];

    for (const serverId of targets) {
      const adapter = this.#servers.get(serverId);
      if (adapter === undefined) {
        continue;
      }
      const listed = await adapter.listTools(signal);
      for (const tool of listed) {
        if (isToolAllowed(serverId, tool.name, policy.tools)) {
          tools.push({
            ...(tool.description === undefined
              ? {}
              : { description: tool.description }),
            ...(tool.inputSchema === undefined
              ? {}
              : { inputSchema: tool.inputSchema }),
            name: tool.name,
            server: serverId,
          });
        }
      }
    }
    return tools;
  }

  async callTool(
    principal: ModulePrincipal,
    input: {
      readonly arguments: unknown;
      readonly server: string;
      readonly tool: string;
    },
    policy: McpCallToolPolicy,
    signal: AbortSignal
  ): Promise<McpToolCallResult> {
    if (!policy.servers.includes(input.server)) {
      throw denied(
        `MCP server "${input.server}" is not in this Module's approved server allowlist`
      );
    }
    if (
      policy.tools.length === 0 ||
      !isToolAllowed(input.server, input.tool, policy.tools)
    ) {
      throw denied(
        `MCP tool "${input.server}:${input.tool}" is not in this Module's approved tool allowlist`
      );
    }
    const adapter = this.#servers.get(input.server);
    if (adapter === undefined) {
      throw new ModuleGatewayError(
        "provider-failure",
        `MCP server "${input.server}" is not connected`
      );
    }
    return await this.#execution.dispatch(
      WORKS_TASKS.mcpTool,
      {
        correlation: {
          installationId: principal.installationId,
          moduleId: principal.moduleId,
          runtimeInstanceId: principal.runtimeInstanceId,
          server: input.server,
          tool: input.tool,
        },
        signal,
      },
      (context) => adapter.callTool(input.tool, input.arguments, context.signal)
    );
  }

  async readResource(
    principal: ModulePrincipal,
    input: { readonly server: string; readonly uri: string },
    policy: McpReadResourcePolicy,
    signal: AbortSignal
  ): Promise<McpResourceResult> {
    if (!policy.servers.includes(input.server)) {
      throw denied(
        `MCP server "${input.server}" is not in this Module's approved server allowlist`
      );
    }
    const normalizedUri = normalizeAndVerifyResourceUri(
      input.uri,
      policy.uriPrefixes
    );
    const adapter = this.#servers.get(input.server);
    if (adapter === undefined) {
      throw new ModuleGatewayError(
        "provider-failure",
        `MCP server "${input.server}" is not connected`
      );
    }
    const readFromAdapter = adapter.readResource;
    if (readFromAdapter === undefined) {
      throw new ModuleGatewayError(
        "provider-failure",
        `MCP server "${input.server}" does not support reading resources`
      );
    }
    const result = await this.#execution.dispatch(
      WORKS_TASKS.mcpResource,
      {
        correlation: {
          installationId: principal.installationId,
          moduleId: principal.moduleId,
          runtimeInstanceId: principal.runtimeInstanceId,
          server: input.server,
          uri: normalizedUri,
        },
        signal,
      },
      (context) => readFromAdapter.call(adapter, normalizedUri, context.signal)
    );
    const bytes = Buffer.byteLength(result.text, "utf8");
    if (bytes > MCP_LIMITS.maxResourceBytes) {
      throw new ModuleGatewayError(
        "invalid-output",
        `MCP resource "${normalizedUri}" (${bytes} bytes) exceeds the ${MCP_LIMITS.maxResourceBytes}-byte limit`
      );
    }
    return result;
  }

  async shutdown(): Promise<void> {
    const servers = [...this.#servers.values()];
    this.#servers.clear();
    await Promise.allSettled(
      servers.map(async (server) => {
        await server.close?.();
      })
    );
  }
}
