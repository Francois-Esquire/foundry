import type { ChannelMessage } from "@foundry/workflows/channels";
import type { ThreadItem } from "~/components/blocks/thread";
import { type ThreadPart, threadPart } from "~/lib/runs/thread";

export const STREAM_TAIL_LINES = 12;
const MAX_CHARS = 20_000;
const MAX_ITEMS = 200;

export interface StreamState {
  readonly items: readonly ThreadItem[];
  readonly text: string;
  readonly threaded: boolean;
}

export const EMPTY_STREAM: StreamState = {
  items: [],
  text: "",
  threaded: false,
};

function under(path: readonly string[], stepId?: string): boolean {
  if (stepId === undefined) {
    return true;
  }
  const key = path.join(".");
  return key === stepId || key.startsWith(`${stepId}.`);
}

export function streamDelta(
  message: ChannelMessage,
  stepId?: string
): string | undefined {
  if (
    message._tag === "chunk" &&
    message.chunk.payload.kind === "text" &&
    under(message.chunk.path, stepId)
  ) {
    return message.chunk.payload.text;
  }
}

function streamPart(
  message: ChannelMessage,
  stepId?: string
): ThreadPart | undefined {
  if (
    message._tag === "chunk" &&
    message.chunk.payload.kind === "data" &&
    under(message.chunk.path, stepId)
  ) {
    return threadPart(message.chunk.payload.data);
  }
}

export function appendStream(text: string, delta: string): string {
  return (text + delta).slice(-MAX_CHARS);
}

export function streamTail(text: string): string[] {
  return text.split("\n").slice(-STREAM_TAIL_LINES);
}

function withText(items: readonly ThreadItem[], delta: string): ThreadItem[] {
  const last = items.at(-1);
  if (last?.type === "thread-text") {
    return [
      ...items.slice(0, -1),
      { ...last, text: appendStream(last.text, delta) },
    ];
  }
  return [
    ...items,
    { id: String(items.length), text: delta, type: "thread-text" },
  ];
}

function merged(known: ThreadItem, part: ThreadPart): ThreadItem {
  if (known.type !== "thread-tool" || part.type !== "thread-tool") {
    return part;
  }
  return {
    ...known,
    ...part,
    blocks: part.blocks.length > 0 ? part.blocks : known.blocks,
    name: part.name ?? known.name,
    summary: part.summary ?? known.summary,
  };
}

function withPart(
  items: readonly ThreadItem[],
  part: ThreadPart
): ThreadItem[] {
  const at = items.findLastIndex(
    (item) => item.type === part.type && item.id === part.id
  );
  const known = items[at];
  if (known === undefined) {
    return [...items, part];
  }
  return items.with(at, merged(known, part));
}

export function streamStep(
  state: StreamState,
  message: ChannelMessage,
  stepId?: string
): StreamState {
  const delta = streamDelta(message, stepId);
  if (delta !== undefined) {
    return {
      ...state,
      items: withText(state.items, delta).slice(-MAX_ITEMS),
      text: appendStream(state.text, delta),
    };
  }
  const part = streamPart(message, stepId);
  if (part === undefined) {
    return state;
  }
  return {
    ...state,
    items: withPart(state.items, part).slice(-MAX_ITEMS),
    threaded: true,
  };
}
