import { SelectableRow } from "~/components/ui/selectable-row";
import { type Palette, roomTheme } from "~/components/ui/theme";
import { ActivityThread } from "./activity";

export interface ListItem {
  readonly amount?: number;
  readonly color: keyof Palette["colors"];
  readonly key: string;
  readonly mark: string;
  readonly meta: string;
  readonly note: string;
  readonly post?: {
    readonly at: string;
    readonly lines: readonly string[];
    readonly pending: boolean;
    readonly loop: boolean;
    readonly attached: boolean;
    readonly body: string;
  };
  readonly progress?: string;
  readonly title: string;
}
export interface ListProps<T extends ListItem> {
  readonly compact?: boolean;
  readonly empty: string;
  readonly expanded?: string;
  readonly height: number;
  readonly newPosts?: ReadonlySet<string>;
  readonly open: (item: T) => void;
  readonly prefix: string;
  readonly previewFocused?: boolean;
  readonly rows: readonly T[];
  readonly selected?: T;
  readonly thread?: boolean;
  readonly width: number;
}
function Meter({ value, color }: { value: number; color: string }) {
  const fill = Math.round(value * 14);
  return (
    <text fg={color} width={14}>
      {"━".repeat(fill)}
      <span fg={roomTheme().border.color}>{"─".repeat(14 - fill)}</span>
    </text>
  );
}

export function RoomList<T extends ListItem>({
  rows,
  selected,
  open,
  height,
  width,
  empty,
  compact,
  expanded,
  thread,
  newPosts,
  prefix,
  previewFocused = true,
}: ListProps<T>) {
  const spaced = !compact && height >= 9;
  const paths = spaced && rows.some((item) => item.progress);
  const lineHeight = paths ? 4 : 3;
  const count = Math.max(
    1,
    Math.floor((height + 1) / (spaced ? lineHeight : 1))
  );
  const index = selected ? rows.indexOf(selected) : 0;
  const start = Math.max(
    0,
    Math.min(rows.length - count, index - Math.floor(count / 2))
  );
  const maximum = rows.reduce(
    (max, item) => Math.max(max, item.amount ?? 0),
    0
  );
  if (!rows.length) {
    return <text fg={roomTheme().colors.mutedForeground}>{empty}</text>;
  }
  if (thread && compact && selected?.post && expanded === selected.key) {
    return (
      <scrollbox
        flexGrow={1}
        focused={previewFocused}
        key={selected.key}
        minHeight={0}
        scrollX={false}
        wrapperOptions={{ flexBasis: 0 }}
      >
        <text fg={roomTheme().colors.foreground} flexShrink={0} wrapMode="word">
          {[selected.post.body, ...selected.post.lines].join("\n")}
        </text>
      </scrollbox>
    );
  }
  if (thread && !compact) {
    return (
      <ActivityThread
        empty={empty}
        expanded={expanded}
        height={height}
        newPosts={newPosts}
        open={open}
        prefix={prefix}
        rows={rows}
        selected={selected}
        width={width}
      />
    );
  }
  return (
    <box flexGrow={1} minWidth={0} overflow="hidden">
      {rows.slice(start, start + count).map((item) => (
        <box flexShrink={0} key={item.key}>
          <SelectableRow
            highlight={roomTheme().colors.muted}
            id={`${prefix}:${item.key}`}
            onSelect={open}
            selected={selected === item}
            value={item}
          >
            <text fg={roomTheme().colors[item.color]} flexShrink={0}>
              {item.mark}
            </text>
            <box flexBasis={0} flexGrow={1} minWidth={0}>
              <box
                flexDirection="row"
                gap={1}
                height={1}
                justifyContent="space-between"
              >
                <text
                  fg={roomTheme().colors.foreground}
                  flexGrow={1}
                  flexShrink={1}
                  minWidth={1}
                  truncate
                  wrapMode="none"
                >
                  {thread && newPosts?.has(item.key) && (
                    <span fg={roomTheme().colors.accent}>New · </span>
                  )}
                  <strong>{item.title}</strong>
                </text>
                {item.amount !== undefined && maximum > 0 && width >= 64 && (
                  <Meter
                    color={roomTheme().colors[item.color]}
                    value={item.amount / maximum}
                  />
                )}
                {width >= 46 && (
                  <text
                    fg={roomTheme().colors[item.color]}
                    maxWidth={Math.floor(width * 0.42)}
                    truncate
                    wrapMode="none"
                  >
                    {item.meta}
                  </text>
                )}
              </box>
              {spaced && (
                <text
                  fg={roomTheme().colors.mutedForeground}
                  height={1}
                  truncate
                  wrapMode="none"
                >
                  {width < 46 ? item.meta : item.note || item.meta}
                </text>
              )}
              {paths && item.progress && (
                <text
                  fg={roomTheme().colors[item.color]}
                  height={1}
                  truncate
                  wrapMode="none"
                >
                  {item.progress}
                </text>
              )}
            </box>
          </SelectableRow>
          {spaced && (
            <text fg={roomTheme().border.color} height={1}>
              {thread ? "  │" : ""}
            </text>
          )}
        </box>
      ))}
    </box>
  );
}
