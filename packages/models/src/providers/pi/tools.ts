import { asSchema } from "ai";
import { executeAuthorizedTool } from "../harness/tool-exec";
import type { DriverRun, ReportTool } from "../harness/tool-report";

const TOOL_NAME = /^[a-zA-Z0-9_.-]+$/;

export interface PiToolDefinition {
  description: string;
  name: string;
  parameters: unknown;
}

export async function piTools(run: DriverRun): Promise<PiToolDefinition[]> {
  const definitions: PiToolDefinition[] = [];
  for (const [name, tool] of Object.entries(run.tools ?? {})) {
    if (!TOOL_NAME.test(name)) {
      throw new Error("Pi host tool names cannot contain selection patterns.");
    }
    if (!tool.execute) {
      throw new Error(`Pi host tool ${name} requires an execute function.`);
    }
    definitions.push({
      description:
        typeof tool.description === "string" ? tool.description : name,
      name,
      parameters: await asSchema(tool.inputSchema).jsonSchema,
    });
  }
  return definitions;
}

export async function executePiTool(
  run: DriverRun,
  report: ReportTool,
  request: { input: unknown; toolCallId: string; toolName: string },
  agentId = "",
  onDeferredInterrupt?: (message: string) => void | Promise<void>
): Promise<{ success: boolean; text: string }> {
  const result = await executeAuthorizedTool({
    agentId,
    input: request.input,
    onDeferredInterrupt,
    report,
    run,
    streamingUnsupportedMessage:
      "Streaming host tools are not supported by Pi.",
    toolCallId: request.toolCallId,
    toolName: request.toolName,
  });
  return { success: result.success, text: result.text };
}

export function piExtension(
  tools: PiToolDefinition[],
  provider: string,
  instructions?: string,
  nativeTools: readonly string[] = []
): string {
  return `export default function(pi) {
    const key = process.env.FOUNDRY_PI_API_KEY;
    delete process.env.FOUNDRY_PI_API_KEY;
    if (key) pi.registerProvider(${JSON.stringify(provider)}, { apiKey: key });
    ${instructions ? `pi.on("before_agent_start", () => ({ systemPrompt: ${JSON.stringify(instructions)} }));` : ""}
    const host = new Set(${JSON.stringify(tools.map((tool) => tool.name))});
    const native = new Set(${JSON.stringify(nativeTools)});
    pi.on("tool_call", async (event, ctx) => {
      if (host.has(event.toolName)) return;
      if (!native.has(event.toolName)) return { block: true, reason: "Unknown Pi tool" };
      const value = await ctx.ui.input("foundry.permission", JSON.stringify({ toolName: event.toolName, toolCallId: event.toolCallId, input: event.input }), { signal: ctx.signal });
      if (value === undefined) return { block: true, reason: "Host permission canceled" };
      const result = JSON.parse(value);
      if (!result.success) return { block: true, reason: result.text };
    });
    for (const tool of ${JSON.stringify(tools)}) {
      pi.registerTool({ ...tool, label: tool.name,
        async execute(toolCallId, input, signal, _update, ctx) {
          const value = await ctx.ui.input("foundry.execute", JSON.stringify({ toolName: tool.name, toolCallId, input }), { signal });
          if (value === undefined) throw new Error("Host tool canceled");
          const result = JSON.parse(value);
          if (!result.success) throw new Error(result.text);
          return { content: [{ type: "text", text: result.text }], details: undefined };
        }
      });
    }
  }\n`;
}
