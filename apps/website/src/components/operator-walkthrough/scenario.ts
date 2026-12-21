interface Destination {
  readonly description: string;
  readonly key?: string;
  readonly name: string;
}

type DestinationId =
  | "dashboard"
  | "diagnostics"
  | "library"
  | "runs"
  | "search"
  | "usage";

export const destinations: Readonly<Record<DestinationId, Destination>> = {
  dashboard: {
    description:
      "Active runs, with anything waiting on you above routine work, upcoming triggers and total spend.",
    key: "Shift+D",
    name: "Dashboard",
  },
  diagnostics: {
    description:
      "The host’s own log lines and setup problems, filtered by level or by run.",
    key: "Shift+L",
    name: "Diagnostics",
  },
  library: {
    description:
      "Every exported step, workflow and trigger. Launch one with a form built from its `.input()` schema.",
    name: "Library",
  },
  runs: {
    description:
      "Every run with its steps, streaming agent turns and output. Open one to follow it, steer it or answer it.",
    name: "Runs",
  },
  search: {
    description:
      "Search pages and runs from anywhere. Active runs and anything waiting on you come first.",
    key: "Ctrl+K / ⌘K",
    name: "Command K",
  },
  usage: {
    description:
      "Token history and spend per run, workflow and agent, with live provider limits.",
    key: "Shift+U",
    name: "Usage",
  },
};

const keys = {
  answer: { key: "i", label: "answer" },
  cancel: { key: "Esc", label: "cancel" },
  choose: { key: "1-2", label: "answer" },
  open: { key: "Enter", label: "open run" },
  search: { key: "Ctrl+K", label: "search" },
} as const;

const places = {
  dashboard: destinations.dashboard.name,
  feed: "Feed",
  runs: destinations.runs.name,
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
    body: "The draft is ready and `sign-off` calls `run.ask.approval`. The run suspends and moves above the routine rows. It holds no process while it waits, so the question can sit there all weekend.",
    code: { end: "});", start: "const answer" },
    keys: ["open", "search"],
    lines: [
      {
        text: "› release-notes    ◆ Waiting for approval",
        tone: "attention",
      },
      { text: "    Publish these release notes?", tone: "attention" },
      ...routine,
    ],
    place: "dashboard",
    title: "Something needs you",
  },
  {
    body: "Open the run from Runs, or press Ctrl+K and pick it from the top of the list. Each step keeps its output and the agent’s turns, so the draft sits right beside the question. While a step is still running, `s` steers its agent and `p` pauses it.",
    code: { end: ");", start: "const draft" },
    keys: ["answer"],
    lines: [
      { text: "release-notes    rn-4b1e0c52  suspended", tone: "active" },
      { text: "  ● tests        complete", tone: "done" },
      { text: "  ● draft        complete     notes-writer", tone: "done" },
      { text: "  ◆ sign-off     Waiting for approval", tone: "attention" },
      { text: "draft › ## What changed", tone: "calm" },
    ],
    place: "runs",
    title: "Step into the run",
  },
  {
    body: "Press `i` to jump to the approval in the Feed. Choose approve or reject and add a note if you like. The note travels with the answer, and `sign-off` returns both as the run’s result.",
    code: { start: "return answer;" },
    keys: ["choose", "cancel"],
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
