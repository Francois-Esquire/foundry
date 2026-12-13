import {
  type AgentIdentity,
  type AgentInvocationContext,
  type Capability,
  metaOf,
  type ToolEffectLocation,
  type ToolSource,
} from "@foundry/core/agents";
import type { Tool, ToolSet } from "ai";

export type {
  AgentIdentity,
  AgentInvocationContext,
  ToolEffectLocation,
  ToolMeta,
} from "@foundry/core/agents";
// biome-ignore lint/performance/noBarrelFile: Preserves @foundry/agents/harness tool registration exports.
export { metaOf, TOOL_META, tagTool, tagTools } from "@foundry/core/agents";

export interface HarnessToolRegistration {
  capability: (input: unknown, context: AgentInvocationContext) => Capability;
  effectLocation?: ToolEffectLocation;
  name: string;
  source: ToolSource;
  tool: Tool;
}

export function registrationsOf(
  tools: ToolSet | undefined,
  fallbackSource: ToolSource
): HarnessToolRegistration[] {
  if (!tools) {
    return [];
  }
  return Object.entries(tools).map(([name, tool]): HarnessToolRegistration => {
    const meta = metaOf(tool);
    const source = meta.source ?? fallbackSource;
    return {
      capability:
        meta.capability ??
        ((): Capability => ({ kind: "tool.call", source, tool: name })),
      effectLocation: meta.effectLocation,
      name,
      source,
      tool,
    };
  });
}

export interface RegisteredToolCall<TInput = unknown> extends AgentIdentity {
  capability: Capability;
  effectLocation: ToolEffectLocation;
  input: TInput;
  invocationId: string;
  source: ToolSource;
  toolCallId: string;
  toolName: string;
}
