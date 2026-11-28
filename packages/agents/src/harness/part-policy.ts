import type { SessionPart } from "../schema";

export type ToolSessionPart = Extract<
  SessionPart,
  { type: "tool_call" | "tool_result" }
>;

export interface ExternalizePartContext {
  readonly byteLength: number;
  readonly maxPartBytes: number;
  readonly part: SessionPart;
  readonly sessionId: string;
}

export interface PartPolicy {
  readonly externalizePart?: (
    context: ExternalizePartContext
  ) => SessionPart | Promise<SessionPart>;
  readonly maxPartBytes?: number;
  readonly redactToolPart?: (
    part: ToolSessionPart
  ) => ToolSessionPart | Promise<ToolSessionPart>;
}

const ENCODER = new TextEncoder();
const TRUNCATED_SUFFIX = "...[truncated]";

export function compactPartPolicy(policy: PartPolicy): PartPolicy | undefined {
  if (
    policy.externalizePart === undefined &&
    policy.maxPartBytes === undefined &&
    policy.redactToolPart === undefined
  ) {
    return undefined;
  }
  return {
    ...(policy.externalizePart === undefined
      ? {}
      : { externalizePart: policy.externalizePart }),
    ...(policy.maxPartBytes === undefined
      ? {}
      : { maxPartBytes: policy.maxPartBytes }),
    ...(policy.redactToolPart === undefined
      ? {}
      : { redactToolPart: policy.redactToolPart }),
  };
}

export function mergePartPolicy(
  base: PartPolicy | undefined,
  override: PartPolicy
): PartPolicy | undefined {
  return compactPartPolicy({
    externalizePart: override.externalizePart ?? base?.externalizePart,
    maxPartBytes: override.maxPartBytes ?? base?.maxPartBytes,
    redactToolPart: override.redactToolPart ?? base?.redactToolPart,
  });
}

export function resolveTurnDeadline(
  clock: () => number,
  deadlineMs: number | undefined,
  turnBudgetMs: number | undefined
): number | undefined {
  const fromBudget =
    turnBudgetMs === undefined ? undefined : clock() + turnBudgetMs;
  if (deadlineMs === undefined) {
    return fromBudget;
  }
  if (fromBudget === undefined) {
    return deadlineMs;
  }
  return Math.min(deadlineMs, fromBudget);
}

function utf8ByteLength(text: string): number {
  return ENCODER.encode(text).byteLength;
}

function serializedPartBytes(part: SessionPart): number {
  return utf8ByteLength(JSON.stringify(part));
}

export async function applyPartPolicy(
  part: SessionPart,
  sessionId: string,
  policy: PartPolicy | undefined
): Promise<SessionPart> {
  if (policy === undefined) {
    return part;
  }
  let current: SessionPart = part;
  if (
    policy.redactToolPart !== undefined &&
    (current.type === "tool_call" || current.type === "tool_result")
  ) {
    current = await policy.redactToolPart(current);
  }
  const { maxPartBytes } = policy;
  if (maxPartBytes === undefined) {
    return current;
  }
  if (!Number.isSafeInteger(maxPartBytes) || maxPartBytes < 64) {
    throw new RangeError(
      "maxPartBytes must be a safe integer of at least 64 bytes."
    );
  }
  const byteLength = serializedPartBytes(current);
  if (byteLength <= maxPartBytes) {
    return current;
  }
  if (policy.externalizePart !== undefined) {
    return await policy.externalizePart({
      byteLength,
      maxPartBytes,
      part: current,
      sessionId,
    });
  }
  return truncatePart(current, byteLength, maxPartBytes);
}

function truncatePart(
  part: SessionPart,
  originalBytes: number,
  maxPartBytes: number
): SessionPart {
  switch (part.type) {
    case "text":
    case "reasoning": {
      const overhead = serializedPartBytes({ text: "", type: part.type });
      const budget = Math.max(0, maxPartBytes - overhead);
      return {
        text: truncateUtf8(part.text, budget),
        type: part.type,
      };
    }
    case "tool_result": {
      const compact: Extract<SessionPart, { type: "tool_result" }> = {
        ...(part.isError === undefined ? {} : { isError: part.isError }),
        output: { originalBytes, truncated: true },
        toolCallId: part.toolCallId,
        type: "tool_result",
      };
      return compact;
    }
    case "tool_call": {
      const compact: Extract<SessionPart, { type: "tool_call" }> = {
        input: { originalBytes, truncated: true },
        name: part.name,
        ...(part.provenance === undefined
          ? {}
          : { provenance: part.provenance }),
        toolCallId: part.toolCallId,
        type: "tool_call",
      };
      return compact;
    }
    default:
      return part;
  }
}

function truncateUtf8(text: string, maxBytes: number): string {
  const suffixBytes = utf8ByteLength(TRUNCATED_SUFFIX);
  if (maxBytes <= suffixBytes) {
    return TRUNCATED_SUFFIX.slice(0, maxBytes);
  }
  const limit = maxBytes - suffixBytes;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (utf8ByteLength(text.slice(0, mid)) <= limit) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  // Avoid splitting a UTF-16 surrogate pair
  if (
    low > 0 &&
    text.charCodeAt(low - 1) >= 0xd8_00 &&
    text.charCodeAt(low - 1) <= 0xdb_ff
  ) {
    low -= 1;
  }
  return `${text.slice(0, low)}${TRUNCATED_SUFFIX}`;
}
