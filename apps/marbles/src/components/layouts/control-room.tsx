import type { ReactNode } from "react";
import { roomTheme } from "~/components/ui/theme";

export function roomLayout(width: number, height: number) {
  const split = width >= 78 && height >= 17;
  const side = Math.floor(width * 0.36);
  const gutter = width >= 92 ? 3 : 2;
  return {
    feed: split ? width - side - 2 * gutter - 1 : width,
    gutter,
    side,
    split,
  };
}
export function RoomLayout({
  width,
  height,
  side,
  primary,
  secondary,
}: {
  readonly width: number;
  readonly height: number;
  readonly side: boolean;
  readonly primary: ReactNode;
  readonly secondary: ReactNode;
}) {
  const layout = roomLayout(width, height);
  if (!layout.split) {
    return side ? secondary : primary;
  }
  return (
    <box
      flexDirection="row"
      flexGrow={1}
      gap={layout.gutter}
      minHeight={0}
      overflow="hidden"
    >
      <box width={layout.feed}>{primary}</box>
      <box border={["left"]} borderColor={roomTheme().border.color} width={1} />
      <box width={layout.side}>{secondary}</box>
    </box>
  );
}
