import { defineStories, story } from "textbook-sh";
import { Ribbon } from "~/components/blocks/control-room/ribbon";
import { Section } from "~/components/blocks/control-room/section";
import { Delivery } from "~/components/blocks/control-room/summary";
import { pageRows } from "~/tui/state/control-room/pages";
import { inProgress } from "~/tui/state/control-room/rows";
import { liveResources } from "~/tui/state/control-room/summary";
import { dashboardMetrics } from "~/tui/state/dashboard-metrics";
import { controlSnapshot as snapshot } from "../../fixtures/control-room";
import { ignore, renderFrame } from "../../frame";

export default defineStories({
  component: "Delivery, Section, Ribbon",
  description:
    "Control Room top delivery strip, In progress column, and proportional cost ribbon.",
  title: "Blocks/Delivery",
});

export const Summary = story({
  description:
    "Dashboard delivery strip with run counts, live resources, and spend.",
  name: "Delivery",
  render: (renderer) =>
    renderFrame(
      renderer,
      <Delivery
        metrics={dashboardMetrics(snapshot)}
        openAgents={ignore}
        openUsage={ignore}
        resources={liveResources(snapshot)}
        spendScope=""
        width={112}
      />,
      { height: 2, padded: false, width: 112 }
    ),
});

export const Progress = story({
  description: "Active runs and upcoming schedules in the In progress column.",
  name: "In progress",
  render: (renderer) =>
    renderFrame(
      renderer,
      <Section
        active
        empty="No work"
        height={18}
        open={ignore}
        prefix="work"
        rows={inProgress(snapshot)}
        title="In progress"
        width={45}
      />,
      { height: 18, padded: false, width: 45 }
    ),
});

export const CostShare = story({
  description:
    "Proportional spend ribbon shared by Cost drivers, Run spend, and Project mix.",
  name: "Cost ribbon",
  render: (renderer) => {
    const items = pageRows("costs", snapshot, false, []);
    return renderFrame(
      renderer,
      <Ribbon items={items} selected={items[0]} width={80} />,
      { height: 1, padded: false, width: 80 }
    );
  },
});
