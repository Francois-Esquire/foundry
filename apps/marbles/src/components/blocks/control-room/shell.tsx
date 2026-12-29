import { Action } from "~/components/ui/action";
import { TextInput } from "~/components/ui/text-input";
import { theme } from "~/components/ui/theme";
import { type ListItem, type ListProps, RoomList } from "./list";

export interface HeaderDestinations<Id extends string> {
  readonly current?: Id;
  readonly items: readonly { readonly id: Id; readonly label: string }[];
  readonly open: (id: Id) => void;
}

const DESTINATIONS_MIN_WIDTH = 110;

function DestinationTabs<Id extends string>({
  current,
  items,
  open,
}: HeaderDestinations<Id>) {
  return (
    <box flexDirection="row" flexShrink={0} gap={2}>
      {items.map((item) => (
        <Action
          active={item.id === current}
          id={`nav:${item.id}`}
          key={item.id}
          label={item.label}
          onAction={open}
          value={item.id}
        />
      ))}
    </box>
  );
}

export function RoomHeader<Id extends string>({
  scope,
  width,
  home,
  search,
  settings,
  workspaces,
  destinations,
}: {
  readonly destinations?: HeaderDestinations<Id>;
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
          color={theme.colors.accent}
          label={width >= 38 ? "◒ marbles" : "◒"}
          onAction={home}
          value=""
        />
        {workspaces ? (
          <Action
            color={theme.colors.mutedForeground}
            id="nav:workspaces"
            label={`${scope} ▾`}
            onAction={workspaces}
            truncate
            value=""
          />
        ) : (
          <text fg={theme.colors.foreground} truncate wrapMode="none">
            {scope}
          </text>
        )}
      </box>
      {destinations && width >= DESTINATIONS_MIN_WIDTH && (
        <DestinationTabs {...destinations} />
      )}
      <box flexDirection="row" flexShrink={0} gap={width >= 48 ? 3 : 1}>
        <Action
          color={theme.colors.mutedForeground}
          id="nav:search"
          label={width >= 38 ? "Search  ⌘K" : "⌘K"}
          onAction={search}
          value=""
        />
        <Action
          color={theme.colors.mutedForeground}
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
        <text fg={theme.colors[item.color]}>
          <strong>
            {item.mark} {item.title}
          </strong>
        </text>
        <text fg={theme.colors.mutedForeground}>{item.meta}</text>
        <text fg={theme.colors.foreground} wrapMode="word">
          {item.post?.body ?? item.note}
        </text>
        {item.post?.lines.map((line, index) => (
          <text
            fg={theme.colors[item.color]}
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

export function commandMenuSize(viewportHeight: number, unavailable: boolean) {
  const height = Math.min(
    Math.max(4, viewportHeight - 1),
    Math.max(6, Math.min(21, viewportHeight - 2))
  );
  const warning = unavailable && height >= 5;
  const showHints = height >= (warning ? 6 : 5);
  const resultsHeight = height - 3 - (warning ? 1 : 0) - (showHints ? 1 : 0);
  return { height, resultsHeight, showHints, warning };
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
  const { height, resultsHeight, showHints, warning } = commandMenuSize(
    list.height,
    Boolean(unavailable)
  );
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
        backgroundColor={theme.colors.background}
        border
        borderColor={theme.border.focusColor}
        borderStyle={theme.border.style}
        height={height}
        paddingX={1}
        title={scopes ? " Workspace " : heading}
        width={size}
      >
        <TextInput
          backgroundColor={theme.colors.muted}
          cursorColor={theme.colors.primary}
          focused={!peek && focused}
          focusedBackgroundColor={theme.colors.muted}
          onInput={onQuery}
          placeholder={
            scopes ? "Filter workspaces" : "Pages, runs, steps and resources…"
          }
          value={query}
        />
        {warning && (
          <text
            fg={theme.colors.warning}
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
            fg={theme.colors.mutedForeground}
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
