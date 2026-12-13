import { defineStories, story } from "textbook-sh";
import { RoomLayout, roomLayout } from "~/components/layouts/control-room";
import { theme } from "~/components/ui/theme";
import { renderFrame } from "../frame";
import { Slot } from "./slot";

export default defineStories({
  component: "RoomLayout",
  description:
    "Control Room dashboard split layout: side-by-side Activity and In progress when wide, or the focused column alone when narrow.",
  title: "Layouts/Control Room",
});

function arranged({
  height,
  side,
  width,
}: {
  readonly height: number;
  readonly side: boolean;
  readonly width: number;
}) {
  const layout = roomLayout(width, height, { home: true });
  return (renderer: Parameters<typeof renderFrame>[0]) =>
    renderFrame(
      renderer,
      <RoomLayout
        height={height}
        primary={
          <Slot
            detail={
              layout.split
                ? `primary · ${layout.feed} columns`
                : `primary · full width (${width} columns)`
            }
            label="Activity"
            tone={theme.colors.accent}
          />
        }
        secondary={
          <Slot
            detail={
              layout.split
                ? `secondary · ${layout.side} columns`
                : `secondary · full width (${width} columns)`
            }
            label="In progress"
            tone={theme.colors.info}
          />
        }
        side={side}
        width={width}
      />,
      { height, padded: false, width }
    );
}

export const WideSplit = story({
  description:
    "Wide Control Room at 112 × 22 showing Activity beside In progress with a 3-column gutter.",
  name: "Wide · split",
  render: arranged({ height: 22, side: false, width: 112 }),
});

export const MediumSplit = story({
  description:
    "Medium Control Room at 84 × 20 showing the split layout with a 2-column gutter.",
  name: "Medium · split",
  render: arranged({ height: 20, side: false, width: 84 }),
});

export const NarrowActivity = story({
  description:
    "Narrow Control Room at 68 × 22 focusing the primary Activity column.",
  name: "Narrow · Activity focus",
  render: arranged({ height: 22, side: false, width: 68 }),
});

export const NarrowInProgress = story({
  description:
    "Narrow Control Room at 68 × 22 after Tab switches focus to In progress.",
  name: "Narrow · In progress focus",
  render: arranged({ height: 22, side: true, width: 68 }),
});

export const ShortTerminal = story({
  description:
    "Below 17 rows, RoomLayout drops the split and shows only the active column.",
  name: "Short · single column",
  render: arranged({ height: 14, side: false, width: 100 }),
});
