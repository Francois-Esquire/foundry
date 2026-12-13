import { type ReactNode, useCallback, useState } from "react";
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
  readonly history?: boolean;
  readonly images?: ReadonlyMap<string, Uint8Array>;
  readonly items: readonly ThreadItem[];
  readonly onOpen?: (source: string) => void;
  readonly renderers?: Readonly<Record<string, ThreadDataRenderer>>;
}

type Blocks = Omit<ThreadView, "items">;

const SHOWN_ITEMS = 10;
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
  const custom =
    view.renderers && Object.hasOwn(view.renderers, block.name)
      ? view.renderers[block.name]?.(block.data)
      : undefined;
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

type Entry =
  | { readonly item: ThreadItem; readonly kind: "item" }
  | {
      readonly id: string;
      readonly kind: "tools";
      readonly tools: readonly ThreadTool[];
    };

function threadEntries(
  items: readonly ThreadItem[],
  content: ThreadContent | undefined
): readonly Entry[] {
  const entries: Entry[] = [];
  let open: ThreadTool[] | undefined;
  for (const item of items) {
    const alone =
      item.type !== "thread-tool" ||
      content?.get(item.id)?.some((block) => block.kind === "media");
    if (alone) {
      open = undefined;
      entries.push({ item, kind: "item" });
    } else if (open) {
      open.push(item);
    } else {
      open = [item];
      entries.push({ id: item.id, kind: "tools", tools: open });
    }
  }
  return entries;
}

function Tools({
  expanded,
  id,
  onToggle,
  tools,
  ...view
}: Blocks & {
  readonly expanded: boolean;
  readonly id: string;
  readonly onToggle: (id: string) => void;
  readonly tools: readonly ThreadTool[];
}) {
  const shown = expanded ? tools : tools.slice(-1);
  return (
    <box
      backgroundColor={theme.colors.muted}
      flexDirection="column"
      flexShrink={0}
      paddingX={1}
    >
      {tools.length > 1 && (
        <Action
          id={`thread-tools:${id}`}
          label={`${expanded ? "▾" : "▸"} ${String(tools.length)} tool calls`}
          onAction={onToggle}
          value={id}
        />
      )}
      {shown.map((tool) => (
        <ToolRow key={tool.id} tool={tool} {...view} />
      ))}
    </box>
  );
}

export function Thread({ items, history, ...view }: ThreadView) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const toggle = useCallback((id: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(id)) {
        next.add(id);
      }
      return next;
    });
  }, []);
  const entries = threadEntries(items, view.content);
  const earlier = history ? 0 : Math.max(0, entries.length - SHOWN_ITEMS);
  return (
    <box flexDirection="column" flexShrink={0}>
      {earlier > 0 && (
        <text fg={theme.colors.mutedForeground}>
          {String(earlier)} earlier items not shown
        </text>
      )}
      {entries.slice(earlier).map((entry, index) =>
        entry.kind === "item" ? (
          <box
            flexShrink={0}
            key={`${entry.item.type}:${entry.item.id}`}
            marginTop={
              history && index > 0 && entry.item.type === "thread-text" ? 1 : 0
            }
          >
            <Item item={entry.item} {...view} />
          </box>
        ) : (
          <Tools
            expanded={expanded.has(entry.id)}
            id={entry.id}
            key={`tools:${entry.id}`}
            onToggle={toggle}
            tools={entry.tools}
            {...view}
          />
        )
      )}
    </box>
  );
}
