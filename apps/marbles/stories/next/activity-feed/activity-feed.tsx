import type { ScrollBoxRenderable } from "@opentui/core";
import type { Ref } from "react";
import { Button, ink } from "../control/ink";
import { adjacentFilter, type Entry, type Filter, filters } from "./feed";
import { ThreadEntry } from "./thread";

interface FeedProps {
  compact?: boolean;
  entries: Entry[];
  expanded: ReadonlySet<string>;
  filter: Filter;
  focused: boolean;
  hideScrollbar?: boolean;
  onFilter: (filter: string) => void;
  onLatest: () => void;
  onRead: () => void;
  onReply: (item: Entry, answer: string) => void;
  onToggle: (id: string) => void;
  pending: number;
  scroll: Ref<ScrollBoxRenderable>;
  selected?: string;
  since: ReadonlySet<string>;
  unread: ReadonlySet<string>;
  width: number;
}

function FilterStepper({
  filter,
  onFilter,
}: Pick<FeedProps, "filter" | "onFilter">) {
  return (
    <box flexDirection="row" flexShrink={0}>
      <Button
        color={ink.next}
        label="‹ "
        run={onFilter}
        value={adjacentFilter(filter, -1)}
      />
      <Button
        color={ink.result}
        label={filter}
        run={onFilter}
        value={adjacentFilter(filter, 1)}
      />
      <Button
        color={ink.next}
        label=" ›"
        run={onFilter}
        value={adjacentFilter(filter, 1)}
      />
    </box>
  );
}

function FeedHeader({
  compact,
  filter,
  onFilter,
  focused,
  pending,
  onLatest,
  onRead,
  unread,
  width,
}: FeedProps) {
  return (
    <box flexShrink={0} paddingBottom={1}>
      <box flexDirection="row" flexWrap="wrap" justifyContent="space-between">
        <box
          columnGap={2}
          flexDirection="row"
          flexGrow={1}
          flexWrap="wrap"
          justifyContent={compact ? "flex-start" : "space-between"}
        >
          <text fg={ink.paper}>
            <strong>{compact ? "Activity" : "Activity feed"}</strong>
            {!focused && <span fg={ink.muted}> · away</span>}
          </text>
          {pending > 0 && (
            <Button
              color={ink.live}
              label={`↑ ${pending} new · g`}
              run={onLatest}
            />
          )}
          {!pending && unread.size > 0 && (
            <Button
              color={ink.live}
              label={
                compact || width < 46
                  ? `${unread.size} unread`
                  : `${unread.size} unread  ·  Mark all read`
              }
              run={onRead}
            />
          )}
          {!(pending || unread.size) && <text fg={ink.muted}>Caught up</text>}
        </box>
        {compact && <FilterStepper filter={filter} onFilter={onFilter} />}
      </box>
      {!compact && (
        <box
          columnGap={width >= 67 ? 1 : 0}
          flexDirection="row"
          flexWrap="wrap"
          marginTop={1}
        >
          {filters.map((name) => (
            <Button
              active={filter === name}
              color={filter === name ? ink.result : ink.next}
              key={name}
              label={` ${name} `}
              run={onFilter}
              value={name}
            />
          ))}
        </box>
      )}
    </box>
  );
}

export function ActivityFeed(props: FeedProps) {
  const {
    entries,
    expanded,
    selected,
    unread,
    since,
    onReply,
    onToggle,
    scroll,
    width,
  } = props;
  let hint =
    width >= 31 ? "↑↓ focus  ←→ filter  enter open" : "←→ filter  ↵ open";
  if (width >= 65) {
    hint = "↑↓ focus   ←→ filter   enter open/fold   m read all   n simulate";
  }
  const lastNew = entries.findLastIndex((item) => since.has(item.id));
  return (
    <box backgroundColor={ink.base} height="100%" width="100%">
      <FeedHeader {...props} />
      <scrollbox
        contentOptions={{ paddingRight: 1 }}
        flexGrow={1}
        minHeight={0}
        ref={scroll}
        scrollX={false}
        verticalScrollbarOptions={{
          showArrows: false,
          trackOptions: {
            backgroundColor: ink.base,
            foregroundColor: ink.rule,
          },
          visible: props.hideScrollbar ? false : undefined,
        }}
        wrapperOptions={{ flexBasis: 0 }}
      >
        {entries.length === 0 && (
          <text fg={ink.muted}>
            No {props.filter.toLowerCase()} in this workspace.
          </text>
        )}
        {entries.map((item, index) => (
          <box flexShrink={0} key={item.id}>
            <ThreadEntry
              expanded={expanded.has(item.id)}
              item={item}
              onReply={onReply}
              onToggle={onToggle}
              selected={item.id === selected}
              unread={unread.has(item.id)}
            />
            {props.compact &&
              item.kind === "Results" &&
              index !== lastNew &&
              index < entries.length - 1 && <text fg={ink.rule}>{"  │"}</text>}
            {index === lastNew && (
              <box flexShrink={0} height={2}>
                <text fg={ink.live} wrapMode="none">
                  {`  ├── ↑ Since you last viewed ${"─".repeat(width)}`}
                </text>
                <text fg={ink.rule}>{"  │"}</text>
              </box>
            )}
          </box>
        ))}
      </scrollbox>
      {!props.compact && (
        <text fg={ink.muted} flexShrink={0} truncate wrapMode="none">
          {hint}
        </text>
      )}
    </box>
  );
}
