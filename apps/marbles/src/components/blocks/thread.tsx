import type { ReactNode } from "react";
import { Action } from "~/components/ui/action";
import { Text } from "~/components/ui/text";
import { theme } from "~/components/ui/theme";
import type { ThreadBlock, ThreadPart } from "~/lib/runs/thread";

type ThreadTool = Extract<ThreadPart, { type: "thread-tool" }>;

export type ThreadItem =
  | {
      readonly id: string;
      readonly text: string;
      readonly type: "thread-text";
    }
  | (ThreadTool & { readonly call?: string })
  | Exclude<ThreadPart, ThreadTool>;

export type ThreadContent = ReadonlyMap<string, readonly ThreadBlock[]>;

type ThreadDataRenderer = (data: string) => ReactNode;

export interface ThreadView {
  readonly content?: ThreadContent;
  readonly images?: ReadonlyMap<string, Uint8Array>;
  readonly items: readonly ThreadItem[];
  readonly onOpen?: (source: string) => void;
  readonly renderers?: Readonly<Record<string, ThreadDataRenderer>>;
}

type Blocks = Omit<ThreadView, "items">;

export const SHOWN_ITEMS = 10;
const TEXT_LINES = 12;
const TEXT_CHARS = 2400;
const BLOCK_LINES = 6;
const SHOWN_CHARS = 480;
const IMAGE_HEIGHT = 14;
const IMAGE_WIDTH = 56;
const MEDIA_ICON = { audio: "♪", file: "□", image: "▣", video: "▶" } as const;
const TOOL_MARK = {
  complete: "✓",
  denied: "⊘",
  failed: "✗",
  running: "◆",
} as const;
const CARRIAGE_RETURNS = /\r/g;

function tail(text: string, lines: number, chars = SHOWN_CHARS): string {
  return text
    .replace(CARRIAGE_RETURNS, "")
    .trimEnd()
    .split("\n")
    .slice(-lines)
    .join("\n")
    .slice(-chars);
}

function toolColor(status: keyof typeof TOOL_MARK): string {
  if (status === "complete") {
    return theme.colors.success;
  }
  return status === "running" ? theme.colors.accent : theme.colors.error;
}

function MediaBlock({
  block,
  images,
  onOpen,
}: Blocks & {
  readonly block: Extract<ThreadBlock, { kind: "media" }>;
}) {
  const { media, mediaType, source } = block;
  const bytes =
    block.bytes ?? (source === undefined ? undefined : images?.get(source));
  return (
    <box flexDirection="column" flexShrink={0}>
      <box flexDirection="row" flexShrink={0} gap={1}>
        <text fg={theme.colors.info} flexShrink={0}>
          {MEDIA_ICON[media]}
        </text>
        <Text flexShrink={1} minWidth={0} truncate wrapMode="none">
          {source ?? `${mediaType ?? media} sent inline, not kept`}
        </Text>
        {source !== undefined && onOpen && (
          <Action
            active
            id={`thread-open:${source}`}
            label="open"
            onAction={onOpen}
            value={source}
          />
        )}
      </box>
      {media === "image" && bytes && (
        <image
          fit="fit"
          height={IMAGE_HEIGHT}
          protocol="auto"
          source={bytes}
          width={IMAGE_WIDTH}
        />
      )}
    </box>
  );
}

function Block({ block, ...view }: Blocks & { readonly block: ThreadBlock }) {
  if (block.kind === "media") {
    return <MediaBlock block={block} {...view} />;
  }
  if (block.kind === "text") {
    return (
      <text fg={theme.colors.mutedForeground} wrapMode="word">
        {tail(block.text, BLOCK_LINES)}
      </text>
    );
  }
  const custom = view.renderers?.[block.name]?.(block.data);
  return (
    custom ?? (
      <text fg={theme.colors.mutedForeground} wrapMode="word">
        {block.name}: {tail(block.data, BLOCK_LINES)}
      </text>
    )
  );
}

function ToolRow({
  tool,
  ...view
}: Blocks & {
  readonly tool: ThreadTool;
}) {
  const blocks = view.content?.get(tool.id) ?? [];
  return (
    <box flexDirection="column" flexShrink={0}>
      <box flexDirection="row" flexShrink={0} gap={1}>
        <text fg={toolColor(tool.status)} flexShrink={0}>
          {TOOL_MARK[tool.status]}
        </text>
        <Text flexShrink={0} wrapMode="none">
          {tool.name ?? tool.id}
        </Text>
        <text
          fg={theme.colors.mutedForeground}
          flexShrink={1}
          minWidth={0}
          truncate
          wrapMode="none"
        >
          {[tool.status, tool.summary].filter(Boolean).join(" · ")}
        </text>
      </box>
      {blocks.length > 0 && (
        <box flexDirection="column" flexShrink={0} paddingLeft={2}>
          {blocks.map((block, index) => (
            <Block
              block={block}
              key={`${tool.id}:${String(index)}`}
              {...view}
            />
          ))}
        </box>
      )}
    </box>
  );
}

function Item({ item, ...view }: Blocks & { readonly item: ThreadItem }) {
  if (item.type === "thread-text") {
    return (
      <Text wrapMode="word">{tail(item.text, TEXT_LINES, TEXT_CHARS)}</Text>
    );
  }
  if (item.type === "thread-tool") {
    return <ToolRow tool={item} {...view} />;
  }
  if (item.type === "thread-activity") {
    return (
      <text fg={theme.colors.info} wrapMode="word">
        ▸ {item.kind} {item.title} · {item.status}
        {item.summary ? ` · ${item.summary}` : ""}
      </text>
    );
  }
  return (
    <text fg={theme.colors.warning} wrapMode="word">
      ! {item.name} is waiting for approval · answer it in the Feed
    </text>
  );
}

export function Thread({ items, ...view }: ThreadView) {
  const earlier = Math.max(0, items.length - SHOWN_ITEMS);
  return (
    <box flexDirection="column" flexShrink={0}>
      {earlier > 0 && (
        <text fg={theme.colors.mutedForeground}>
          {String(earlier)} earlier items not shown
        </text>
      )}
      {items.slice(-SHOWN_ITEMS).map((item) => (
        <Item item={item} key={`${item.type}:${item.id}`} {...view} />
      ))}
    </box>
  );
}
