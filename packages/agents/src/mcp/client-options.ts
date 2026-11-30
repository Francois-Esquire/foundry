import type { MCPTransport } from "@ai-sdk/mcp";
import type { McpStdioTransportConfig } from "@foundry/core/agents";
import type { McpServerDefinition } from "./server-definition";

export interface StdioTransportHooks {
  onExit?: (code: number | null, signal: string | null) => void;
  onStderr?: (line: string) => void;
}

export type SpawnStdio = (
  config: McpStdioTransportConfig,
  hooks: StdioTransportHooks
) => MCPTransport;

export type ResolveMcpHeaders = (
  server: McpServerDefinition
) => Record<string, string> | Promise<Record<string, string>>;

interface McpElicitationRequest {
  message: string;
  requestedSchema: unknown;
  serverId: string;
}

type McpElicitationResult =
  | { action: "accept"; content: Record<string, unknown> }
  | { action: "decline" | "cancel" };

export type McpElicitationHandler = (
  request: McpElicitationRequest
) => Promise<McpElicitationResult>;

export interface McpLogMessage {
  data: unknown;
  level: string;
  logger?: string;
  serverId: string;
}

export interface McpClientOptions {
  allowPrivateHosts?: boolean;
  connectTimeoutMs?: number;
  fetch?: typeof fetch;
  maxResourceBytes?: number;
  requestTimeoutMs?: number;
  resolveHeaders?: ResolveMcpHeaders;
  retryCooldownMs?: number;
  spawnStdio?: SpawnStdio;
}
