const TOOL_DENIAL = Symbol("foundry.agents.tool-denial");

export interface ToolDenial {
  readonly approved: false;
  readonly reason: string;
}

export interface DenialLog {
  record(toolCallId: string, reason: string): void;
  take(toolCallId: string): string | undefined;
}

export function createToolDenial(reason: string): ToolDenial {
  return Object.defineProperty(
    { approved: false as const, reason },
    TOOL_DENIAL,
    {
      enumerable: false,
      value: true,
    }
  );
}

export function readToolDenialReason(value: unknown): string | undefined {
  if (
    typeof value === "object" &&
    value !== null &&
    (value as Record<PropertyKey, unknown>)[TOOL_DENIAL] === true &&
    typeof (value as { reason?: unknown }).reason === "string"
  ) {
    return (value as { reason: string }).reason;
  }
  return undefined;
}

export function createDenialLog(): DenialLog {
  const reasons = new Map<string, string>();
  return {
    record: (id, reason) => {
      reasons.set(id, reason);
    },
    take: (id) => {
      const reason = reasons.get(id);
      reasons.delete(id);
      return reason;
    },
  };
}
