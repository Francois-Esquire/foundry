import type {
  Capability,
  HarnessPermissionRequest,
  ToolSource,
} from "@foundry/core/agents";
import type { ModelMessage, Tool } from "ai";

const TOOL_META = Symbol.for("foundry.tool-meta");

interface ToolMeta {
  capability?: (
    input: unknown,
    context: {
      agentId: string;
      messages: ModelMessage[];
      sessionId: string;
      toolCallId: string;
    }
  ) => Capability;
  source?: ToolSource;
}

export function toolPermissionMeta(
  tool: Tool | undefined,
  context: {
    agentId: string;
    input: unknown;
    sessionId: string;
    toolCallId: string;
  }
): Pick<
  HarnessPermissionRequest,
  "capability" | "resolveCapability" | "source"
> {
  if (!tool) {
    return {};
  }
  const meta = (tool as Tool & { [TOOL_META]?: ToolMeta })[TOOL_META];
  if (!meta) {
    return {};
  }
  const capabilityFn =
    typeof meta.capability === "function" ? meta.capability : undefined;
  const resolveCapability = capabilityFn
    ? (updatedInput: unknown) =>
        capabilityFn(updatedInput, {
          agentId: context.agentId,
          messages: [],
          sessionId: context.sessionId,
          toolCallId: context.toolCallId,
        })
    : undefined;
  const capability = resolveCapability?.(context.input);
  return {
    ...(capability ? { capability } : {}),
    ...(resolveCapability ? { resolveCapability } : {}),
    ...(meta.source ? { source: meta.source } : {}),
  };
}
