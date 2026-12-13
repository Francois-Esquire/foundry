import { Action } from "~/components/ui/action";
import { TextInput } from "~/components/ui/text-input";
import { roomTheme } from "~/components/ui/theme";
import { type ListItem, type ListProps, RoomList } from "./list";

export function RoomHeader({
  scope,
  width,
  home,
  search,
  settings,
  workspaces,
}: {
  readonly scope: string;
  readonly width: number;
  readonly home: () => void;
  readonly search: () => void;
  readonly settings: () => void;
  readonly workspaces?: () => void;
}) {
  return (
    <box
      flexDirection="row"
      flexGrow={1}
      gap={1}
      height={1}
      justifyContent="space-between"
    >
      <box
        flexDirection="row"
        flexShrink={1}
        gap={width > 52 ? 3 : 1}
        minWidth={0}
      >
        <Action
          active
          color={roomTheme().colors.accent}
          label={width >= 38 ? "◒ marbles" : "◒"}
          onAction={home}
          value=""
        />
        {workspaces ? (
          <Action
            color={roomTheme().colors.mutedForeground}
            id="nav:workspaces"
            label={`${scope} ▾`}
            onAction={workspaces}
            truncate
            value=""
          />
        ) : (
          <text fg={roomTheme().colors.foreground} truncate wrapMode="none">
            {scope}
          </text>
        )}
      </box>
      <box flexDirection="row" flexShrink={0} gap={width >= 48 ? 3 : 1}>
        <Action
          color={roomTheme().colors.mutedForeground}
          id="nav:search"
          label={width >= 38 ? "Search  ⌘K" : "⌘K"}
          onAction={search}
          value=""
        />
        <Action
          color={roomTheme().colors.mutedForeground}
          id="nav:settings"
          label={width >= 48 ? "⚙ Settings" : "⚙"}
          onAction={settings}
          value=""
        />
      </box>
    </box>
  );
}

export function Detail({
  item,
  focused,
}: {
  readonly item: ListItem;
  readonly focused: boolean;
}) {
  return (
    <scrollbox
      flexGrow={1}
      focused={focused}
      scrollX={false}
      wrapperOptions={{ flexBasis: 0 }}
    >
      <box flexShrink={0} gap={1}>
        <text fg={roomTheme().colors[item.color]}>
          <strong>
            {item.mark} {item.title}
          </strong>
        </text>
        <text fg={roomTheme().colors.mutedForeground}>{item.meta}</text>
        <text fg={roomTheme().colors.foreground} wrapMode="word">
          {item.post?.body ?? item.note}
        </text>
        {item.post?.lines.map((line, index) => (
          <text
            fg={roomTheme().colors[item.color]}
            key={`${index}-${line}`}
            wrapMode="word"
          >
            {line}
          </text>
        ))}
      </box>
    </scrollbox>
  );
}

export function CommandMenu<T extends ListItem>({
  query,
  onQuery,
  peek,
  selecting,
  limited,
  unavailable,
  scopes,
  focused,
  ...list
}: ListProps<T> & {
  readonly query: string;
  readonly onQuery: (value: string) => void;
  readonly peek?: boolean;
  readonly selecting?: boolean;
  readonly limited?: boolean;
  readonly unavailable?: string;
  readonly scopes?: boolean;
  readonly focused: boolean;
}) {
  const title = limited
    ? " Search · partial inventory · open page for all "
    : " Search ";
  const previewKey = selecting ? "Space" : "Tab";
  const size = Math.max(1, Math.min(scopes ? 54 : 78, list.width - 2));
  const available = Math.max(4, list.height - 1);
  const height = Math.min(
    available,
    Math.max(6, Math.min(21, list.height - 2))
  );
  const warning = unavailable && height >= 5;
  const showHints = height >= (warning ? 6 : 5);
  const resultsHeight = height - 3 - (warning ? 1 : 0) - (showHints ? 1 : 0);
  const heading =
    unavailable && !warning ? ` Unavailable · ${unavailable} ` : title;
  return (
    <box
      alignItems={scopes ? "flex-start" : "center"}
      height={Math.max(1, list.height - 1)}
      left={0}
      position="absolute"
      top={1}
      width={list.width}
      zIndex={40}
    >
      <box
        backgroundColor={roomTheme().colors.background}
        border
        borderColor={roomTheme().border.focusColor}
        borderStyle={roomTheme().border.style}
        height={height}
        paddingX={1}
        title={scopes ? " Workspace " : heading}
        width={size}
      >
        <TextInput
          backgroundColor={roomTheme().colors.muted}
          cursorColor={roomTheme().colors.primary}
          focused={!peek && focused}
          focusedBackgroundColor={roomTheme().colors.muted}
          onInput={onQuery}
          placeholder={
            scopes ? "Filter workspaces" : "Pages, runs, steps and resources…"
          }
          value={query}
        />
        {warning && (
          <text
            fg={roomTheme().colors.warning}
            flexShrink={0}
            height={1}
            truncate
            wrapMode="none"
          >
            Unavailable · {unavailable}
          </text>
        )}
        {peek && list.selected ? (
          <Detail
            focused={focused}
            item={list.selected}
            key={list.selected.key}
          />
        ) : (
          <RoomList {...list} compact height={resultsHeight} width={size - 4} />
        )}
        {showHints && (
          <text
            fg={roomTheme().colors.mutedForeground}
            height={1}
            truncate
            wrapMode="none"
          >
            {peek
              ? "Space back  ↵ open"
              : `↑↓ select   ↵ open   ${previewKey} peek   Esc close`}
          </text>
        )}
      </box>
    </box>
  );
}
