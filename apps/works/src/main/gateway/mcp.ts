import { z } from "zod";
import {
  MCP_LIMITS,
  type McpCallToolPolicy,
  type McpListToolsPolicy,
  type McpReadResourcePolicy,
  type ModuleMcpHub,
} from "~/main/ecosystem/mcp-hub";
import {
  constrained,
  defineUnary,
  described,
  fields,
  object,
  optional,
  portable,
  required,
  text,
  type WorksCapability,
} from "~/main/gateway/provider-kit";

export const MCP_CAPABILITIES = Object.freeze({
  callTool: "works.mcp.tools.call",
  listTools: "works.mcp.tools.list",
  readResource: "works.mcp.resources.read",
});

const serverListSchema = z
  .array(z.string().trim().min(1).max(120))
  .min(1)
  .max(MCP_LIMITS.maxServers);

const toolListSchema = z
  .array(z.string().trim().min(1).max(200))
  .min(1)
  .max(MCP_LIMITS.maxTools);

const listToolsConstraintsSchema = z.strictObject({
  servers: serverListSchema,
  tools: toolListSchema.optional(),
});

const callToolConstraintsSchema = z.strictObject({
  servers: serverListSchema,
  tools: toolListSchema,
});

const readResourceConstraintsSchema = z.strictObject({
  servers: serverListSchema,
  uriPrefixes: z
    .array(z.string().trim().min(1).max(256))
    .max(MCP_LIMITS.maxUriPrefixes)
    .optional(),
});

function parseListToolsPolicy(raw: unknown): McpListToolsPolicy {
  const parsed = listToolsConstraintsSchema.parse(raw);
  return {
    servers: [...new Set(parsed.servers)].sort(),
    tools: parsed.tools ? [...new Set(parsed.tools)].sort() : [],
  };
}

function parseCallToolPolicy(raw: unknown): McpCallToolPolicy {
  const parsed = callToolConstraintsSchema.parse(raw);
  return {
    servers: [...new Set(parsed.servers)].sort(),
    tools: [...new Set(parsed.tools)].sort(),
  };
}

function parseReadResourcePolicy(raw: unknown): McpReadResourcePolicy {
  const parsed = readResourceConstraintsSchema.parse(raw);
  return {
    servers: [...new Set(parsed.servers)].sort(),
    uriPrefixes: parsed.uriPrefixes
      ? [...new Set(parsed.uriPrefixes)].sort()
      : [],
  };
}

function listToolsCapability(hub: ModuleMcpHub): WorksCapability {
  const capability = MCP_CAPABILITIES.listTools;
  return defineUnary({
    capability,
    documentation:
      "List MCP tools exposed by host-registered MCP servers allowed by this Module's grant.",
    input: fields({
      server: optional(
        z.string().trim().min(1).max(120),
        text("Optional MCP server id filter.")
      ),
    }),
    invoke: async (input, context, policy) => ({
      tools: await hub.listTools(policy.value, input.server, context.signal),
    }),
    output: object(
      {
        tools: portable({
          description: "Allowlisted MCP tools available to this Module.",
          items: object(
            {
              description: text("Tool description."),
              inputSchema: described("JSON schema describing tool arguments."),
              name: text("Tool name."),
              server: text("MCP server id."),
            },
            ["name", "server"]
          ),
          type: "array",
        }),
      },
      ["tools"]
    ),
    policy: constrained(capability, parseListToolsPolicy),
  });
}

function callToolCapability(hub: ModuleMcpHub): WorksCapability {
  const capability = MCP_CAPABILITIES.callTool;
  return defineUnary({
    capability,
    documentation:
      "Invoke an allowlisted tool on a host-managed MCP server; server credentials remain in the host.",
    input: fields({
      arguments: optional(
        z.unknown(),
        described("JSON arguments forwarded to the MCP tool.")
      ),
      server: required(
        z.string().trim().min(1).max(120),
        text("Approved host MCP server id.")
      ),
      tool: required(
        z.string().trim().min(1).max(160),
        text("Approved MCP tool name.")
      ),
    }),
    invoke: async (input, context, policy) => {
      const result = await hub.callTool(
        context.principal,
        {
          arguments: input.arguments ?? {},
          server: input.server,
          tool: input.tool,
        },
        policy.value,
        context.signal
      );
      return {
        content: result.content,
        isError: result.isError ?? false,
      };
    },
    output: object(
      {
        content: described("Tool result payload."),
        isError: portable({
          description: "Whether the MCP tool reported an execution error.",
          type: "boolean",
        }),
      },
      ["content", "isError"]
    ),
    policy: constrained(capability, parseCallToolPolicy),
  });
}

function readResourceCapability(hub: ModuleMcpHub): WorksCapability {
  const capability = MCP_CAPABILITIES.readResource;
  return defineUnary({
    capability,
    documentation:
      "Read a bounded text resource from an allowlisted host MCP server.",
    input: fields({
      server: required(
        z.string().trim().min(1).max(120),
        text("Approved host MCP server id.")
      ),
      uri: required(
        z.string().trim().min(1).max(512),
        text("Resource URI allowed by this Module's grant.")
      ),
    }),
    invoke: (input, context, policy) =>
      hub.readResource(context.principal, input, policy.value, context.signal),
    output: object(
      {
        mimeType: text("Optional MIME type."),
        text: text("Resource text content."),
        uri: text("Resolved resource URI."),
      },
      ["text", "uri"]
    ),
    policy: constrained(capability, parseReadResourcePolicy),
  });
}

export function mcpCapabilities(hub: ModuleMcpHub): readonly WorksCapability[] {
  return [
    listToolsCapability(hub),
    callToolCapability(hub),
    readResourceCapability(hub),
  ];
}
