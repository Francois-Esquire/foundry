/* @jsxImportSource @opentui/react */

import type { ReactNode } from "react";
import { useMemo } from "react";

import { theme } from "~/components/ui/theme";
import { Words } from "~/components/ui/words";

interface KeyValueItem {
  color?: string;
  key: string;
  value: ReactNode;
  wholeWords?: boolean;
}

export interface KeyValueProps {
  items: readonly KeyValueItem[];
  keyColor?: string;
  keyWidth?: number;
  separator?: string;
  valueColor?: string;
}

export const KeyValue = ({
  items,
  keyWidth,
  separator = ":",
  keyColor,
  valueColor,
}: KeyValueProps) => {
  const resolvedKeyWidth = useMemo(() => {
    if (keyWidth !== undefined) {
      return keyWidth;
    }
    let max = 0;
    for (const item of items) {
      max = Math.max(max, item.key.length);
    }
    return max + 1;
  }, [items, keyWidth]);

  const resolvedKeyColor = keyColor ?? theme.colors.mutedForeground;
  const resolvedValueColor = valueColor ?? theme.colors.foreground;

  return (
    <box flexDirection="column" flexShrink={0}>
      {items.map((item, index) => {
        const paddedKey = item.key.padEnd(resolvedKeyWidth, " ");
        return (
          <box
            flexDirection="row"
            flexShrink={0}
            gap={1}
            key={`${index}:${item.key}`}
          >
            <text fg={resolvedKeyColor} flexShrink={0}>
              {paddedKey}
            </text>
            <text fg={resolvedKeyColor} flexShrink={0}>
              {separator}
            </text>
            {item.wholeWords && typeof item.value === "string" ? (
              <Words fg={item.color ?? resolvedValueColor}>{item.value}</Words>
            ) : (
              <text fg={item.color ?? resolvedValueColor}>{item.value}</text>
            )}
          </box>
        );
      })}
    </box>
  );
};
