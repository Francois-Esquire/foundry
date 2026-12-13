import type { HarnessPermissionResult } from "@foundry/core/agents";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { asSchema } from "ai";
import { nonEmpty, record } from "./payload";
import { executeAuthorizedTool } from "./tool-exec";
import type { DriverRun, ReportTool } from "./tool-report";

export interface ClaimedToolPermit {
  readonly activityId?: string;
  readonly permit: HarnessPermissionResult;
  readonly toolCallId: string;
}

export interface McpToolServerOptions {
  readonly agentId: string;
  readonly claimPermit?: (
    toolName: string,
    toolCallId?: string,
    input?: unknown
  ) => ClaimedToolPermit | undefined;
  readonly onDeferredInterrupt?: (message: string) => void | Promise<void>;
  readonly recordStep?: (call: {
    input: unknown;
    toolCallId: string;
    toolName: string;
  }) => Promise<boolean>;
  readonly report?: ReportTool;
  readonly run: DriverRun;
  readonly serverName?: string;
  readonly streamingUnsupportedMessage?: string;
  readonly version?: string;
}

function mcpInputSchema(raw: unknown): {
  [x: string]: unknown;
  properties?: { [x: string]: object };
  required?: string[];
  type: "object";
} {
  const schema = record(raw);
  return {
    ...schema,
    type: "object",
  };
}

function metaToolCallId(meta: unknown): string | undefined {
  const data = record(meta);
  return (
    nonEmpty(data["claudecode/toolUseId"]) ??
    nonEmpty(data.toolUseId) ??
    nonEmpty(data.tool_use_id) ??
    nonEmpty(data.toolCallId)
  );
}

export function createMcpToolServer(options: McpToolServerOptions): Server {
  const tools = options.run.tools ?? {};
  for (const [name, tool] of Object.entries(tools)) {
    if (typeof tool.execute !== "function") {
      throw new Error(`MCP host tool ${name} requires an execute function.`);
    }
  }

  const server = new Server(
    {
      name: options.serverName ?? "foundry",
      version: options.version ?? "1.0.0",
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: await Promise.all(
      Object.entries(tools).map(async ([name, tool]) => ({
        ...(typeof tool.description === "string"
          ? { description: tool.description }
          : {}),
        inputSchema: mcpInputSchema(
          await asSchema(tool.inputSchema).jsonSchema
        ),
        name,
      }))
    ),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const toolName = request.params.name;
    const toolInput = request.params.arguments ?? {};
    const requestedId = metaToolCallId(request.params._meta);
    const claimed = options.claimPermit?.(toolName, requestedId, toolInput);
    const toolCallId =
      claimed?.toolCallId ?? requestedId ?? crypto.randomUUID();
    try {
      const result = await executeAuthorizedTool({
        activityId: claimed?.activityId,
        agentId: options.agentId,
        input: toolInput,
        onDeferredInterrupt: options.onDeferredInterrupt,
        preauthorized: claimed?.permit,
        recordStep: options.recordStep,
        report: options.report,
        run: options.run,
        signal: extra.signal,
        streamingUnsupportedMessage: options.streamingUnsupportedMessage,
        toolCallId,
        toolName,
      });
      return {
        content: [{ text: result.text, type: "text" }],
        ...(result.success ? {} : { isError: true }),
      };
    } catch {
      return {
        content: [{ text: "Host tool failed", type: "text" }],
        isError: true,
      };
    }
  });

  return server;
}
