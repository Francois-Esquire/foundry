import type { ReactNode } from "react";
import { theme } from "~/components/ui/theme";

const SPLIT_MIN_WIDTH = 78;
const SPLIT_MIN_HEIGHT = 17;
const WIDE_GUTTER_WIDTH = 92;
const SIDE_RATIO = 0.36;
const SPACED_MIN_HEIGHT = 15;
const GLOBAL_BAND_MIN_HEIGHT = 21;
const RIBBON_MIN_HEIGHT = 14;
const SUMMARY_MIN_HEIGHT = 12;
const COMPACT_INNER_THRESHOLD = 5;
const SPACIOUS_SECTION_MIN_HEIGHT = 10;
const FOOTER_HELP_MIN_WIDTH = 96;

export interface RoomLayoutOptions {
  readonly hasRibbon?: boolean;
  readonly hasSummary?: boolean;
  readonly home?: boolean;
  readonly projectCount?: number;
  readonly warning?: boolean;
}

export interface RoomLayoutMetrics {
  readonly compact: boolean;
  readonly feed: number;
  readonly globalBand: boolean;
  readonly gutter: number;
  readonly listHeight: number;
  readonly listInnerHeight: number;
  readonly showFooterHelp: boolean;
  readonly showRibbon: boolean;
  readonly showSummary: boolean;
  readonly side: number;
  readonly spaced: boolean;
  readonly spaciousSection: boolean;
  readonly split: boolean;
}

export function roomLayout(
  width: number,
  height: number,
  options: RoomLayoutOptions = {}
): RoomLayoutMetrics {
  const {
    hasRibbon = false,
    hasSummary = false,
    home = false,
    projectCount = 0,
    warning = false,
  } = options;
  const split = width >= SPLIT_MIN_WIDTH && height >= SPLIT_MIN_HEIGHT;
  const side = Math.floor(width * SIDE_RATIO);
  const gutter = width >= WIDE_GUTTER_WIDTH ? 3 : 2;
  const feed = split ? width - side - 2 * gutter - 1 : width;

  const spaced = height >= SPACED_MIN_HEIGHT;
  const globalBand =
    home && projectCount > 1 && height >= GLOBAL_BAND_MIN_HEIGHT;
  const deliveryRows = home ? 2 : 0;
  const gaps = spaced ? 1 + Number(home) + Number(globalBand) : 0;
  const showRibbon = !home && height >= RIBBON_MIN_HEIGHT && hasRibbon;
  const showSummary =
    !home && (warning || (height >= SUMMARY_MIN_HEIGHT && hasSummary));
  const listHeight = Math.max(
    1,
    height -
      deliveryRows -
      gaps -
      (globalBand ? 2 : 0) -
      (showRibbon ? 1 : 0) -
      (showSummary ? 1 : 0)
  );
  const compact = listHeight - 2 < COMPACT_INNER_THRESHOLD;
  const spaciousSection = listHeight >= SPACIOUS_SECTION_MIN_HEIGHT;
  const listInnerHeight = Math.max(1, listHeight - (spaciousSection ? 3 : 2));
  const showFooterHelp = width >= FOOTER_HELP_MIN_WIDTH;

  return {
    compact,
    feed,
    globalBand,
    gutter,
    listHeight,
    listInnerHeight,
    showFooterHelp,
    showRibbon,
    showSummary,
    side,
    spaced,
    spaciousSection,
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
      <box border={["left"]} borderColor={theme.border.color} width={1} />
      <box width={layout.side}>{secondary}</box>
    </box>
  );
}
