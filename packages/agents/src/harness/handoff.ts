import {
  type SessionMessage,
  type SessionPart,
  toolResultStatus,
} from "../schema";
import type { SessionInput } from "../session/events";
import { redactSecrets } from "./redact";

export const DEFAULT_HANDOFF_MAX_BYTES = 32_768;

const TOOL_SUMMARY_MAX_BYTES = 240;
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

function compactValue(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  let raw: string;
  if (typeof value === "string") {
    raw = collapseWhitespace(value);
  } else {
    try {
      raw = collapseWhitespace(JSON.stringify(value) ?? String(value));
    } catch {
      raw = collapseWhitespace(String(value));
    }
  }
  if (raw.length === 0) {
    return undefined;
  }
  const safe = escapeTranscriptFence(redactSecrets(raw));
  return truncateUtf8WithEllipsis(safe, TOOL_SUMMARY_MAX_BYTES);
}

function renderPart(
  part: SessionPart,
  toolNames: ReadonlyMap<string, string>
): string | undefined {
  switch (part.type) {
    case "text": {
      const trimmed = escapeTranscriptFence(part.text.trim());
      return trimmed.length > 0 ? trimmed : undefined;
    }
    case "image":
      return part.mediaType ? `[image (${part.mediaType})]` : "[image]";
    case "error": {
      const message = escapeTranscriptFence(
        redactSecrets(collapseWhitespace(part.message))
      );
      return message.length > 0 ? `[error: ${message}]` : undefined;
    }
    case "tool_call": {
      const args = compactValue(part.input);
      return args === undefined
        ? `[tool_call ${part.name}]`
        : `[tool_call ${part.name}(${args})]`;
    }
    case "tool_result": {
      const label = toolNames.get(part.toolCallId) ?? part.toolCallId;
      const status = toolResultStatus(part);
      const reason =
        part.reason === undefined ? undefined : compactValue(part.reason);
      if (status === "denied") {
        return reason === undefined
          ? `[tool_result ${label} status=denied]`
          : `[tool_result ${label} status=denied reason=${reason}]`;
      }
      const output = compactValue(part.output);
      const detail = reason ?? output;
      return detail === undefined
        ? `[tool_result ${label} status=${status}]`
        : `[tool_result ${label} status=${status}: ${detail}]`;
    }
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
  toolNames: ReadonlyMap<string, string>
): string | undefined {
  const label = roleLabel(message.role);
  if (label === undefined) {
    return undefined;
  }
  const chunks: string[] = [];
  for (const part of message.parts) {
    const rendered = renderPart(part, toolNames);
    if (rendered !== undefined) {
      chunks.push(rendered);
    }
  }
  if (chunks.length === 0) {
    return undefined;
  }
  return `${label}: ${chunks.join("\n")}`;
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

function selectNewestLines(lines: readonly string[], budget: number): string[] {
  if (lines.length === 0 || budget <= 0) {
    return [];
  }
  const fullBytes = utf8Bytes(lines.join("\n"));
  if (fullBytes <= budget) {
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
  let remaining = budget - markerCost;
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
  return [TRUNCATION_MARKER, ...selected];
}

function packHandoffBody(
  summaryLine: string | undefined,
  turnLines: readonly string[],
  budget: number
): string[] {
  if (budget <= 0) {
    return [];
  }
  if (summaryLine === undefined) {
    return selectNewestLines(turnLines, budget);
  }
  if (turnLines.length === 0) {
    const clipped = truncateUtf8WithEllipsis(summaryLine, budget);
    return clipped.length > 0 ? [clipped] : [];
  }
  const summaryBytes = utf8Bytes(summaryLine);
  const turnsBytes = utf8Bytes(turnLines.join("\n"));
  if (summaryBytes + 1 + turnsBytes <= budget) {
    return [summaryLine, ...turnLines];
  }
  const maxSummaryBytes = Math.floor(budget * SUMMARY_BUDGET_RATIO);
  const keptSummary =
    summaryBytes <= maxSummaryBytes
      ? summaryLine
      : truncateUtf8WithEllipsis(summaryLine, maxSummaryBytes);
  if (keptSummary.length === 0) {
    return selectNewestLines(turnLines, budget);
  }
  const turnBudget = budget - utf8Bytes(keptSummary) - 1;
  const keptTurns = selectNewestLines(turnLines, turnBudget);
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

function renderTurnLines(
  messages: readonly SessionMessage[],
  toolNames: ReadonlyMap<string, string>
): string[] {
  const lines: string[] = [];
  for (const message of messages) {
    if (
      message.role !== "user" &&
      message.role !== "assistant" &&
      message.role !== "tool"
    ) {
      continue;
    }
    const rendered = renderMessage(message, toolNames);
    if (rendered !== undefined) {
      lines.push(rendered);
    }
  }
  return lines;
}

function renderSummaryLine(
  active: readonly SessionMessage[],
  toolNames: ReadonlyMap<string, string>
): string | undefined {
  const summary = latestSummaryMessage(active);
  return summary === undefined ? undefined : renderMessage(summary, toolNames);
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

  const toolNames = collectToolNames(active);
  const afterIndex =
    options.afterMessageId === undefined
      ? -1
      : active.findIndex((message) => message.id === options.afterMessageId);
  const isDelta = options.afterMessageId !== undefined && afterIndex !== -1;

  const summaryLine = isDelta
    ? undefined
    : renderSummaryLine(active, toolNames);
  const turnLines = renderTurnLines(
    isDelta ? active.slice(afterIndex + 1) : active,
    toolNames
  );

  if (summaryLine === undefined && turnLines.length === 0) {
    return undefined;
  }

  const header = isDelta ? DELTA_HEADER : FULL_HEADER;
  const overhead = utf8Bytes(header) + 1 + utf8Bytes(FOOTER) + 1;
  if (maxBytes <= overhead) {
    return undefined;
  }

  const bodyLines = packHandoffBody(
    summaryLine,
    turnLines,
    maxBytes - overhead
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
