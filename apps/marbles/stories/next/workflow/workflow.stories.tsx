import type { BoxRenderable } from "@opentui/core";
import { useCallback, useState } from "react";
import { defineStories, story } from "textbook-sh";
import { type Replay, ReplayKeys } from "../../views/replay-keys";
import { useFeed } from "../activity-feed/use-feed";
import { ink } from "../control/ink";
import { renderResponsive } from "../responsive-frame";
import {
  currentRun,
  previousRun,
  push,
  type RunId,
  review,
  verify,
} from "./docs-refresh";
import { useDocsRefresh } from "./use-docs-refresh";
import { Workflow } from "./workflow";

function Example({ initial, step }: { initial: RunId; step?: number }) {
  const [size, setSize] = useState({ height: 30, width: 76 });
  const measure = useCallback(function resize(this: BoxRenderable) {
    setSize({ height: this.height, width: this.width });
  }, []);
  const feed = useFeed(false, "foundry");
  const demo = useDocsRefresh(feed);
  return (
    <box backgroundColor={ink.base} height="100%" paddingX={1} width="100%">
      <box height="100%" onSizeChange={measure} width="100%">
        <text fg={ink.paper} flexShrink={0}>
          <span fg={ink.live}>◒ </span>
          <strong>marbles</strong>
          <span fg={ink.result}> foundry</span>
        </text>
        <Workflow demo={demo} initial={initial} initialStep={step} {...size} />
      </box>
    </box>
  );
}
function example(
  name: string,
  description: string,
  initial: RunId,
  step?: number,
  replay?: Replay
) {
  return story({
    description,
    name,
    render: (renderer) =>
      renderResponsive(
        renderer,
        <ReplayKeys replay={replay}>
          <Example initial={initial} step={step} />
        </ReplayKeys>
      ),
  });
}
export default defineStories({
  component: "Workflow",
  description:
    "R-214 is one Docs Refresh run. Test examples and Review diff are sibling steps. R-207 shows an earlier, completed execution.",
  title: "Next/Workflow",
});
export const Run = example(
  "Run",
  "Both checks share the second track. ↑↓ selects a step, Enter opens it, and r switches runs.",
  currentRun
);
export const Step = example(
  "Step thread",
  "Press s to steer, Esc to keep a draft, d for the diff, t for tools, and p to simulate passing tests.",
  currentRun,
  verify
);
export const Review = example(
  "Review diff",
  "Inspect with d, then 1 to approve once or 2 to hold. Switch steps with ←→.",
  currentRun,
  review
);
export const Completed = example(
  "Completed run",
  "Inspect the previous execution. Press r to return to the active run.",
  previousRun
);

export const Read = example(
  "Read flags",
  "Researcher · inspect the starting request and expand flags.json with t.",
  currentRun,
  0,
  { keys: ["t"], shows: "description changed" }
);
export const Write = example(
  "Write diff",
  "Writer · inspect the change and follow either branch.",
  currentRun,
  1,
  { keys: ["d"], shows: "Select a registered workspace" }
);
export const Steering = example(
  "Steering",
  "Verifier · inspect the examples and type guidance. Enter submits to the simulated step only.",
  currentRun,
  verify,
  { keys: ["t", "s"], shows: "Send ↵" }
);
export const Push = example(
  "Push",
  "Operator · follow the two prerequisites. Verify with p in Test examples and approve with 1 in Review diff.",
  currentRun,
  push
);
