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
  if (policy.redactToolPart !== undefined) {
    if (current.type === "tool_call" || current.type === "tool_result") {
      current = await policy.redactToolPart(current);
    } else if (current.type === "tool_approval_request") {
      const redacted = await policy.redactToolPart({
        input: current.input,
        name: current.name,
        toolCallId: current.toolCallId,
        type: "tool_call",
      });
      if (redacted.type === "tool_call") {
        current = { ...current, input: redacted.input };
      }
    }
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
    const externalized = await policy.externalizePart({
      byteLength,
      maxPartBytes,
      part: current,
      sessionId,
    });
    const finalBytes = serializedPartBytes(externalized);
    if (finalBytes > maxPartBytes) {
      throw new RangeError(
        `externalizePart returned a part of ${finalBytes} bytes, exceeding maxPartBytes (${maxPartBytes}).`
      );
    }
    return externalized;
  }
  const truncated = truncatePart(current, byteLength, maxPartBytes);
  const finalBytes = serializedPartBytes(truncated);
  if (finalBytes > maxPartBytes) {
    throw new RangeError(
      `Part of type "${current.type}" cannot fit within maxPartBytes (${maxPartBytes}); minimum serialized size is ${finalBytes} bytes.`
    );
  }
  return truncated;
}

function truncatePart(
  part: SessionPart,
  originalBytes: number,
  maxPartBytes: number
): SessionPart {
  switch (part.type) {
    case "text":
    case "reasoning":
      return {
        text: truncateJsonText(part.type, part.text, maxPartBytes),
        type: part.type,
      };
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
    case "tool_approval_request": {
      const compact: Extract<SessionPart, { type: "tool_approval_request" }> = {
        ...part,
        input: { originalBytes, truncated: true },
      };
      return compact;
    }
    default:
      return part;
  }
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd8_00 && code <= 0xdb_ff;
}

function truncateJsonText(
  type: "text" | "reasoning",
  text: string,
  maxPartBytes: number
): string {
  const fits = (candidate: string) =>
    serializedPartBytes({ text: candidate, type }) <= maxPartBytes;
  if (!fits(TRUNCATED_SUFFIX)) {
    let low = 0;
    let high = TRUNCATED_SUFFIX.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (fits(TRUNCATED_SUFFIX.slice(0, mid))) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    return TRUNCATED_SUFFIX.slice(0, low);
  }
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(`${text.slice(0, mid)}${TRUNCATED_SUFFIX}`)) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  if (low > 0 && isHighSurrogate(text.charCodeAt(low - 1))) {
    low -= 1;
  }
  return `${text.slice(0, low)}${TRUNCATED_SUFFIX}`;
}
