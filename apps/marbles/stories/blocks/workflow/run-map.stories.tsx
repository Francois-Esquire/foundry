import { defineStories, story } from "textbook-sh";
import { WorkflowMap } from "~/components/blocks/workflow/run-map";
import { workflowModel } from "~/tui/state/control-room/workflow";
import { controlSnapshot as snapshot } from "../../fixtures/control-room";
import { fixtureRun } from "../../fixtures/inspector";
import { ignore, renderFrame } from "../../frame";

export default defineStories({
  component: "WorkflowMap",
  description: "Workflow run timeline and step track map.",
  title: "Blocks/Workflow Map",
});

const [runningRun] = snapshot.runs;
if (!runningRun) {
  throw new Error("Missing run fixture");
}

const failedRun = fixtureRun("run-103", snapshot);

export const RunMap = story({
  description: "Wide workflow map with live work column and step timing bars.",
  name: "Workflow map",
  render: (renderer) =>
    renderFrame(
      renderer,
      <WorkflowMap
        {...workflowModel(runningRun)}
        height={20}
        open={ignore}
        width={94}
      />,
      { height: 20, padded: false, width: 94 }
    ),
});

export const CompactMap = story({
  description: "Workflow map at 58 columns, hiding the live work column.",
  name: "Workflow map · narrow",
  render: (renderer) =>
    renderFrame(
      renderer,
      <WorkflowMap
        {...workflowModel(runningRun)}
        height={16}
        open={ignore}
        width={58}
      />,
      { height: 16, padded: false, width: 58 }
    ),
});

export const FailedMap = story({
  description: "Workflow map for a failed run with its error banner.",
  name: "Workflow map · failed",
  render: (renderer) =>
    renderFrame(
      renderer,
      <WorkflowMap
        {...workflowModel(failedRun)}
        height={18}
        open={ignore}
        width={88}
      />,
      { height: 18, padded: false, width: 88 }
    ),
});
