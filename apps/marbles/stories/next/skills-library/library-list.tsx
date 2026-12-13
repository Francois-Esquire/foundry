import type { BoxRenderable } from "@opentui/core";
import { useCallback, useState } from "react";
import { Panel } from "~/components/ui/panel";
import { theme } from "~/components/ui/theme";
import type { ProtoLibraryItem, WorkspaceScopeId } from "../types";
import { LibraryRow } from "./library-row";

const COMPACT_WIDTH = 58;

interface LibraryListProps {
  readonly active: boolean;
  readonly emptyMessage: string;
  readonly items: readonly ProtoLibraryItem[];
  readonly onSelectItem: (id: string) => void;
  readonly scope: WorkspaceScopeId;
  readonly selectedId: string | undefined;
  readonly title?: string;
}

export function LibraryList({
  active,
  emptyMessage,
  items,
  onSelectItem,
  scope,
  selectedId,
  title,
}: LibraryListProps) {
  const [measuredWidth, setMeasuredWidth] = useState(0);
  const measure = useCallback(function measureList(this: BoxRenderable) {
    setMeasuredWidth(this.width);
  }, []);
  const isNarrow = measuredWidth > 0 && measuredWidth < COMPACT_WIDTH;
  const itemCountLabel = items.length === 1 ? "item" : "items";
  const hint = isNarrow
    ? " j/k move · Enter inspect "
    : " j/k move · r launch ";

  return (
    <box
      flexDirection="column"
      flexGrow={1}
      minHeight={0}
      minWidth={0}
      onSizeChange={measure}
    >
      <Panel
        active={active}
        borderHint={hint}
        selectedId={selectedId ? `library:${selectedId}` : undefined}
        title={title ?? `Library · ${items.length} ${itemCountLabel}`}
      >
        <box flexDirection="column" gap={0} minWidth={0}>
          {items.length === 0 ? (
            <text fg={theme.colors.mutedForeground}>{emptyMessage}</text>
          ) : (
            items.map((item) => (
              <LibraryRow
                item={item}
                key={item.id}
                narrow={isNarrow}
                onSelect={onSelectItem}
                scope={scope}
                selected={item.id === selectedId}
              />
            ))
          )}
        </box>
      </Panel>
    </box>
  );
}
