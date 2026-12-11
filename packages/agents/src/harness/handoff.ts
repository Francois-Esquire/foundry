import {
  type SessionMessage,
  type SessionPart,
  toolResultStatus,
} from "../schema";
import type { SessionInput } from "../session/events";
import { redactSecrets } from "./redact";

export const DEFAULT_HANDOFF_MAX_BYTES = 32_768;

const TOOL_SUMMARY_MAX_BYTES = 240;
const MIN_PART_SOURCE_SCAN_CHARS = 4096;
const OVERSIZED_TEXT_PLACEHOLDER = "[omitted oversized text part]";
const OVERSIZED_VALUE_PLACEHOLDER = "[omitted oversized value]";
const FULL_HEADER =
  "Continue this existing conversation. Prior transcript:\n<transcript>";
const DELTA_HEADER = "Conversation updates since your last turn:\n<transcript>";
const FOOTER = "</transcript>\n\nCurrent user message:";
const TRUNCATION_MARKER = "[Earlier turns omitted to fit handoff byte budget]";
const ELLIPSIS = "...";
const SUMMARY_BUDGET_RATIO = 0.6;
const WHITESPACE_PATTERN = /\s+/g;
const CLOSING_TRANSCRIPT_TAG = /<\/transcript>/gi;

const encoder = new TextEncoder();

export interface HarnessHandoffOptions {
  readonly afterMessageId?: string;
  readonly maxBytes?: number;
}

function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd8_00 && codeUnit <= 0xdb_ff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc_00 && codeUnit <= 0xdf_ff;
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || text.length === 0) {
    return "";
  }
  if (utf8Bytes(text) <= maxBytes) {
    return text;
  }
  let low = 0;
  let high = text.length;
  while (low < high) {
    let mid = Math.ceil((low + high) / 2);
    if (isLowSurrogate(text.charCodeAt(mid))) {
      if (mid - 1 > low) {
        mid -= 1;
      } else if (mid + 1 <= high) {
        mid += 1;
      } else {
        break;
      }
    }
    if (utf8Bytes(text.slice(0, mid)) <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  if (
    low > 0 &&
    low < text.length &&
    isHighSurrogate(text.charCodeAt(low - 1)) &&
    isLowSurrogate(text.charCodeAt(low))
  ) {
    low -= 1;
  }
  return text.slice(0, low);
}

function truncateUtf8WithEllipsis(text: string, maxBytes: number): string {
  if (maxBytes <= 0) {
    return "";
  }
  if (utf8Bytes(text) <= maxBytes) {
    return text;
  }
  const ellipsisBytes = utf8Bytes(ELLIPSIS);
  if (maxBytes <= ellipsisBytes) {
    return truncateUtf8(text, maxBytes);
  }
  return `${truncateUtf8(text, maxBytes - ellipsisBytes)}${ELLIPSIS}`;
}

function collapseWhitespace(text: string): string {
  return text.replace(WHITESPACE_PATTERN, " ").trim();
}

function escapeTranscriptFence(text: string): string {
  return text.replace(CLOSING_TRANSCRIPT_TAG, "<\\/transcript>");
}

function maxSourceScanChars(maxBytes: number): number {
  return Math.max(maxBytes * 2, MIN_PART_SOURCE_SCAN_CHARS);
}

function compactValue(
  value: unknown,
  maxScanChars: number
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    if (value.length > maxScanChars) {
      return OVERSIZED_VALUE_PLACEHOLDER;
    }
    const collapsed = collapseWhitespace(value);
    if (collapsed.length === 0) {
      return undefined;
    }
    return truncateUtf8WithEllipsis(
      escapeTranscriptFence(redactSecrets(collapsed)),
      TOOL_SUMMARY_MAX_BYTES
    );
  }
  let raw: string;
  try {
    raw = JSON.stringify(value) ?? String(value);
  } catch {
    raw = String(value);
  }
  if (raw.length > maxScanChars) {
    return OVERSIZED_VALUE_PLACEHOLDER;
  }
  const collapsed = collapseWhitespace(raw);
  if (collapsed.length === 0) {
    return undefined;
  }
  return truncateUtf8WithEllipsis(
    escapeTranscriptFence(redactSecrets(collapsed)),
    TOOL_SUMMARY_MAX_BYTES
  );
}

function renderToolResultPart(
  part: Extract<SessionPart, { type: "tool_result" }>,
  toolNames: ReadonlyMap<string, string>,
  maxScanChars: number
): string {
  const label = toolNames.get(part.toolCallId) ?? part.toolCallId;
  const status = toolResultStatus(part);
  const reason =
    part.reason === undefined
      ? undefined
      : compactValue(part.reason, maxScanChars);
  if (status === "denied") {
    return reason === undefined
      ? `[tool_result ${label} status=denied]`
      : `[tool_result ${label} status=denied reason=${reason}]`;
  }
  const output = compactValue(part.output, maxScanChars);
  const detail = reason ?? output;
  return detail === undefined
    ? `[tool_result ${label} status=${status}]`
    : `[tool_result ${label} status=${status}: ${detail}]`;
}

function renderPart(
  part: SessionPart,
  toolNames: ReadonlyMap<string, string>,
  maxScanChars: number
): string | undefined {
  switch (part.type) {
    case "text": {
      if (part.text.length > maxScanChars) {
        return OVERSIZED_TEXT_PLACEHOLDER;
      }
      const trimmed = part.text.trim();
      return trimmed.length > 0 ? redactSecrets(trimmed) : undefined;
    }
    case "image":
      return part.mediaType ? `[image (${part.mediaType})]` : "[image]";
    case "error": {
      if (part.message.length > maxScanChars) {
        return `[error: ${OVERSIZED_VALUE_PLACEHOLDER}]`;
      }
      const message = redactSecrets(collapseWhitespace(part.message));
      return message.length > 0 ? `[error: ${message}]` : undefined;
    }
    case "tool_call": {
      const args = compactValue(part.input, maxScanChars);
      return args === undefined
        ? `[tool_call ${part.name}]`
        : `[tool_call ${part.name}(${args})]`;
    }
    case "tool_result":
      return renderToolResultPart(part, toolNames, maxScanChars);
    default:
      return undefined;
  }
}

function roleLabel(role: SessionMessage["role"]): string | undefined {
  switch (role) {
    case "user":
      return "User";
    case "assistant":
      return "Assistant";
    case "tool":
      return "Tool";
    case "summary":
      return "Summary";
    default:
      return undefined;
  }
}

function renderMessage(
  message: SessionMessage,
  toolNames: ReadonlyMap<string, string>,
  maxScanChars: number
): string | undefined {
  const label = roleLabel(message.role);
  if (label === undefined) {
    return undefined;
  }
  const chunks: string[] = [];
  for (const part of message.parts) {
    const rendered = renderPart(part, toolNames, maxScanChars);
    if (rendered !== undefined) {
      chunks.push(rendered);
    }
  }
  if (chunks.length === 0) {
    return undefined;
  }
  return escapeTranscriptFence(`${label}: ${chunks.join("\n")}`);
}

function collectToolNames(
  messages: readonly SessionMessage[]
): Map<string, string> {
  const names = new Map<string, string>();
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === "tool_call") {
        names.set(part.toolCallId, part.name);
      }
    }
  }
  return names;
}

function collectNewestWithinBudget(
  lines: readonly string[],
  budget: number
): string[] {
  let remaining = budget;
  const selected: string[] = [];
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line === undefined) {
      continue;
    }
    const cost = utf8Bytes(line) + (selected.length > 0 ? 1 : 0);
    if (cost <= remaining) {
      selected.push(line);
      remaining -= cost;
      continue;
    }
    if (selected.length === 0) {
      const clipped = truncateUtf8WithEllipsis(line, remaining);
      if (clipped.length > 0) {
        selected.push(clipped);
      }
    }
    break;
  }
  selected.reverse();
  return selected;
}

function selectNewestLines(
  lines: readonly string[],
  budget: number,
  omittedOlder: boolean
): string[] {
  if (lines.length === 0 || budget <= 0) {
    return [];
  }
  if (!omittedOlder && utf8Bytes(lines.join("\n")) <= budget) {
    return [...lines];
  }
  const markerCost = utf8Bytes(TRUNCATION_MARKER) + 1;
  if (budget <= markerCost) {
    const newest = lines.at(-1);
    if (newest === undefined) {
      return [];
    }
    const clipped = truncateUtf8WithEllipsis(newest, budget);
    return clipped.length > 0 ? [clipped] : [];
  }
  return [
    TRUNCATION_MARKER,
    ...collectNewestWithinBudget(lines, budget - markerCost),
  ];
}

function packHandoffBody(
  summaryLine: string | undefined,
  turnLines: readonly string[],
  budget: number,
  omittedOlder: boolean
): string[] {
  if (budget <= 0) {
    return [];
  }
  if (summaryLine === undefined) {
    return selectNewestLines(turnLines, budget, omittedOlder);
  }
  if (turnLines.length === 0) {
    const clipped = truncateUtf8WithEllipsis(summaryLine, budget);
    return clipped.length > 0 ? [clipped] : [];
  }
  const summaryBytes = utf8Bytes(summaryLine);
  const turnsBytes = utf8Bytes(turnLines.join("\n"));
  if (!omittedOlder && summaryBytes + 1 + turnsBytes <= budget) {
    return [summaryLine, ...turnLines];
  }
  const maxSummaryBytes = Math.floor(budget * SUMMARY_BUDGET_RATIO);
  const keptSummary =
    summaryBytes <= maxSummaryBytes
      ? summaryLine
      : truncateUtf8WithEllipsis(summaryLine, maxSummaryBytes);
  if (keptSummary.length === 0) {
    return selectNewestLines(turnLines, budget, omittedOlder);
  }
  const turnBudget = budget - utf8Bytes(keptSummary) - 1;
  const keptTurns = selectNewestLines(turnLines, turnBudget, omittedOlder);
  return [keptSummary, ...keptTurns];
}

function latestSummaryMessage(
  messages: readonly SessionMessage[]
): SessionMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === "summary") {
      return message;
    }
  }
  return undefined;
}

function validateMaxBytes(maxBytes: number | undefined): number {
  if (maxBytes === undefined) {
    return DEFAULT_HANDOFF_MAX_BYTES;
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError(
      `Handoff maxBytes must be a non-negative safe integer, got ${String(maxBytes)}.`
    );
  }
  return maxBytes;
}

function isConversationMessage(message: SessionMessage): boolean {
  return (
    message.role === "user" ||
    message.role === "assistant" ||
    message.role === "tool"
  );
}

function renderBoundedTurnLines(
  messages: readonly SessionMessage[],
  toolNames: ReadonlyMap<string, string>,
  bodyBudget: number,
  maxScanChars: number
): { readonly lines: string[]; readonly omittedOlder: boolean } {
  const reversed: string[] = [];
  let accumulatedBytes = 0;
  let omittedOlder = false;

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message === undefined || !isConversationMessage(message)) {
      continue;
    }
    if (accumulatedBytes > bodyBudget) {
      omittedOlder = true;
      break;
    }
    const rendered = renderMessage(message, toolNames, maxScanChars);
    if (rendered === undefined) {
      continue;
    }
    reversed.push(rendered);
    accumulatedBytes += utf8Bytes(rendered) + 1;
  }

  reversed.reverse();
  return { lines: reversed, omittedOlder };
}

function lastWhitespaceIndex(text: string): number {
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const code = text.charCodeAt(i);
    if (
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x0c ||
      code === 0x0b
    ) {
      return i;
    }
  }
  return -1;
}

function renderSummaryTextExcerpt(
  text: string,
  maxScanChars: number
): string | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.length <= maxScanChars) {
    return redactSecrets(trimmed);
  }
  let cut = maxScanChars;
  if (
    cut > 0 &&
    cut < trimmed.length &&
    isHighSurrogate(trimmed.charCodeAt(cut - 1)) &&
    isLowSurrogate(trimmed.charCodeAt(cut))
  ) {
    cut -= 1;
  }
  const lastSpace = lastWhitespaceIndex(trimmed.slice(0, cut));
  if (lastSpace <= 0) {
    return OVERSIZED_TEXT_PLACEHOLDER;
  }
  const safePrefix = trimmed.slice(0, lastSpace).trimEnd();
  if (safePrefix.length === 0) {
    return OVERSIZED_TEXT_PLACEHOLDER;
  }
  return `${redactSecrets(safePrefix)}${ELLIPSIS}`;
}

function renderSummaryLine(
  active: readonly SessionMessage[],
  toolNames: ReadonlyMap<string, string>,
  maxScanChars: number
): string | undefined {
  const summary = latestSummaryMessage(active);
  if (summary === undefined) {
    return undefined;
  }
  const chunks: string[] = [];
  for (const part of summary.parts) {
    const rendered =
      part.type === "text"
        ? renderSummaryTextExcerpt(part.text, maxScanChars)
        : renderPart(part, toolNames, maxScanChars);
    if (rendered !== undefined) {
      chunks.push(rendered);
    }
  }
  if (chunks.length === 0) {
    return undefined;
  }
  return escapeTranscriptFence(`Summary: ${chunks.join("\n")}`);
}

export function buildHarnessHandoff(
  messages: readonly SessionMessage[],
  options: HarnessHandoffOptions = {}
): string | undefined {
  const maxBytes = validateMaxBytes(options.maxBytes);
  if (maxBytes === 0) {
    return undefined;
  }
  const active = messages.filter((message) => !message.summarized);
  if (active.length === 0) {
    return undefined;
  }

  const afterIndex =
    options.afterMessageId === undefined
      ? -1
      : active.findIndex((message) => message.id === options.afterMessageId);
  const isDelta = options.afterMessageId !== undefined && afterIndex !== -1;

  const header = isDelta ? DELTA_HEADER : FULL_HEADER;
  const overhead = utf8Bytes(header) + 1 + utf8Bytes(FOOTER) + 1;
  if (maxBytes <= overhead) {
    return undefined;
  }

  const bodyBudget = maxBytes - overhead;
  const maxScanChars = maxSourceScanChars(maxBytes);
  const toolNames = collectToolNames(active);
  const summaryLine = isDelta
    ? undefined
    : renderSummaryLine(active, toolNames, maxScanChars);
  const { lines: turnLines, omittedOlder } = renderBoundedTurnLines(
    isDelta ? active.slice(afterIndex + 1) : active,
    toolNames,
    bodyBudget,
    maxScanChars
  );

  if (summaryLine === undefined && turnLines.length === 0) {
    return undefined;
  }

  const bodyLines = packHandoffBody(
    summaryLine,
    turnLines,
    bodyBudget,
    omittedOlder
  );
  if (bodyLines.length === 0) {
    return undefined;
  }
  const assembled = [header, ...bodyLines, FOOTER].join("\n");
  if (utf8Bytes(assembled) <= maxBytes) {
    return assembled;
  }
  const clipped = truncateUtf8(assembled, maxBytes);
  return clipped.length > 0 ? clipped : undefined;
}

export function prependHandoffToInput(
  handoff: string | undefined,
  input: SessionInput
): SessionInput {
  if (handoff === undefined || handoff.length === 0) {
    return input;
  }
  if (typeof input === "string") {
    return `${handoff}\n${input}`;
  }
  return {
    ...input,
    parts: [{ text: handoff, type: "text" }, ...input.parts],
  };
}
