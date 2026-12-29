interface Destination {
  readonly description: string;
  readonly key: string;
  readonly name: string;
}

type DestinationId =
  | "dashboard"
  | "diagnostics"
  | "library"
  | "runs"
  | "search"
  | "usage";

const destinationMap: Readonly<Record<DestinationId, Destination>> = {
  dashboard: {
    description: "An overview of activity and what is in progress.",
    key: "Shift+D",
    name: "Dashboard",
  },
  diagnostics: {
    description:
      "Logs, host health and investigation. Tab moves on to infrastructure and agent coverage.",
    key: "Shift+L",
    name: "Diagnostics",
  },
  library: {
    description:
      "Workflows, steps, schedules and monitors. Launch one with a form built from its `.input()` schema, or press Tab for artifacts.",
    key: "m",
    name: "Library",
  },
  runs: {
    description:
      "Runs that need you, live work and history. The summary counts what needs you, what failed, what is running and what is queued.",
    key: "3",
    name: "Runs",
  },
  search: {
    description:
      "Search every page and run from anywhere. Before you type, runs that need you and live runs come first, then the five destinations.",
    key: "Ctrl+K / ⌘K",
    name: "Command K",
  },
  usage: {
    description:
      "Spend, tokens, cost drivers and limits. Tab walks from cost drivers to run spend, project mix and provider limits.",
    key: "Shift+U",
    name: "Usage",
  },
};

const order: readonly DestinationId[] = [
  "dashboard",
  "runs",
  "library",
  "usage",
  "diagnostics",
  "search",
];

export const destinations = order.map((id) => destinationMap[id]);

const keys = {
  answer: { key: "i", label: "answer" },
  back: { key: "Esc", label: "back to Runs" },
  cancel: { key: "Esc", label: "cancel" },
  choose: { key: "1-2", label: "answer" },
  open: { key: "Enter", label: "open run" },
  search: { key: "Ctrl+K", label: "search" },
  send: { key: "Enter", label: "send" },
} as const;

const places = {
  dashboard: destinationMap.dashboard.name,
  feed: "Feed",
  run: `${destinationMap.runs.name} › release-notes`,
  runs: destinationMap.runs.name,
  shell: "Shell",
} as const;

type Tone = "active" | "attention" | "calm" | "done";

interface Beat {
  readonly body: string;
  readonly code: { readonly end?: string; readonly start: string };
  readonly keys: readonly (keyof typeof keys)[];
  readonly lines: readonly { readonly text: string; readonly tone: Tone }[];
  readonly place: keyof typeof places;
  readonly title: string;
}

const routine = [
  { text: "  pre-push         ● complete     2m ago", tone: "calm" },
  { text: "  docs-drift         monitor      next check in 1m", tone: "calm" },
] as const;

const beats: readonly Beat[] = [
  {
    body: "The workflow lives in TypeScript. Start it from the shell, a schedule or a chat over MCP. `--async` queues the run and prints its ID. Then run `marbles` to open the dashboard.",
    code: { start: "export const releaseNotes" },
    keys: [],
    lines: [
      { text: "$ marbles trigger release-notes --async", tone: "active" },
      { text: "rn-4b1e0c52-9d7a-4f0e-b6a1-2c8e5d3f9a10", tone: "calm" },
      { text: "$ marbles", tone: "active" },
    ],
    place: "shell",
    title: "A workflow starts",
  },
  {
    body: "`tests` and `draft` run side by side while the agent writes. Finished runs and the next scheduled check stay in quiet ink. Nothing needs you, so you can close the dashboard and the daemon keeps going.",
    code: { end: ");", start: "const tests" },
    keys: ["open", "search"],
    lines: [
      {
        text: "› release-notes    ◉ running      draft · tests",
        tone: "active",
      },
      ...routine,
    ],
    place: "dashboard",
    title: "The work moves on its own",
  },
  {
    body: "The draft is ready and `sign-off` calls `run.ask.approval`. The run suspends, and Runs counts it as needing you and lists it first. It holds no process while it waits, so the question can sit there all weekend.",
    code: { end: "});", start: "const answer" },
    keys: ["open", "search"],
    lines: [
      {
        text: "1 need you   0 failed   0 running   0 queued",
        tone: "active",
      },
      {
        text: "› release-notes    ◆ Waiting for approval",
        tone: "attention",
      },
      { text: "    Publish these release notes?", tone: "attention" },
      routine[0],
    ],
    place: "runs",
    title: "Something needs you",
  },
  {
    body: "Press Enter on the row, or press Ctrl+K anywhere and pick the run from the top of the list. Each step keeps its output and the agent’s turns, so the draft sits right beside the question. While a step is still running, `s` steers its agent and `p` pauses it.",
    code: { end: ");", start: "const draft" },
    keys: ["answer", "back"],
    lines: [
      { text: "release-notes    rn-4b1e0c52  suspended", tone: "active" },
      { text: "  ● tests        complete", tone: "done" },
      { text: "  ● draft        complete     notes-writer", tone: "done" },
      { text: "  ◆ sign-off     Waiting for approval", tone: "attention" },
      { text: "draft › ## What changed", tone: "calm" },
    ],
    place: "run",
    title: "Step into the run",
  },
  {
    body: "Press `i` to jump to the approval in the Feed. Press `1` or `2` to choose approve or reject, add an optional note, then press Enter to send. The note travels with the answer, and `sign-off` returns both as the run’s result.",
    code: { start: "return answer;" },
    keys: ["choose", "send", "cancel"],
    lines: [
      { text: "Publish these release notes?", tone: "attention" },
      { text: "## What changed", tone: "calm" },
      { text: "1 approve   2 reject", tone: "active" },
      { text: "approve · note › Lead with the API change.", tone: "active" },
    ],
    place: "feed",
    title: "Answer with the context in view",
  },
  {
    body: "Marbles runs `sign-off` again with your decision, so `run.ask.approval` returns at once. The step posts the notes to the Feed and the run completes. Its steps, turns and usage stay on disk.",
    code: { start: "await feed.post" },
    keys: [],
    lines: [
      { text: "› release-notes    ● complete     approved", tone: "done" },
      ...routine,
    ],
    place: "dashboard",
    title: "The run finishes",
  },
];

export const walkthrough = beats.map((beat) => ({
  ...beat,
  keys: beat.keys.map((id) => keys[id]),
  place: places[beat.place],
}));
