import type {
  LanguageModelV4,
  LanguageModelV4Content,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { isPolicyDenial } from "@foundry/core/agents";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Tool, ToolSet } from "ai";
import { asSchema, wrapLanguageModel } from "ai";
import type {
  ClaudeCodeSettings,
  McpSdkServerConfigWithInstance,
} from "ai-sdk-provider-claude-code";

const TOOL_SERVER = "foundry";
const TOOL_SERVER_TOOLS = `mcp__${TOOL_SERVER}`;
export const TOOL_SERVER_PREFIX = `${TOOL_SERVER_TOOLS}__`;
const TOOL_USE_META = "claudecode/toolUseId";

type HostTool = Tool & { execute: NonNullable<Tool["execute"]> };

function runnable(tools: ToolSet, name: string): HostTool | undefined {
  const tool = Object.hasOwn(tools, name) ? tools[name] : undefined;
  return typeof tool?.execute === "function" ? (tool as HostTool) : undefined;
}

async function needsApproval(
  tool: Tool,
  input: unknown,
  toolCallId: string
): Promise<boolean> {
  const { needsApproval: rule } = tool;
  if (typeof rule === "function") {
    return await rule(input, { context: {}, messages: [], toolCallId });
  }
  return rule === true;
}

function failed(text: string): CallToolResult {
  return { content: [{ text, type: "text" }], isError: true };
}

async function settled(output: unknown): Promise<unknown> {
  if (
    output !== null &&
    typeof output === "object" &&
    Symbol.asyncIterator in output
  ) {
    let last: unknown;
    for await (const chunk of output as AsyncIterable<unknown>) {
      last = chunk;
    }
    return last;
  }
  return await output;
}

function answered(name: string, output: unknown): CallToolResult {
  if (typeof output === "string") {
    return { content: [{ text: output, type: "text" }] };
  }
  try {
    return {
      content: [{ text: JSON.stringify(output) ?? "undefined", type: "text" }],
    };
  } catch (error) {
    return failed(
      `Tool "${name}" ran but its result could not be serialized to JSON: ${messageOf(error)}`
    );
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function called(
  tools: () => ToolSet,
  name: string,
  given: Record<string, unknown>,
  toolCallId: string,
  signal: AbortSignal
): Promise<CallToolResult> {
  const tool = runnable(tools(), name);
  if (!tool) {
    return failed(`No tool named "${name}".`);
  }
  try {
    const checked = (await asSchema(tool.inputSchema).validate?.(given)) ?? {
      success: true as const,
      value: given,
    };
    if (!checked.success) {
      return failed(checked.error.message);
    }
    if (await needsApproval(tool, checked.value, toolCallId)) {
      return failed(
        `Tool "${name}" needs approval, and no one can approve it in this Claude Code session.`
      );
    }
    const output = await settled(
      tool.execute(checked.value, {
        abortSignal: signal,
        context: {},
        messages: [],
        toolCallId,
      })
    );
    return isPolicyDenial(output)
      ? failed(`Tool "${name}" was refused: ${output.reason}`)
      : answered(name, output);
  } catch (error) {
    return failed(messageOf(error));
  }
}

function listed(offered: ToolSet) {
  return Promise.all(
    Object.keys(offered).flatMap((name) => {
      const tool = runnable(offered, name);
      return tool ? [described(name, tool)] : [];
    })
  );
}

async function described(name: string, tool: HostTool) {
  return {
    description: typeof tool.description === "string" ? tool.description : "",
    inputSchema: (await asSchema(tool.inputSchema).jsonSchema) as {
      type: "object";
    },
    name,
  };
}

export async function toolServer(
  tools: () => ToolSet
): Promise<McpSdkServerConfigWithInstance> {
  const [{ McpServer }, { CallToolRequestSchema, ListToolsRequestSchema }] =
    await Promise.all([
      import("@modelcontextprotocol/sdk/server/mcp.js"),
      import("@modelcontextprotocol/sdk/types.js"),
    ]);
  const instance = new McpServer(
    { name: TOOL_SERVER, version: "1.0.0" },
    { capabilities: { tools: {} } }
  );
  instance.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: await listed(tools()),
  }));
  instance.server.setRequestHandler(CallToolRequestSchema, (request, extra) => {
    const useId = request.params._meta?.[TOOL_USE_META];
    return called(
      tools,
      request.params.name,
      request.params.arguments ?? {},
      typeof useId === "string" ? useId : crypto.randomUUID(),
      extra.signal
    );
  });
  return { instance, name: TOOL_SERVER, type: "sdk" };
}

export function withToolServer(
  configured: ClaudeCodeSettings | undefined,
  server: McpSdkServerConfigWithInstance
): Pick<ClaudeCodeSettings, "allowedTools" | "mcpServers"> {
  return {
    allowedTools: [...(configured?.allowedTools ?? []), TOOL_SERVER_TOOLS],
    mcpServers: { ...configured?.mcpServers, [TOOL_SERVER]: server },
  };
}

export function assertToolServerFree(
  configured: ClaudeCodeSettings | undefined
): void {
  const overrides = configured?.sdkOptions;
  if (
    (configured?.mcpServers &&
      Object.hasOwn(configured.mcpServers, TOOL_SERVER)) ||
    overrides?.mcpServers !== undefined ||
    overrides?.allowedTools !== undefined
  ) {
    throw new Error(
      `Claude Code settings already define MCP server "${TOOL_SERVER}" or replace mcpServers or allowedTools through sdkOptions, which would drop the session's tools`
    );
  }
}

async function hostName(
  tools: ToolSet,
  name: string,
  input: string,
  toolCallId: string
): Promise<string | undefined> {
  if (!name.startsWith(TOOL_SERVER_PREFIX)) {
    return undefined;
  }
  const local = name.slice(TOOL_SERVER_PREFIX.length);
  const tool = runnable(tools, local);
  if (!tool) {
    return undefined;
  }
  try {
    const asked = await needsApproval(
      tool,
      input.trim() === "" ? {} : JSON.parse(input),
      toolCallId
    );
    return asked ? undefined : local;
  } catch {
    return undefined;
  }
}

function hostNames(tools: () => ToolSet) {
  const renamed = new Map<string, string>();
  return async <
    Part extends LanguageModelV4StreamPart | LanguageModelV4Content,
  >(
    part: Part
  ): Promise<Part> => {
    if (part.type === "tool-call") {
      const name = await hostName(
        tools(),
        part.toolName,
        part.input,
        part.toolCallId
      );
      if (name === undefined) {
        return part;
      }
      renamed.set(part.toolCallId, name);
      return { ...part, toolName: name };
    }
    if (part.type === "tool-result") {
      const name = renamed.get(part.toolCallId);
      return name === undefined ? part : { ...part, toolName: name };
    }
    return part;
  };
}

export function withHostToolNames(
  model: LanguageModelV4,
  tools: () => ToolSet
): LanguageModelV4 {
  return wrapLanguageModel({
    middleware: {
      specificationVersion: "v4",
      async wrapGenerate({ doGenerate }) {
        const result = await doGenerate();
        const rename = hostNames(tools);
        const content: LanguageModelV4Content[] = [];
        for (const part of result.content) {
          content.push(await rename(part));
        }
        return { ...result, content };
      },
      async wrapStream({ doStream }) {
        const result = await doStream();
        const rename = hostNames(tools);
        return {
          ...result,
          stream: result.stream.pipeThrough(
            new TransformStream<
              LanguageModelV4StreamPart,
              LanguageModelV4StreamPart
            >({
              async transform(part, controller) {
                controller.enqueue(await rename(part));
              },
            })
          ),
        };
      },
    },
    model,
  });
}
