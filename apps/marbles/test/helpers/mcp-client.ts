import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { expect } from "vitest";
import { z } from "zod";
import type { DaemonCommand, McpServerOptions } from "~/mcp/resources";
import { createMcpServer } from "~/mcp/server";
import { DaemonCommandError, type ErrorCandidate } from "~/process/contract";

export type ToolResult = z.infer<typeof CallToolResultSchema>;

export interface Connected {
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  readonly client: Client;
  close(): Promise<void>;
}

export interface ConnectMcpOptions extends Partial<McpServerOptions> {
  readonly clientCapabilities?: ConstructorParameters<typeof Client>[1];
  readonly command?: DaemonCommand;
}

export async function connectMcp(
  options: ConnectMcpOptions = {}
): Promise<Connected> {
  const { clientCapabilities, command, connect, ...rest } = options;
  const server = createMcpServer({
    connect:
      connect ??
      (() =>
        Promise.resolve({
          close: () => undefined,
          command:
            command ??
            ((method) =>
              Promise.reject(
                new DaemonCommandError(
                  "failed",
                  `unhandled daemon command "${method}" in test`
                )
              )),
        })),
    ...rest,
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "marbles-test", version: "1.0.0" },
    clientCapabilities
  );
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return {
    call: async (name, args = {}) =>
      CallToolResultSchema.parse(
        await client.callTool({ arguments: args, name })
      ),
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

export function textOf(result: ToolResult): string {
  const [block] = result.content;
  if (block?.type !== "text") {
    throw new Error("the result carried no text");
  }
  return block.text;
}

const candidateSchema = z.strictObject({
  id: z.string(),
  root: z.string(),
});

const refusal = z.strictObject({
  error: z.strictObject({
    candidates: z.array(candidateSchema).optional(),
    code: z.string(),
    hint: z.string().optional(),
    message: z.string(),
  }),
});

export function refused(result: ToolResult): {
  readonly candidates?: readonly ErrorCandidate[];
  readonly code: string;
  readonly hint?: string;
  readonly message: string;
} {
  expect(result.isError, textOf(result)).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  return refusal.parse(JSON.parse(textOf(result))).error;
}

export function structured(result: ToolResult): Record<string, unknown> {
  expect(result.isError, textOf(result)).not.toBe(true);
  expect(JSON.parse(textOf(result))).toEqual(result.structuredContent);
  return result.structuredContent ?? {};
}
