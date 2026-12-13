import { theme } from "~/components/ui/theme";
import type { ListItem } from "./list";

export function Ribbon({
  items,
  width,
  selected,
}: {
  readonly items: readonly ListItem[];
  readonly width: number;
  readonly selected?: ListItem;
}) {
  const total = items.reduce(
    (totalAmount, item) => totalAmount + Math.max(0, item.amount ?? 0),
    0
  );
  if (!total) {
    return null;
  }
  let sum = 0;
  return (
    <text height={1} wrapMode="none">
      {items.map((item) => {
        const left = Math.round((width * sum) / total);
        sum += Math.max(0, item.amount ?? 0);
        const span = Math.round((width * sum) / total) - left;
        if (!span) {
          return null;
        }
        const mark = selected === item ? "█" : "━";
        return (
          <span fg={theme.colors[item.color]} key={item.key}>
            {mark.repeat(span)}
          </span>
        );
      })}
    </text>
  );
}
