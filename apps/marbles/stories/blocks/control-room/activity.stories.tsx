import { defineStories, story } from "textbook-sh";
import { Section } from "~/components/blocks/control-room/section";
import { pageRows } from "~/tui/state/control-room/pages";
import { ACTIVITY_FILTER_LABELS } from "~/tui/state/control-room/rows";
import { controlSnapshot as snapshot } from "../../fixtures/control-room";
import { ignore, renderFrame } from "../../frame";

export default defineStories({
  component: "Section",
  description:
    "Control Room Activity feed section, including approval cards and expanded results.",
  title: "Blocks/Activity",
});

function activity(width: number, height: number, index?: number) {
  const rows = pageRows("activity", snapshot, false, []);
  const selected = rows[index ?? 0];
  return (renderer: Parameters<typeof renderFrame>[0]) =>
    renderFrame(
      renderer,
      <Section
        active
        empty="No posts"
        expanded={index === undefined ? undefined : selected?.key}
        filters={ACTIVITY_FILTER_LABELS}
        height={height}
        onFilter={ignore}
        open={ignore}
        prefix="post"
        rows={rows}
        selected={selected}
        thread
        title="Activity"
        width={width}
      />,
      { height, padded: false, width }
    );
}

export const Thread = story({
  description: "Wide Activity list with filter strip and pending approvals.",
  name: "Activity",
  render: activity(74, 22),
});

export const Request = story({
  description: "Expanded approval request in a narrow column.",
  name: "Approval · narrow",
  render: activity(44, 15, 0),
});

export const Result = story({
  description: "Expanded result post with step summary and attached media.",
  name: "Expanded result",
  render: activity(72, 24, 1),
});
