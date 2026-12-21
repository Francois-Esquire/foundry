type Tone = "active" | "attention" | "calm" | "done";

interface Key {
  readonly key: string;
  readonly label: string;
}

export interface Destination {
  readonly description: string;
  readonly key?: string;
  readonly name: string;
}

export interface Beat {
  readonly body: string;
  readonly code: { readonly end: string; readonly start: string };
  readonly keys: readonly Key[];
  readonly lines: readonly { readonly text: string; readonly tone: Tone }[];
  readonly place: string;
  readonly title: string;
}

export const search: Destination = {
  description:
    "Search pages and runs from anywhere. Active runs and anything waiting on you come first.",
  key: "Ctrl+K / ⌘K",
  name: "Command K",
};

export const destinations: readonly Destination[] = [
  {
    description:
      "Active runs, with anything waiting on you above routine work, upcoming triggers and total spend.",
    key: "Shift+D",
    name: "Dashboard",
  },
  {
    description:
      "Every run with its steps, streaming agent turns and output. Open one to follow it, steer it or answer it.",
    name: "Runs",
  },
  {
    description:
      "Every exported step, workflow and trigger. Launch one with a form built from its <code>.input()</code> schema.",
    name: "Library",
  },
  {
    description:
      "Token history and spend per run, workflow and agent, with live provider limits.",
    key: "Shift+U",
    name: "Usage",
  },
  {
    description:
      "The host’s own log lines and setup problems, filtered by level or by run.",
    key: "Shift+L",
    name: "Diagnostics",
  },
];

const routine = [
  { text: "pre-push         complete     2m ago", tone: "calm" },
  { text: "docs-drift       monitor      next check in 1m", tone: "calm" },
] as const;

export const beats: readonly Beat[] = [
  {
    body: "The workflow lives in TypeScript. Start it from the shell, a schedule or a chat over MCP. <code>--async</code> queues the run and prints its ID. Then run <code>marbles</code> to open the dashboard.",
    code: { end: ".parallel", start: "export const releaseNotes" },
    keys: [],
    lines: [
      { text: "$ marbles trigger release-notes --async", tone: "active" },
      { text: "rn-4b1e0c52-9d7a-4f0e-b6a1-2c8e5d3f9a10", tone: "calm" },
      { text: "$ marbles", tone: "active" },
    ],
    place: "Shell",
    title: "A workflow starts",
  },
  {
    body: "<code>tests</code> and <code>draft</code> run side by side while the agent writes. Finished runs and the next scheduled check stay in quiet ink. If the draft heads the wrong way, <code>s</code> steers the agent mid-turn. Otherwise nothing needs you, so you can close the dashboard and the daemon keeps going.",
    code: { end: ");", start: "const tests" },
    keys: [
      { key: "s", label: "steer" },
      { key: "p", label: "pause" },
      { key: "Ctrl+K", label: "search" },
    ],
    lines: [
      { text: "release-notes    running      draft · tests", tone: "active" },
      { text: "  ✓ tests        complete", tone: "done" },
      { text: "  ● draft        running      notes-writer", tone: "active" },
      ...routine,
    ],
    place: "Dashboard",
    title: "The work moves on its own",
  },
  {
    body: "The draft is ready and <code>sign-off</code> calls <code>run.ask.approval</code>. The run suspends and moves above the routine rows. It holds no process while it waits, so the question can sit there all weekend.",
    code: { end: "});", start: 'step("sign-off"' },
    keys: [
      { key: "Enter", label: "open run" },
      { key: "i", label: "answer" },
    ],
    lines: [
      {
        text: "release-notes    Waiting for approval   sign-off",
        tone: "attention",
      },
      { text: "  Publish these release notes?", tone: "attention" },
      ...routine,
    ],
    place: "Dashboard",
    title: "Something needs you",
  },
  {
    body: "Open the run from Runs, or press Ctrl+K and pick it from the top of the list. Each step keeps its output and the agent’s turns, so the draft sits right beside the question.",
    code: { end: ");", start: "const draft" },
    keys: [{ key: "i", label: "answer" }],
    lines: [
      { text: "release-notes    rn-4b1e0c52  suspended", tone: "active" },
      { text: "  ✓ tests        complete", tone: "done" },
      { text: "  ✓ draft        complete     notes-writer", tone: "done" },
      { text: "  ◆ sign-off     Waiting for approval", tone: "attention" },
      { text: "draft › ## What changed", tone: "calm" },
    ],
    place: "Runs › release-notes",
    title: "Step into the run",
  },
  {
    body: "Press <code>i</code> to jump to the approval in the Feed. Choose approve or reject and add a note if you like. The step reads it as <code>answer.note</code>.",
    code: { end: "if (answer.approved)", start: "if (answer.approved)" },
    keys: [
      { key: "1-2", label: "answer" },
      { key: "Esc", label: "cancel" },
    ],
    lines: [
      { text: "Publish these release notes?", tone: "attention" },
      { text: "## What changed", tone: "calm" },
      { text: "1 approve   2 reject", tone: "active" },
      { text: "approve · note › Lead with the API change.", tone: "active" },
    ],
    place: "Feed",
    title: "Answer with the context in view",
  },
  {
    body: "Marbles runs <code>sign-off</code> again with your decision, so <code>run.ask.approval</code> returns at once. The step posts the notes to the Feed and the run completes. Its steps, turns and usage stay on disk.",
    code: { end: ");", start: "await feed.post" },
    keys: [],
    lines: [
      { text: "release-notes    complete     approved", tone: "done" },
      { text: "  ✓ tests  ✓ draft  ✓ sign-off", tone: "done" },
      { text: "Feed › Release notes", tone: "done" },
      ...routine,
    ],
    place: "Dashboard",
    title: "The run finishes",
  },
];
