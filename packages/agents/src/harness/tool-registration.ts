import type { AccessRequest } from "@foundry/authorization";
import {
  type AgentIdentity,
  type AgentInvocationContext,
  type Capability,
  metaOf,
  type ToolEffectLocation,
  type ToolSource,
} from "@foundry/core/agents";
import type { JsonValue } from "@foundry/lib/json";
import type { Tool, ToolSet } from "ai";
import { capabilityToAccessRequest } from "../authorization/authorization";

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

export function deriveInvocationId(
  { agentGeneration, agentId, sessionId }: AgentIdentity,
  toolCallId: string
): string {
  return agentGeneration === undefined
    ? `${agentId}:${sessionId}:${toolCallId}`
    : `${agentId}@${agentGeneration}:${sessionId}:${toolCallId}`;
}

export function registerToolCall<TInput>(
  args: Omit<RegisteredToolCall<TInput>, "invocationId">
): RegisteredToolCall<TInput> {
  return {
    ...args,
    invocationId: deriveInvocationId(args, args.toolCallId),
  };
}

export interface ToolAccessRequestArgs extends AgentIdentity {
  readonly authoritySessionId?: string;
  readonly capability: Capability;
  readonly input: unknown;
  readonly principalAttributes?: Readonly<Record<string, JsonValue>>;
  readonly tool: { readonly name: string; readonly source: ToolSource };
  readonly toolCallId: string;
}

export function toolAccessRequest(args: ToolAccessRequestArgs): AccessRequest {
  return authorityAccessRequest(args, args);
}

export function authorityAccessRequest(
  authority: {
    readonly agentGeneration?: number;
    readonly agentId: string;
    readonly authoritySessionId?: string;
    readonly principalAttributes?: Readonly<Record<string, JsonValue>>;
  },
  call: {
    readonly capability: Capability;
    readonly input: unknown;
    readonly sessionId: string;
    readonly toolCallId: string;
  }
): AccessRequest {
  return capabilityToAccessRequest({
    agentGeneration: authority.agentGeneration,
    agentId: authority.agentId,
    capability: call.capability,
    input: call.input,
    invocationId: deriveInvocationId(
      {
        agentGeneration: authority.agentGeneration,
        agentId: authority.agentId,
        sessionId: call.sessionId,
      },
      call.toolCallId
    ),
    ...(authority.principalAttributes === undefined
      ? {}
      : { principalAttributes: authority.principalAttributes }),
    sessionId: authority.authoritySessionId ?? call.sessionId,
  });
}
