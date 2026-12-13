import type { ChannelMessage } from "@foundry/workflows/channels";
import { useCallback, useState } from "react";
import { defineStories, story } from "textbook-sh";
import type { DashboardSnapshot, RunSnapshot } from "~/model/dashboard";
import type { JsonValue } from "~/model/json";
import type { Page } from "~/tui/state/control-room/navigation";
import { PAGE_ORDER, PAGES } from "~/tui/state/control-room/pages";
import type { Launcher, RunActions } from "~/tui/state/run-actions";
import type { HostedWorkspace } from "~/tui/state/use-dashboard";
import { DashboardView } from "~/tui/views/dashboard";
import { controlInventory, controlSnapshot } from "../fixtures/control-room";
import { scenarioSnapshot } from "../fixtures/inspector";
import { sampleReport } from "../fixtures/provider-usage";
import { ignore, renderFrame } from "../frame";
import { defineStory } from "../story";
import { type Replay, ReplayKeys, type StoryKey } from "./replay-keys";

export default defineStories({
  component: "DashboardView",
  description:
    "Production Control Room shell with deterministic local fixtures. Use Ctrl+K to navigate. Actions stay inside each story.",
  title: "Views/Control Room",
});

const done = () => Promise.resolve();
const report = () => Promise.resolve(sampleReport);
const SUBMIT: StoryKey = { ctrl: true, name: "return", sequence: "\r" };

const hosted: HostedWorkspace = {
  state: "ready",
  workspaces: ["foundry", "handbook"].map((name) => ({
    config: `/work/${name}/.foundry/marbles`,
    id: `ws-${name}`,
    root: `/work/${name}`,
    state: "ready",
  })),
};

const reloadingHosted: HostedWorkspace = {
  state: "reloading",
  workspaces: [
    {
      config: "/work/foundry/.foundry/marbles",
      id: "ws-foundry",
      root: "/work/foundry",
      state: "reloading",
    },
    {
      config: "/work/handbook/.foundry/marbles",
      id: "ws-handbook",
      root: "/work/handbook",
      state: "ready",
    },
  ],
};

const withNotices: DashboardSnapshot = {
  ...controlSnapshot,
  notices: [
    "Settings could not be read; using the dark theme.",
    "2 runs from an earlier session were closed out.",
  ],
};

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

const menu: StoryKey = { ctrl: true, name: "k", sequence: "\u000b" };

interface ScreenOptions {
  readonly height?: number;
  readonly hosted?: HostedWorkspace;
  readonly snapshot?: DashboardSnapshot;
  readonly width?: number;
}

function screen(
  keys: Replay["keys"],
  shows: string,
  options: ScreenOptions = {}
) {
  const {
    height = 34,
    hosted: workspaceHost = hosted,
    snapshot = controlSnapshot,
    width = 112,
  } = options;
  const replay = { keys, shows };
  return (renderer: Parameters<typeof renderFrame>[0]) =>
    renderFrame(
      renderer,
      <ReplayKeys replay={replay}>
        <DashboardView
          actions={actions}
          hosted={workspaceHost}
          inventory={controlInventory}
          onAnswer={done}
          onClose={ignore}
          onProviderUsage={report}
          onSettings={done}
          snapshot={snapshot}
          viewportHeight={height}
          viewportWidth={width}
        />
      </ReplayKeys>,
      { height, padded: false, width }
    );
}

function LaunchScenario({
  refuse,
  snapshot,
  width,
}: {
  readonly refuse: boolean;
  readonly snapshot: DashboardSnapshot;
  readonly width: number;
}) {
  const [runs, setRuns] = useState<readonly RunSnapshot[]>([]);
  const launch = useCallback<Launcher>(
    (name, input) => {
      if (refuse) {
        return Promise.reject(
          new Error("Executor unavailable. Your inputs are preserved.")
        );
      }
      const id = `story-run-${runs.length + 1}`;
      const run: RunSnapshot = {
        definitionId: name,
        elapsed: "0.1s",
        id,
        input: (input ?? {}) as JsonValue,
        name,
        result: { launched: true },
        started: "Just now",
        status: "complete",
        steps: [],
      };
      setRuns((previous) => [run, ...previous]);
      return Promise.resolve(id);
    },
    [refuse, runs.length]
  );
  return (
    <DashboardView
      actions={actions}
      hosted={hosted}
      inventory={controlInventory}
      onAnswer={done}
      onClose={ignore}
      onLaunch={launch}
      onProviderUsage={report}
      onSettings={done}
      snapshot={{ ...snapshot, runs: [...runs, ...snapshot.runs] }}
      viewportHeight={34}
      viewportWidth={width}
    />
  );
}

function launchScenario(id: string, refuse: boolean, replay: Replay) {
  const width = 112;
  return (renderer: Parameters<typeof renderFrame>[0]) =>
    renderFrame(
      renderer,
      <ReplayKeys replay={replay}>
        <LaunchScenario
          refuse={refuse}
          snapshot={scenarioSnapshot(id)}
          width={width}
        />
      </ReplayKeys>,
      { height: 34, padded: false, width }
    );
}

function page(id: Page, shows: string = PAGES[id].label) {
  const keys: Replay["keys"] =
    id === "dashboard"
      ? []
      : [
          menu,
          ...PAGE_ORDER.slice(0, PAGE_ORDER.indexOf(id)).map(() => "down"),
          "enter",
        ];
  return story({
    description: `Open ${PAGES[id].label} in the production shell.`,
    name: PAGES[id].label,
    render: screen(keys, shows),
  });
}

function assertCondition(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

export const Dashboard = defineStory({
  description: `Open ${PAGES.dashboard.label} in the production shell.`,
  name: PAGES.dashboard.label,
  async play(ctx) {
    await ctx.see("Activity");
    await ctx.see("In progress");
    await ctx.press("space");
    await ctx.see("Merge them into");
    await ctx.press(menu);
    await ctx.see("Search");
    await ctx.type("work");
    await ctx.press("enter");
    await ctx.see("Work 5");
    await ctx.keys("escape", "escape", "escape");
    await ctx.see("In progress");
    const svg = await ctx.snapshot("overview");
    assertCondition(svg.includes("<svg"), "expected SVG snapshot output");
  },
  render: screen([], "In progress"),
  tags: ["control-room", "overview"],
  viewport: { height: 34, width: 112 },
});
export const Work = page("work");
export const Activity = page("activity");
export const Horizon = page("horizon");
export const Library = page("library");
export const Artifacts = page("artifacts", "cli.md");
export const Infrastructure = page("infrastructure", "Docs preview");
export const Agents = page("agents", "Documentation writer");
export const Usage = page("usage");
export const Costs = page("costs");
export const RunSpend = page("run-spend");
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
export const Workflow = defineStory({
  description:
    "Interactive workflow run map: inspect a step, view run facts, and return.",
  name: "Workflow",
  async play(ctx) {
    await ctx.see("Write changes");
    await ctx.press("enter");
    await ctx.see("Update documentation");
    await ctx.press("o");
    await ctx.see("Run            : run-104");
    await ctx.keys("escape", "escape");
    await ctx.see("Write changes");
    const svg = await ctx.snapshot("workflow");
    assertCondition(svg.includes("<svg"), "expected SVG snapshot output");
  },
  render: screen(run, "Write changes"),
  tags: ["control-room", "workflow"],
  viewport: { height: 34, width: 112 },
});
export const Narrow = defineStory({
  description:
    "Narrow Control Room layout switching between Activity and In progress with Tab.",
  name: "Narrow",
  async play(ctx) {
    await ctx.see("Activity");
    await ctx.press("tab");
    await ctx.see("In progress");
    await ctx.press("tab");
    await ctx.see("Activity");
    const svg = await ctx.snapshot("narrow");
    assertCondition(svg.includes("<svg"), "expected SVG snapshot output");
  },
  render: screen([], "Activity", { height: 24, width: 76 }),
  tags: ["control-room", "responsive"],
  viewport: { height: 24, width: 76 },
});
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
  render: screen([], "Activity", { height: 16, width: 60 }),
});
export const SmallStep = story({
  name: "Step · 60 × 16",
  render: screen(step, "Writing the flags table.", { height: 16, width: 60 }),
});
export const Help = story({
  name: "Keyboard help",
  render: screen(["?"], "Control Room"),
});

export const EmptyConfig = story({
  description: "A workspace config that declares no triggers or marbles yet.",
  name: "Scenario · Empty config",
  render: screen([], "0 Runs", { snapshot: scenarioSnapshot("empty-config") }),
});

export const LaunchForm = story({
  description:
    "The Prototype workflow's launch form, opened from Catalog with l. Submitting adds a finished run.",
  name: "Scenario · Launch arguments",
  render: launchScenario("launch-form", false, {
    keys: ["C", "2", "down", "l"],
    shows: "marbles · Launch Prototype",
  }),
});

export const LaunchError = story({
  description:
    "A launch the executor refuses: the form keeps the typed task and shows the error.",
  name: "Scenario · Launch failure",
  render: launchScenario("launch-error", true, {
    keys: ["C", "2", "l", "d", "o", "c", "s", SUBMIT],
    shows: "Executor unavailable. Your inputs are preserved.",
  }),
});

export const Reloading = story({
  description: "A hosted workspace reloading its configuration.",
  name: "Workspace reloading",
  render: screen(["w"], "reloading", { hosted: reloadingHosted }),
});

export const QuitHosted = story({
  description: "The quit dialog when Marbles hosts the workspace.",
  name: "Quit dialog · hosted",
  render: screen(["q"], "Quitting closes this dashboard."),
});

export const Notices = story({
  description: "Host notices sit above the Control Room body.",
  name: "Notices",
  render: screen([], "Settings could not be read; using the dark theme.", {
    snapshot: withNotices,
  }),
});
