import { randomUUID } from "node:crypto";
import {
  type Authorization,
  AuthorizationDeniedError,
  AuthorizationPendingError,
  type Principal,
  withPermit,
} from "@foundry/authorization";
import type { ModuleAccess } from "~/main/modules/access";
import type { ModuleLibrary } from "~/main/modules/library";
import type { ModuleBus } from "./module-bus";

export const WORKS_MCP_ACTION = "works.mcp.invoke";

interface McpJsonRpcRequest {
  readonly id?: number | string | null;
  readonly jsonrpc: "2.0";
  readonly method: string;
  readonly params?: Readonly<Record<string, unknown>>;
}

interface McpJsonRpcResponse {
  readonly error?: {
    readonly code: number;
    readonly message: string;
  };
  readonly id: number | string | null;
  readonly jsonrpc: "2.0";
  readonly result?: unknown;
}

interface WorksMcpToolDefinition {
  readonly description: string;
  execute(
    args: Readonly<Record<string, unknown>>,
    context: { readonly caller: Principal; readonly signal: AbortSignal }
  ): Promise<unknown>;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly name: string;
}

interface WorksMcpServerOptions {
  readonly access: Pick<ModuleAccess, "get">;
  readonly authorization: Authorization;
  readonly bus?: Pick<ModuleBus, "invokeExternal" | "listOperations">;
  readonly modules: Pick<ModuleLibrary, "details" | "list">;
}

function rpcError(
  id: number | string | null,
  code: number,
  message: string
): McpJsonRpcResponse {
  return {
    error: { code, message },
    id,
    jsonrpc: "2.0",
  };
}

function rpcResult(
  id: number | string | null,
  result: unknown
): McpJsonRpcResponse {
  return { id, jsonrpc: "2.0", result };
}

function asObject(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Readonly<Record<string, unknown>>;
  }
  return {};
}

export class WorksMcpServer {
  readonly #authorization: Authorization;
  readonly #tools = new Map<string, WorksMcpToolDefinition>();

  constructor(options: WorksMcpServerOptions) {
    this.#authorization = options.authorization;
    this.#registerBuiltinTools(options);
  }

  registerTool(tool: WorksMcpToolDefinition): void {
    this.#tools.set(tool.name, tool);
  }

  unregisterTool(name: string): boolean {
    return this.#tools.delete(name);
  }

  async handle(
    request: McpJsonRpcRequest,
    caller: Principal,
    signal: AbortSignal = new AbortController().signal
  ): Promise<McpJsonRpcResponse> {
    const id = request.id ?? null;
    if (request.jsonrpc !== "2.0") {
      return rpcError(id, -32_600, "Invalid JSON-RPC version");
    }
    if (request.method === "initialize") {
      return rpcResult(id, {
        capabilities: { tools: {} },
        protocolVersion: "2024-11-05",
        serverInfo: { name: "foundry-works", version: "1.0.0" },
      });
    }
    if (request.method === "ping") {
      return rpcResult(id, {});
    }
    if (request.method === "tools/list") {
      return rpcResult(id, {
        tools: [...this.#tools.values()]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map(({ description, inputSchema, name }) => ({
            description,
            inputSchema,
            name,
          })),
      });
    }
    if (request.method === "tools/call") {
      return await this.#handleToolCall(id, request.params, caller, signal);
    }
    return rpcError(id, -32_601, `Unknown MCP method "${request.method}"`);
  }

  async #handleToolCall(
    id: number | string | null,
    params: Readonly<Record<string, unknown>> | undefined,
    caller: Principal,
    signal: AbortSignal
  ): Promise<McpJsonRpcResponse> {
    const name = typeof params?.name === "string" ? params.name : "";
    const tool = this.#tools.get(name);
    if (!tool) {
      return rpcError(id, -32_602, `Unknown Works MCP tool "${name}"`);
    }
    const args = asObject(params?.arguments);
    try {
      const output = await withPermit(
        this.#authorization,
        {
          action: WORKS_MCP_ACTION,
          principal: caller,
          target: tool.name,
        },
        `works-mcp:${randomUUID()}`,
        (permit) => tool.execute(args, { caller, signal: permit.signal }),
        { openPending: false, signal }
      );
      return rpcResult(id, {
        content: [{ text: JSON.stringify(output), type: "text" }],
        isError: false,
        structuredContent: output,
      });
    } catch (error) {
      if (
        error instanceof AuthorizationDeniedError ||
        error instanceof AuthorizationPendingError
      ) {
        return rpcError(
          id,
          -32_003,
          `Caller ${caller.kind}:${caller.id} is not authorized for "${tool.name}"`
        );
      }
      return rpcResult(id, {
        content: [
          {
            text: error instanceof Error ? error.message : String(error),
            type: "text",
          },
        ],
        isError: true,
      });
    }
  }

  #registerBuiltinTools(options: WorksMcpServerOptions): void {
    this.registerTool({
      description: "List installed Foundry Works Modules.",
      execute: async () => ({ modules: await options.modules.list() }),
      inputSchema: {
        additionalProperties: false,
        properties: {},
        type: "object",
      },
      name: "works_modules_list",
    });

    this.registerTool({
      description: "Inspect a Foundry Works Module's metadata and releases.",
      execute: async (args) => {
        const moduleId = typeof args.moduleId === "string" ? args.moduleId : "";
        if (!moduleId) {
          throw new Error("moduleId is required");
        }
        const details = await options.modules.details(moduleId);
        if (!details) {
          throw new Error(`Module "${moduleId}" was not found`);
        }
        return {
          id: details.id,
          name: details.name,
          releases: details.releases,
        };
      },
      inputSchema: {
        additionalProperties: false,
        properties: { moduleId: { type: "string" } },
        required: ["moduleId"],
        type: "object",
      },
      name: "works_modules_details",
    });

    this.registerTool({
      description:
        "Inspect a Foundry Works Module's approved grants, requests, and restrictions.",
      execute: (args) => {
        const moduleId = typeof args.moduleId === "string" ? args.moduleId : "";
        if (!moduleId) {
          throw new Error("moduleId is required");
        }
        return options.access.get(moduleId);
      },
      inputSchema: {
        additionalProperties: false,
        properties: { moduleId: { type: "string" } },
        required: ["moduleId"],
        type: "object",
      },
      name: "works_modules_access",
    });

    const { bus } = options;
    if (bus !== undefined) {
      this.registerTool({
        description:
          "List operations exported by running Foundry Works Modules.",
        execute: () => Promise.resolve({ operations: bus.listOperations() }),
        inputSchema: {
          additionalProperties: false,
          properties: {},
          type: "object",
        },
        name: "works_modules_operations",
      });

      this.registerTool({
        description:
          "Invoke an operation exported by a Foundry Works Module via the host ModuleBus.",
        execute: (args, context) => {
          const targetModuleId =
            typeof args.targetModuleId === "string" ? args.targetModuleId : "";
          const operation =
            typeof args.operation === "string" ? args.operation : "";
          if (!(targetModuleId && operation)) {
            throw new Error("targetModuleId and operation are required");
          }
          return bus.invokeExternal({
            caller: context.caller,
            input: args.input ?? {},
            operation,
            signal: context.signal,
            targetModuleId,
          });
        },
        inputSchema: {
          additionalProperties: false,
          properties: {
            input: {},
            operation: { type: "string" },
            targetModuleId: { type: "string" },
          },
          required: ["targetModuleId", "operation"],
          type: "object",
        },
        name: "works_modules_invoke",
      });
    }
  }
}
