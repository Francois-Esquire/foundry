import type { ModelMessage, Tool, ToolSet } from "ai";
import type { Capability, ToolSource } from "./capability";
import type { HarnessPermissionRequest } from "./permission";
import { isReferenceable, REFERENCE } from "./reference";
import type { ToolEffectLocation } from "./session-part";

export interface AgentIdentity {
  agentGeneration?: number;
  agentId: string;
  sessionId: string;
}

export interface AgentInvocationContext extends AgentIdentity {
  experimentalContext?: unknown;
  messages: ModelMessage[];
  toolCallId: string;
}

export interface ToolMeta {
  capability?: (input: unknown, context: AgentInvocationContext) => Capability;
  effectLocation?: ToolEffectLocation;
  source?: ToolSource;
}

export const TOOL_META: unique symbol = Symbol.for("foundry.tool-meta");
type TaggedTool = Tool & { [TOOL_META]?: ToolMeta };

export const metaOf = (tool: Tool): ToolMeta =>
  (tool as TaggedTool)[TOOL_META] ?? {};

export function tagTool(tool: Tool, meta: ToolMeta): Tool {
  const tagged: TaggedTool = {
    ...tool,
    [TOOL_META]: { ...metaOf(tool), ...meta },
  };
  const reference = Object.getOwnPropertyDescriptor(tool, REFERENCE);
  if (reference !== undefined) {
    Object.defineProperty(tagged, REFERENCE, reference);
  } else if (isReferenceable(tool)) {
    Object.defineProperty(tagged, REFERENCE, {
      configurable: true,
      enumerable: false,
      value: tool[REFERENCE].bind(tool),
    });
  }
  return tagged;
}

export function tagTools(tools: ToolSet, source: ToolSource): ToolSet {
  const out: ToolSet = {};
  for (const [name, tool] of Object.entries(tools)) {
    out[name] = metaOf(tool).source ? tool : tagTool(tool, { source });
  }
  return out;
}

export function toolPermissionMeta(
  tool: Tool | undefined,
  context: AgentIdentity & {
    experimentalContext?: unknown;
    input: unknown;
    messages?: ModelMessage[];
    toolCallId: string;
  }
): Pick<
  HarnessPermissionRequest,
  "capability" | "resolveCapability" | "source"
> {
  if (!tool) {
    return {};
  }
  const meta = metaOf(tool);
  const capabilityFn =
    typeof meta.capability === "function" ? meta.capability : undefined;
  const resolveCapability = capabilityFn
    ? (updatedInput: unknown) =>
        capabilityFn(updatedInput, {
          ...(context.agentGeneration === undefined
            ? {}
            : { agentGeneration: context.agentGeneration }),
          agentId: context.agentId,
          ...(context.experimentalContext === undefined
            ? {}
            : { experimentalContext: context.experimentalContext }),
          messages: context.messages ?? [],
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
