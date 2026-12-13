import type { BoxRenderable, ScrollBoxRenderable } from "@opentui/core";
import { Fragment, useCallback, useLayoutEffect, useRef } from "react";
import { SelectableRow } from "~/components/ui/selectable-row";
import { theme } from "~/components/ui/theme";
import type { ListItem, ListProps } from "./list";

function Stitch({
  item,
  expanded,
}: {
  readonly item: ListItem;
  readonly expanded: boolean;
}) {
  const { post } = item;
  const tint = theme.colors[item.color];
  return (
    <box flexShrink={0} width={3}>
      <text fg={tint}>{item.mark}</text>
      {post?.loop && <text fg={tint}>│ ╰</text>}
      {expanded && (
        <box border={["left"]} borderColor={theme.border.color} flexGrow={1} />
      )}
    </box>
  );
}
function Post({
  item,
  expanded,
  wide,
  fresh,
}: {
  readonly item: ListItem;
  readonly expanded: boolean;
  readonly wide: boolean;
  readonly fresh: boolean;
}) {
  const { post } = item;
  const tint = theme.colors[item.color];

  const accent = post?.pending || post?.attached;
  return (
    <box
      flexBasis={0}
      flexGrow={1}
      flexShrink={0}
      minWidth={0}
      {...(accent ? { border: ["left"] as const, borderColor: tint } : {})}
      paddingLeft={accent ? 1 : 0}
    >
      <box flexDirection="row" gap={1} justifyContent="space-between">
        <text
          fg={theme.colors.foreground}
          flexShrink={1}
          minWidth={0}
          truncate={!expanded}
          wrapMode={expanded ? "word" : "none"}
        >
          {fresh && <span fg={theme.colors.accent}>New · </span>}
          <strong>{item.title}</strong>
          {post ? <span fg={tint}>{expanded ? " ▾" : " ▸"}</span> : null}
        </text>
        {wide && (
          <text fg={tint} maxWidth="43%" truncate wrapMode="none">
            {item.meta}
          </text>
        )}
      </box>
      {!wide && (
        <text fg={tint} truncate wrapMode="none">
          {item.meta}
        </text>
      )}
      {expanded && post ? (
        <box flexShrink={0}>
          <text fg={theme.colors.mutedForeground} wrapMode="word">
            {post.body}
          </text>
          {post.lines.map((line, i) => (
            <text fg={tint} key={`${i}-${line}`}>
              {i === post.lines.length - 1 ? "╰─ " : "├─ "}
              {line}
            </text>
          ))}
          <text fg={theme.colors.mutedForeground}>
            {post.at} · {post.pending ? "Enter to respond" : "Enter to read"}
          </text>
        </box>
      ) : (
        wide && (
          <text fg={theme.colors.mutedForeground} truncate wrapMode="none">
            {item.note || item.meta}
          </text>
        )
      )}
    </box>
  );
}
export function ActivityThread<T extends ListItem>({
  rows,
  newPosts,
  selected,
  prefix,
  open,
  width,
  height,
  expanded,
  onPostOverflow,
  previewFocused,
  scrolling,
}: ListProps<T>) {
  const scroll = useRef<ScrollBoxRenderable>(null);
  const target = selected && `${prefix}:${selected.key}`;
  const index = selected ? rows.indexOf(selected) : -1;
  const expandedRow = useRef<BoxRenderable>(null);
  const measure = useCallback(() => {
    const paneHeight = scroll.current?.height;
    const rowHeight = expandedRow.current?.height;
    if (paneHeight && rowHeight) {
      onPostOverflow?.(rowHeight > paneHeight ? expanded : undefined);
    }
  }, [expanded, onPostOverflow]);
  useLayoutEffect(() => {
    if (scrolling) {
      scroll.current?.scrollTo(0);
    } else if (target) {
      scroll.current?.scrollChildIntoView(target);
    }
  }, [target, index, expanded, width, height, scrolling]);
  const visible = scrolling && selected ? [selected] : rows;
  return (
    <scrollbox
      flexGrow={1}
      focused={scrolling && previewFocused}
      minHeight={0}
      onSizeChange={measure}
      ref={scroll}
      scrollX={false}
      verticalScrollbarOptions={{
        showArrows: false,
        trackOptions: {
          backgroundColor: theme.colors.background,
          foregroundColor: theme.border.color,
        },
      }}
      viewportCulling={false}
      wrapperOptions={{ flexBasis: 0 }}
    >
      {visible.map((item, i) => (
        <Fragment key={item.key}>
          <box
            flexShrink={0}
            onSizeChange={expanded === item.key ? measure : undefined}
            ref={expanded === item.key ? expandedRow : undefined}
          >
            <SelectableRow
              id={`${prefix}:${item.key}`}
              onSelect={open}
              selected={selected === item}
              value={item}
            >
              <Stitch expanded={expanded === item.key} item={item} />
              <Post
                expanded={expanded === item.key}
                fresh={Boolean(newPosts?.has(item.key))}
                item={item}
                wide={width >= 52}
              />
            </SelectableRow>
          </box>
          {i < visible.length - 1 && (
            <text fg={theme.border.color} height={1}>
              {"  │"}
            </text>
          )}
        </Fragment>
      ))}
    </scrollbox>
  );
}
