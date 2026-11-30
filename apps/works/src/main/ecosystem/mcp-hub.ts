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
    this.#servers.set(id, server);
  }

  unregister(serverId: string): boolean {
    return this.#servers.delete(serverId);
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
        queue: { kind: "workflows", moduleId: principal.moduleId },
        signal,
      },
      (context) => adapter.callTool(input.tool, input.arguments, context.signal)
    );
  }

  async readResource(
    input: { readonly server: string; readonly uri: string },
    policy: McpReadResourcePolicy,
    signal: AbortSignal
  ): Promise<McpResourceResult> {
    if (!policy.servers.includes(input.server)) {
      throw denied(
        `MCP server "${input.server}" is not in this Module's approved server allowlist`
      );
    }
    if (
      policy.uriPrefixes.length > 0 &&
      !policy.uriPrefixes.some((prefix) => input.uri.startsWith(prefix))
    ) {
      throw denied(
        `MCP resource URI "${input.uri}" is outside this Module's approved URI prefixes`
      );
    }
    const adapter = this.#servers.get(input.server);
    if (adapter === undefined) {
      throw new ModuleGatewayError(
        "provider-failure",
        `MCP server "${input.server}" is not connected`
      );
    }
    if (adapter.readResource === undefined) {
      throw new ModuleGatewayError(
        "provider-failure",
        `MCP server "${input.server}" does not support reading resources`
      );
    }
    const result = await adapter.readResource(input.uri, signal);
    const bytes = Buffer.byteLength(result.text, "utf8");
    if (bytes > MCP_LIMITS.maxResourceBytes) {
      throw new ModuleGatewayError(
        "invalid-output",
        `MCP resource "${input.uri}" (${bytes} bytes) exceeds the ${MCP_LIMITS.maxResourceBytes}-byte limit`
      );
    }
    return result;
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled(
      [...this.#servers.values()].map(async (server) => {
        await server.close?.();
      })
    );
  }
}
