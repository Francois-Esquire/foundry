import type { HarnessToolOutcome } from "@foundry/core/agents";
import { classifyFile } from "@foundry/lib/file-classification";
import { z } from "zod";

const MAX_TEXT = 4000;
const MAX_SUMMARY = 240;
const MAX_SOURCE = 2048;
const MAX_BLOCKS = 16;
const MAX_DEPTH = 5;
const MAX_NAME = 120;
const MAX_INLINE_CHARS = 11_000_000;
const MAX_FIELDS = 12;
const MEDIA_KINDS = ["image", "video", "audio", "file"] as const;
const SOURCE_KEYS = ["url", "uri", "path", "file"] as const;
const TYPE_KEYS = [
  "mediaType",
  "mimeType",
  "content_type",
  "contentType",
] as const;
const INLINE_KEYS = ["data", "blob", "base64"] as const;
const QUERY = /[?#].*$/;

type ThreadMediaKind = (typeof MEDIA_KINDS)[number];

export type ThreadBlock =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly bytes?: Uint8Array;
      readonly kind: "media";
      readonly media: ThreadMediaKind;
      readonly mediaType?: string;
      readonly source?: string;
    }
  | { readonly data: string; readonly kind: "data"; readonly name: string };

const threadPartSchema = z.discriminatedUnion("type", [
  z.object({
    id: z.string().max(MAX_NAME),
    name: z.string().max(MAX_NAME).optional(),
    session: z.string().max(MAX_NAME).optional(),
    status: z.enum(["running", "complete", "failed", "denied"]),
    summary: z.string().max(MAX_SUMMARY).optional(),
    type: z.literal("thread-tool"),
  }),
  z.object({
    id: z.string().max(MAX_NAME),
    kind: z.string().max(MAX_NAME),
    status: z.string().max(MAX_NAME),
    summary: z.string().max(MAX_SUMMARY).optional(),
    title: z.string().max(MAX_SUMMARY),
    type: z.literal("thread-activity"),
  }),
  z.object({
    id: z.string().max(MAX_NAME),
    name: z.string().max(MAX_NAME),
    tool: z.string().max(MAX_NAME).optional(),
    type: z.literal("thread-approval"),
  }),
]);

export type ThreadPart = z.infer<typeof threadPartSchema>;
type ThreadTool = Extract<ThreadPart, { type: "thread-tool" }>;

const HARNESS_STATUS = {
  denied: "denied",
  failed: "failed",
  ran: "complete",
  refused: "denied",
  started: "running",
} as const satisfies Record<HarnessToolOutcome, ThreadTool["status"]>;

function toolResultThreadStatus(
  written: Record<string, unknown>
): ThreadTool["status"] {
  if (
    written.status === "denied" ||
    written.status === "failed" ||
    written.status === "complete"
  ) {
    return written.status;
  }
  return written.isError === true ? "failed" : "complete";
}

function fields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function label(value: unknown, fallback: string): string {
  return clip(typeof value === "string" && value ? value : fallback, MAX_NAME);
}

function firstString(
  item: Record<string, unknown>,
  keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const value = item[key];
    if (typeof value === "string" && value) {
      return value;
    }
  }
}

function outline(value: unknown, depth: number): unknown {
  if (typeof value === "string") {
    return clip(value, MAX_SUMMARY);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_DEPTH) {
    return "…";
  }
  if (Array.isArray(value)) {
    return value.slice(0, MAX_FIELDS).map((item) => outline(item, depth + 1));
  }
  return Object.fromEntries(
    Object.entries(value)
      .slice(0, MAX_FIELDS)
      .map(([key, item]) => [key, outline(item, depth + 1)])
  );
}

function compact(value: unknown): string {
  try {
    return clip(JSON.stringify(outline(value, 0)) ?? String(value), MAX_TEXT);
  } catch {
    return clip(String(value), MAX_TEXT);
  }
}

function mediaKind(
  mediaType: string | undefined,
  source: string | undefined,
  declared: unknown
): ThreadMediaKind | undefined {
  const family = mediaType?.split("/")[0];
  const named = MEDIA_KINDS.find(
    (kind) => kind !== "file" && (kind === family || kind === declared)
  );
  if (named) {
    return named;
  }
  if (source !== undefined) {
    const { kind } = classifyFile(source.replace(QUERY, ""));
    if (kind === "image" || kind === "video" || kind === "audio") {
      return kind;
    }
  }
  return mediaType !== undefined || declared === "resource_link"
    ? "file"
    : undefined;
}

function decoded(inline: string | undefined): Uint8Array | undefined {
  if (inline === undefined || inline.length > MAX_INLINE_CHARS) {
    return;
  }
  let bytes: Uint8Array | undefined;
  try {
    bytes = Uint8Array.from(atob(inline), (char) => char.charCodeAt(0));
  } catch {
    bytes = undefined;
  }
  return bytes;
}

function mediaBlock(item: Record<string, unknown>): ThreadBlock | undefined {
  const located = firstString(item, SOURCE_KEYS);
  const source =
    located !== undefined && located.length <= MAX_SOURCE ? located : undefined;
  const inline = firstString(item, INLINE_KEYS);
  if (source === undefined && inline === undefined) {
    return;
  }
  const mediaType = firstString(item, TYPE_KEYS);
  const media = mediaKind(mediaType, source, item.type);
  if (media === undefined) {
    return;
  }
  const bytes = media === "image" ? decoded(inline) : undefined;
  return {
    kind: "media",
    media,
    ...(bytes === undefined ? {} : { bytes }),
    ...(mediaType === undefined
      ? {}
      : { mediaType: clip(mediaType, MAX_NAME) }),
    ...(source === undefined ? {} : { source }),
  };
}

function gather(value: unknown, depth: number, found: ThreadBlock[]): void {
  if (found.length >= MAX_BLOCKS || depth > MAX_DEPTH) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      gather(item, depth + 1, found);
    }
    return;
  }
  const item = fields(value);
  if (
    typeof item.text === "string" &&
    (item.type === "text" || firstString(item, SOURCE_KEYS) !== undefined)
  ) {
    found.push({ kind: "text", text: clip(item.text, MAX_TEXT) });
    return;
  }
  const media = mediaBlock(item);
  if (media) {
    found.push(media);
    return;
  }
  for (const nested of Object.values(item)) {
    if (nested !== null && typeof nested === "object") {
      gather(nested, depth + 1, found);
    }
  }
}

function contentItems(value: unknown): readonly unknown[] | undefined {
  if (Array.isArray(value)) {
    return value;
  }
  const item = fields(value);
  if (Array.isArray(item.content)) {
    return item.content;
  }
  if (item.type === "content" && Array.isArray(item.value)) {
    return item.value;
  }
}

function contentBlocks(value: unknown, found: ThreadBlock[]): void {
  const before = found.length;
  gather(value, 0, found);
  if (found.length > before) {
    return;
  }
  found.push(
    typeof value === "string"
      ? { kind: "text", text: clip(value, MAX_TEXT) }
      : {
          data: compact(value),
          kind: "data",
          name: label(fields(value).type, "value"),
        }
  );
}

export function threadBlocks(output: unknown): readonly ThreadBlock[] {
  if (output === undefined || output === null || output === "") {
    return [];
  }
  const found: ThreadBlock[] = [];
  for (const item of contentItems(output) ?? [output]) {
    if (found.length >= MAX_BLOCKS) {
      break;
    }
    contentBlocks(item, found);
  }
  return found.slice(0, MAX_BLOCKS);
}

function inputFields(input: unknown): string {
  const names = Object.keys(fields(input)).sort().slice(0, MAX_FIELDS);
  return clip(`Input fields: ${names.join(", ") || "none"}`, MAX_SUMMARY);
}

function harnessTool(event: Record<string, unknown>): ThreadPart {
  const outcome = String(event.outcome) as keyof typeof HARNESS_STATUS;
  const summary = firstString(event, ["reason", "inputSummary"]);
  const session = firstString(event, ["sessionId", "session"]);
  return {
    id: label(event.toolCallId, "unknown"),
    name: label(event.toolName, "tool"),
    ...(session === undefined ? {} : { session: clip(session, MAX_NAME) }),
    status: HARNESS_STATUS[outcome] ?? "running",
    ...(summary === undefined ? {} : { summary: clip(summary, MAX_SUMMARY) }),
    type: "thread-tool",
  };
}

function harnessActivity(event: Record<string, unknown>): ThreadPart {
  return {
    id: label(event.id, "unknown"),
    kind: label(event.kind, "activity"),
    status: label(event.status, "unknown"),
    ...(typeof event.summary === "string" && event.summary
      ? { summary: clip(event.summary, MAX_SUMMARY) }
      : {}),
    title: clip(label(event.title, "Activity"), MAX_SUMMARY),
    type: "thread-activity",
  };
}

function translated(written: Record<string, unknown>): ThreadPart | undefined {
  switch (written.type) {
    case "harness-tool":
      return harnessTool(fields(written.event));
    case "harness-activity":
      return harnessActivity(fields(written.event));
    case "harness-approval": {
      const request = fields(written.request);
      return {
        id: label(request.approvalId, "unknown"),
        name: label(request.toolName, "tool"),
        ...(typeof request.toolCallId === "string" && request.toolCallId
          ? { tool: clip(request.toolCallId, MAX_NAME) }
          : {}),
        type: "thread-approval",
      };
    }
    case "tool-call":
      return {
        id: label(written.toolCallId, "unknown"),
        name: label(written.name, "tool"),
        status: "running",
        summary: inputFields(written.input),
        type: "thread-tool",
      };
    case "tool-result":
      return {
        id: label(written.toolCallId, "unknown"),
        status: toolResultThreadStatus(written),
        type: "thread-tool",
      };
    default:
      return;
  }
}

export function threadPart(written: unknown): ThreadPart | undefined {
  const kept = threadPartSchema.safeParse(written);
  if (kept.success) {
    return kept.data;
  }
  const part = translated(fields(written));
  return part && threadPartSchema.safeParse(part).data;
}

export function threadLine(part: ThreadPart): string {
  if (part.type === "thread-tool") {
    return [`[tool] ${part.name ?? part.id}`, part.status, part.summary]
      .filter(Boolean)
      .join(" · ");
  }
  if (part.type === "thread-activity") {
    return `[${part.kind}] ${part.title} · ${part.status}`;
  }
  return `[approval] ${part.name} is waiting for an answer`;
}

export const keptThreadPart = threadPartSchema.optional().catch(undefined);
