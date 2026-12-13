import { SelectableRow } from "~/components/ui/selectable-row";
import { Text } from "~/components/ui/text";
import { theme } from "~/components/ui/theme";
import type { LibraryKind, ProtoLibraryItem, WorkspaceScopeId } from "../types";

const KIND_WIDTH = 8;

export function kindColor(kind: LibraryKind): string {
  const colors: Readonly<Record<LibraryKind, string>> = {
    agent: theme.colors.info,
    skill: theme.colors.accent,
    trigger: theme.colors.secondary,
    workflow: theme.colors.primary,
  };
  return colors[kind];
}

function itemScopeBadge(
  item: ProtoLibraryItem,
  scope: WorkspaceScopeId
): string | undefined {
  if (item.scope === "global") {
    return "Global";
  }
  if (scope === "all") {
    return item.workspaceName;
  }
  return undefined;
}

interface LibraryRowProps {
  readonly item: ProtoLibraryItem;
  readonly narrow: boolean;
  readonly onSelect: (id: string) => void;
  readonly scope: WorkspaceScopeId;
  readonly selected: boolean;
}

export function LibraryRow({
  item,
  narrow,
  onSelect,
  scope,
  selected,
}: LibraryRowProps) {
  const scopeBadge = itemScopeBadge(item, scope);
  const hint = item.model ?? item.schedule;

  return (
    <SelectableRow
      id={`library:${item.id}`}
      onSelect={onSelect}
      selected={selected}
      value={item.id}
    >
      <text
        fg={kindColor(item.kind)}
        flexShrink={0}
        width={KIND_WIDTH}
        wrapMode="none"
      >
        {item.kind}
      </text>
      <Text flexGrow={1} flexShrink={1} minWidth={0} truncate wrapMode="none">
        {selected ? <strong>{item.name}</strong> : item.name}
      </Text>
      {scopeBadge && (
        <text
          fg={
            item.scope === "global"
              ? theme.colors.accent
              : theme.colors.mutedForeground
          }
          flexShrink={0}
          wrapMode="none"
        >
          {scopeBadge}
        </text>
      )}
      {!narrow && hint && (
        <text
          fg={theme.colors.mutedForeground}
          flexShrink={4}
          minWidth={0}
          truncate
          wrapMode="none"
        >
          {hint}
        </text>
      )}
    </SelectableRow>
  );
}
