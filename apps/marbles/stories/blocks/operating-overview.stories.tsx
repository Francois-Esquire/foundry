import { defineStories, story } from "textbook-sh";
import {
  UsageBreakdown,
  type UsageBreakdownView,
} from "~/components/blocks/operating-overview";
import { usageBreakdown } from "~/tui/state/usage-format";
import { dashboardSnapshot } from "../fixtures/snapshot";
import { renderFrame } from "../frame";

const usage = dashboardSnapshot.usage
  ? usageBreakdown(dashboardSnapshot.usage)
  : undefined;

const partialUsage: UsageBreakdownView | undefined = usage && {
  ...usage,
  outsideRuns: "~$0.0094",
  recovered: 4,
  unattributed: 2,
  unreadable: 3,
  unsaved: 1,
};

const singleUsage: UsageBreakdownView | undefined = usage && {
  ...usage,
  recovered: 1,
  unattributed: 1,
  unreadable: 1,
  unsaved: 1,
};

export default defineStories({
  component: "UsageBreakdown",
  description:
    "Workspace usage totals broken down by workflow and by agent, including partial-accounting warnings.",
  title: "Blocks/Usage Breakdown",
});

export const Usage = story({
  description:
    "The workspace total, then cost and tokens by workflow and by agent.",
  name: "Usage",
  render: (renderer) =>
    renderFrame(renderer, <UsageBreakdown active usage={usage} />, {
      height: 20,
      width: 64,
    }),
});

export const UsagePartial = story({
  description:
    "Usage outside runs and all four warnings: unreadable, recovered, unattributed, and unsaved turns.",
  name: "Usage partial",
  render: (renderer) =>
    renderFrame(renderer, <UsageBreakdown active usage={partialUsage} />, {
      height: 30,
      width: 64,
    }),
});

export const UsageSingle = story({
  description: "Each warning with a count of one, worded in the singular.",
  name: "Usage partial · one of each",
  render: (renderer) =>
    renderFrame(renderer, <UsageBreakdown active usage={singleUsage} />, {
      height: 30,
      width: 64,
    }),
});

export const UsageNarrow = story({
  description:
    "A narrow panel; each token line wraps at spaces and keeps its indent.",
  name: "Usage narrow",
  render: (renderer) =>
    renderFrame(renderer, <UsageBreakdown active usage={usage} />, {
      height: 26,
      width: 40,
    }),
});

export const UsageEmptyGroups = story({
  description: "A total with no workflow or agent breakdown recorded.",
  name: "Usage empty groups",
  render: (renderer) =>
    renderFrame(
      renderer,
      <UsageBreakdown
        active
        usage={{
          byAgent: [],
          byWorkflow: [],
          recovered: 0,
          total: { cost: "no usage recorded", tokens: "0 tokens" },
          unattributed: 0,
          unreadable: 0,
          unsaved: 0,
        }}
      />,
      { height: 12, width: 64 }
    ),
});

export const UsageNotRecorded = story({
  description: "A host that does not record usage.",
  name: "Usage not recorded",
  render: (renderer) =>
    renderFrame(renderer, <UsageBreakdown active={false} />, {
      height: 5,
      width: 64,
    }),
});

export const UsageInactive = story({
  description:
    "The breakdown while another panel has focus; it does not scroll.",
  name: "Usage inactive",
  render: (renderer) =>
    renderFrame(renderer, <UsageBreakdown active={false} usage={usage} />, {
      height: 20,
      width: 64,
    }),
});
