import type { ChannelMessage } from "@foundry/workflows/channels";
import { defineStories, story } from "textbook-sh";
import type { InventoryLoader } from "~/tui/state/control-room/inventory";
import {
  type Page,
  pageOrder,
  pages,
} from "~/tui/state/control-room/navigation";
import type { RunActions } from "~/tui/state/run-actions";
import type { HostedWorkspace } from "~/tui/state/use-dashboard";
import { DashboardView } from "~/tui/views/dashboard";
import { controlSnapshot, resources } from "../fixtures/control-room";
import { sampleReport } from "../fixtures/provider-usage";
import { ignore, renderFrame } from "../frame";
import { type Replay, ReplayKeys } from "./replay-keys";

export default defineStories({
  component: "DashboardView",
  description:
    "Production terminal with a local sample client. Use Ctrl+K to navigate. Actions stay inside this story.",
  title: "Views/Control Room",
});
const done = () => Promise.resolve();
const report = () => Promise.resolve(sampleReport);
const hosted: HostedWorkspace = {
  state: "ready",
  workspaces: ["foundry", "handbook"].map((name) => ({
    config: `/work/${name}/.foundry/marbles`,
    id: `ws-${name}`,
    root: `/work/${name}`,
    state: "ready",
  })),
};
const inventory: InventoryLoader = (kind) =>
  Promise.resolve(
    resources.filter((item) => {
      if (item.kind === "Agent") {
        return kind === "agents";
      }
      if (item.kind === "Artifact") {
        return kind === "artifacts";
      }
      return kind === "infrastructure";
    })
  );
const actions: RunActions = {
  cancel: done,
  pause: done,
  resume: done,
  send: done,
  stream: () =>
    new ReadableStream<ChannelMessage>({
      start(controller) {
        controller.enqueue({
          _tag: "chunk",
          chunk: {
            at: "2026-09-22T14:32:08Z",
            path: ["write"],
            payload: {
              kind: "text",
              text: "Reading docs/cli.md\nFound 4 flags without descriptions.\nWriting the flags table.",
            },
            stepId: "write",
          },
        });
      },
    }),
};
const menu = { ctrl: true, name: "k", sequence: "\u000b" };
function screen(keys: Replay["keys"], shows: string, width = 112, height = 34) {
  const replay = { keys, shows };
  return (renderer: Parameters<typeof renderFrame>[0]) =>
    renderFrame(
      renderer,
      <ReplayKeys replay={replay}>
        <DashboardView
          actions={actions}
          controlRoom
          hosted={hosted}
          inventory={inventory}
          onAnswer={done}
          onClose={ignore}
          onProviderUsage={report}
          onSettings={done}
          snapshot={controlSnapshot}
          viewportHeight={height}
          viewportWidth={width}
        />
      </ReplayKeys>,
      { height, padded: false, width }
    );
}
function page(id: Page, shows: string = pages[id]) {
  const keys =
    id === "dashboard"
      ? []
      : [
          menu,
          ...pageOrder.slice(0, pageOrder.indexOf(id)).map(() => "down"),
          "enter",
        ];
  return story({
    description: `Open ${pages[id]} in the production shell.`,
    name: pages[id],
    render: screen(keys, shows),
  });
}
export const Dashboard = page("dashboard", "In progress");
export const Work = page("work");
export const Activity = page("activity");
export const Horizon = page("horizon");
export const Library = page("library");
export const Artifacts = page("artifacts", "cli.md");
export const Infrastructure = page("infrastructure", "Docs preview");
export const Agents = page("agents", "Documentation writer");
export const Usage = page("usage");
export const Costs = page("costs");
export const Tasks = page("tasks");
export const Mix = page("mix");
export const Insights = page("insights");
export const Compare = page("compare");
export const Accounts = page("accounts", "Provider Accounts");
export const Breakdown = page("breakdown", "Usage · every workflow");
export const Catalog = page("catalog", "Triggers");
export const Feed = page("feed", "Feed ·");
export const Logs = page("logs", "Logs · runs");
export const Settings = page("settings", "Theme: Dark");
export const Search = story({
  name: "Command menu",
  render: screen([menu], "Work"),
});
export const Workspace = story({
  name: "Workspace picker",
  render: screen(["w"], "handbook"),
});
export const Global = story({
  name: "Global dashboard",
  render: screen(["g"], "Global"),
});
export const Expanded = story({
  name: "Expanded result",
  render: screen(["down", "space"], "walkthrough.mp4"),
});
const run = ["tab", "enter"];
const step = [...run, "down", "down", "enter"];
export const Run = story({ name: "Run", render: screen(run, "Write changes") });
export const Facts = story({
  name: "Run details",
  render: screen([...run, "o"], "Observed steps"),
});
export const Step = story({
  name: "Step thread",
  render: screen(step, "Writing the flags table."),
});
export const Compact = story({
  name: "Dashboard · 60 × 16",
  render: screen([], "Activity", 60, 16),
});
export const SmallStep = story({
  name: "Step · 60 × 16",
  render: screen(step, "Writing the flags table.", 60, 16),
});
export const Help = story({
  name: "Keyboard help",
  render: screen(["?"], "Control Room"),
});
