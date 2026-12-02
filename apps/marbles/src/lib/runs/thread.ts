import { classifyFile } from "@foundry/lib/file-classification";
import { z } from "zod";

const MAX_TEXT = 4000;
const MAX_SUMMARY = 240;
const MAX_SOURCE = 2048;
const MAX_BLOCKS = 16;
const MAX_DEPTH = 5;
const MAX_NAME = 120;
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

const threadBlockSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), text: z.string().max(MAX_TEXT) }),
  z.object({
    kind: z.literal("media"),
    media: z.enum(MEDIA_KINDS),
    mediaType: z.string().max(MAX_NAME).optional(),
    source: z.string().max(MAX_SOURCE).optional(),
  }),
  z.object({
    data: z.string().max(MAX_TEXT),
    kind: z.literal("data"),
    name: z.string().max(MAX_NAME),
  }),
]);

export type ThreadBlock = z.infer<typeof threadBlockSchema>;

const threadPartSchema = z.discriminatedUnion("type", [
  z.object({
    blocks: z.array(threadBlockSchema).max(MAX_BLOCKS),
    id: z.string().max(MAX_NAME),
    name: z.string().max(MAX_NAME).optional(),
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
  failed: "failed",
  ran: "complete",
  refused: "denied",
  started: "running",
} as const satisfies Record<string, ThreadTool["status"]>;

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

function compact(value: unknown, limit: number): string {
  if (typeof value === "string") {
    return clip(value, limit);
  }
  try {
    return clip(JSON.stringify(value) ?? String(value), limit);
  } catch {
    return clip(String(value), limit);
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

function mediaBlock(item: Record<string, unknown>): ThreadBlock | undefined {
  const located = firstString(item, SOURCE_KEYS);
  const source =
    located !== undefined && located.length <= MAX_SOURCE ? located : undefined;
  const inline = firstString(item, INLINE_KEYS) !== undefined;
  if (source === undefined && !inline) {
    return;
  }
  const mediaType = firstString(item, TYPE_KEYS);
  const media = mediaKind(mediaType, source, item.type);
  if (media === undefined) {
    return;
  }
  return {
    kind: "media",
    media,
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

function contentBlock(value: unknown): readonly ThreadBlock[] {
  const item = fields(value);
  const found: ThreadBlock[] = [];
  gather(value, 0, found);
  if (found.length > 0) {
    return found;
  }
  if (typeof value === "string") {
    return [{ kind: "text", text: clip(value, MAX_TEXT) }];
  }
  return [
    {
      data: compact(value, MAX_TEXT),
      kind: "data",
      name: label(item.type, "value"),
    },
  ];
}

function threadBlocks(output: unknown): ThreadBlock[] {
  if (output === undefined || output === null) {
    return [];
  }
  if (typeof output === "string") {
    return output ? [{ kind: "text", text: clip(output, MAX_TEXT) }] : [];
  }
  const items = contentItems(output);
  if (items) {
    return items.flatMap(contentBlock).slice(0, MAX_BLOCKS);
  }
  const found: ThreadBlock[] = [];
  gather(output, 0, found);
  return [
    ...found,
    {
      data: compact(output, MAX_TEXT),
      kind: "data" as const,
      name: "output",
    },
  ].slice(0, MAX_BLOCKS);
}

function harnessTool(event: Record<string, unknown>): ThreadPart {
  const outcome = String(event.outcome) as keyof typeof HARNESS_STATUS;
  const summary = firstString(event, ["reason", "inputSummary"]);
  return {
    blocks: [],
    id: label(event.toolCallId, "unknown"),
    name: label(event.toolName, "tool"),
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

function toolResult(written: Record<string, unknown>): ThreadPart {
  let status: ThreadTool["status"] = "complete";
  if (written.preliminary === true) {
    status = "running";
  } else if (written.isError === true) {
    status = "failed";
  }
  return {
    blocks: threadBlocks(written.output),
    id: label(written.toolCallId, "unknown"),
    status,
    type: "thread-tool",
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
        blocks: [],
        id: label(written.toolCallId, "unknown"),
        name: label(written.name, "tool"),
        status: "running",
        ...(written.input === undefined
          ? {}
          : { summary: compact(written.input, MAX_SUMMARY) }),
        type: "thread-tool",
      };
    case "tool-result":
      return toolResult(written);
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
