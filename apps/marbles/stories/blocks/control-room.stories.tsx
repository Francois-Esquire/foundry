import { defineStories, story } from "textbook-sh";
import { Ribbon } from "~/components/blocks/control-room/ribbon";
import { Section } from "~/components/blocks/control-room/section";
import { Delivery } from "~/components/blocks/control-room/summary";
import { WorkflowMap } from "~/components/blocks/workflow/run-map";
import { filters, inProgress, pageRows } from "~/tui/state/control-room/rows";
import { liveResources } from "~/tui/state/control-room/summary";
import { workflowModel } from "~/tui/state/control-room/workflow";
import { dashboardMetrics } from "~/tui/state/dashboard-metrics";
import { controlSnapshot as snapshot } from "../fixtures/control-room";
import { ignore, renderFrame } from "../frame";
export default defineStories({
  component: "Control Room",
  description: "Individual production blocks with fixed props and no shell.",
  title: "Blocks/Control Room",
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
        filters={filters}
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
export const Thread = story({ name: "Activity", render: activity(74, 22) });
export const Request = story({
  name: "Approval · narrow",
  render: activity(44, 15, 0),
});
export const Result = story({
  name: "Expanded result",
  render: activity(72, 24, 1),
});
export const Summary = story({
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
export const RunMap = story({
  name: "Workflow map",
  render: (renderer) => {
    const [run] = snapshot.runs;
    if (!run) {
      throw new Error("Missing run fixture");
    }
    return renderFrame(
      renderer,
      <WorkflowMap
        {...workflowModel(run)}
        height={20}
        open={ignore}
        width={94}
      />,
      { height: 20, padded: false, width: 94 }
    );
  },
});
