import type { SessionPart } from "../schema";
import { toolResultStatus } from "../schema";
import { isDeferredQuestionResult } from "./question";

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

export async function applyPartPolicy<P extends SessionPart>(
  part: P,
  sessionId: string,
  policy: PartPolicy | undefined
): Promise<P> {
  if (policy === undefined) {
    return part;
  }
  let current: SessionPart = part;
  if (policy.redactToolPart !== undefined) {
    if (current.type === "tool_call" || current.type === "tool_result") {
      const redacted = await policy.redactToolPart(current);
      assertPreservedPartIdentity(current, redacted, "redactToolPart");
      current = redacted;
    } else if (current.type === "tool_approval_request") {
      const redacted = await policy.redactToolPart({
        input: current.input,
        name: current.name,
        toolCallId: current.toolCallId,
        type: "tool_call",
      });
      if (
        redacted.type !== "tool_call" ||
        redacted.toolCallId !== current.toolCallId
      ) {
        throw new TypeError(
          `redactToolPart must return a "tool_call" part with matching toolCallId "${current.toolCallId}" for tool approval requests.`
        );
      }
      current = { ...current, input: redacted.input };
    }
  }
  const { maxPartBytes } = policy;
  if (maxPartBytes === undefined) {
    return current as P;
  }
  assertValidMaxPartBytes(maxPartBytes);
  const byteLength = serializedPartBytes(current);
  if (byteLength <= maxPartBytes) {
    return current as P;
  }
  if (policy.externalizePart !== undefined) {
    const externalized = await policy.externalizePart({
      byteLength,
      maxPartBytes,
      part: current,
      sessionId,
    });
    assertPreservedPartIdentity(current, externalized, "externalizePart");
    const finalBytes = serializedPartBytes(externalized);
    if (finalBytes > maxPartBytes) {
      throw new RangeError(
        `externalizePart returned a part of ${finalBytes} bytes, exceeding maxPartBytes (${maxPartBytes}).`
      );
    }
    return externalized as P;
  }
  const truncated = truncatePart(current, byteLength, maxPartBytes);
  const finalBytes = serializedPartBytes(truncated);
  if (finalBytes > maxPartBytes) {
    throw new RangeError(
      `Part of type "${current.type}" cannot fit within maxPartBytes (${maxPartBytes}); minimum serialized size is ${finalBytes} bytes.`
    );
  }
  return truncated as P;
}

function assertValidMaxPartBytes(maxPartBytes: number): void {
  if (!Number.isSafeInteger(maxPartBytes) || maxPartBytes < 64) {
    throw new RangeError(
      "maxPartBytes must be a safe integer of at least 64 bytes."
    );
  }
}

function assertPreservedPartIdentity(
  original: SessionPart,
  replacement: SessionPart,
  source: string
): void {
  if (replacement.type !== original.type) {
    throw new TypeError(
      `${source} must preserve part type "${original.type}", received "${replacement.type}".`
    );
  }
  if (
    "toolCallId" in original &&
    "toolCallId" in replacement &&
    replacement.toolCallId !== original.toolCallId
  ) {
    throw new TypeError(
      `${source} must preserve toolCallId "${original.toolCallId}".`
    );
  }
  if (
    "approvalId" in original &&
    "approvalId" in replacement &&
    replacement.approvalId !== original.approvalId
  ) {
    throw new TypeError(
      `${source} must preserve approvalId "${original.approvalId}".`
    );
  }
  if (
    original.type === "tool_result" &&
    replacement.type === "tool_result" &&
    toolResultStatus(replacement) !== toolResultStatus(original)
  ) {
    throw new TypeError(
      `${source} must preserve tool_result status "${toolResultStatus(original)}".`
    );
  }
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
        text: truncateJsonStringField(
          (candidate) => ({ text: candidate, type: part.type }),
          part.text,
          maxPartBytes
        ),
        type: part.type,
      };
    case "error":
      return {
        message: truncateJsonStringField(
          (candidate) => ({ message: candidate, type: "error" }),
          part.message,
          maxPartBytes
        ),
        type: "error",
      };
    case "tool_result": {
      let output: unknown;
      if (part.output !== undefined) {
        output = isDeferredQuestionResult(part.output)
          ? {
              deferred: true,
              originalBytes,
              outcome: "declined",
              questionId: part.output.questionId,
              reason: "",
              truncated: true,
            }
          : { originalBytes, truncated: true };
      }
      const base: Extract<SessionPart, { type: "tool_result" }> = {
        ...(part.isError === undefined ? {} : { isError: part.isError }),
        ...(output === undefined ? {} : { output }),
        ...(part.status === undefined ? {} : { status: part.status }),
        toolCallId: part.toolCallId,
        type: "tool_result",
      };
      if (part.reason === undefined) {
        return base;
      }
      const withReason: Extract<SessionPart, { type: "tool_result" }> = {
        ...base,
        reason: part.reason,
      };
      if (serializedPartBytes(withReason) <= maxPartBytes) {
        return withReason;
      }
      if (serializedPartBytes({ ...base, reason: "" }) > maxPartBytes) {
        return base;
      }
      return {
        ...base,
        reason: truncateJsonStringField(
          (candidate) => ({ ...base, reason: candidate }),
          part.reason,
          maxPartBytes
        ),
      };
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

function truncateJsonStringField(
  build: (candidate: string) => SessionPart,
  text: string,
  maxPartBytes: number
): string {
  const fits = (candidate: string) =>
    serializedPartBytes(build(candidate)) <= maxPartBytes;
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
