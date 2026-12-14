import { Action } from "~/components/ui/action";
import { theme } from "~/components/ui/theme";
import { type ListItem, type ListProps, RoomList } from "./list";

export function Section<T extends ListItem>({
  title,
  filters,
  filter = 0,
  onFilter,
  active,
  spacious: spaciousProp,
  innerHeight,
  ...list
}: ListProps<T> & {
  readonly title: string;
  readonly filters?: readonly string[];
  readonly filter?: number;
  readonly onFilter?: (index: number) => void;
  readonly active: boolean;
  readonly spacious?: boolean;
  readonly innerHeight?: number;
}) {
  const spacious = spaciousProp ?? list.height >= 10;
  const contentHeight =
    innerHeight ?? Math.max(1, list.height - (spacious ? 3 : 2));
  return (
    <box flexGrow={1} minHeight={0}>
      <box flexDirection="row" height={1} justifyContent="space-between">
        <text
          fg={active ? theme.colors.foreground : theme.colors.mutedForeground}
          truncate
          wrapMode="none"
        >
          <strong>{title}</strong>{" "}
          <span fg={theme.colors.mutedForeground}>{list.rows.length}</span>
        </text>
        {filters && filters.length > 0 && list.width < 62 && (
          <text fg={theme.colors.primary}>‹ {filters[filter]} ›</text>
        )}
      </box>
      {filters && filters.length > 0 && onFilter && list.width >= 62 && (
        <box flexDirection="row" gap={2} height={1}>
          {filters.map((label, index) => (
            <Action
              active={index === filter}
              color={
                index === filter
                  ? theme.colors.info
                  : theme.colors.mutedForeground
              }
              key={label}
              label={label}
              onAction={onFilter}
              value={index}
            />
          ))}
        </box>
      )}
      <box flexGrow={1} marginTop={spacious ? 1 : 0} minHeight={0}>
        <RoomList {...list} height={contentHeight} />
      </box>
    </box>
  );
}
