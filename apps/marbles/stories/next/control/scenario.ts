export type Kind = "ask" | "live" | "result" | "failure" | "next" | "answered";

interface Moment {
  body: string;
  evidence?: { name: string; lines: string[] };
  id: string;
  kind: Kind;
  label: string;
  minute: number;
  source: string;
  start?: number;
  title: string;
}

interface Lane {
  events: Moment[];
  focus: string;
  name: string;
}

export const NOW = 30;
const END = 40;

export function clock(minute: number) {
  return `14:${String(minute).padStart(2, "0")}`;
}

interface Scenario {
  audience?: "Developers" | "End users";
  publication?: "Approve" | "Decline";
  quiet?: boolean;
  steered?: boolean;
}

const diff = {
  lines: [
    "− --workspace   Current directory only",
    "+ --workspace   Select a registered workspace",
    "+ --json        Write the result as JSON",
  ],
  name: "cli-flags.diff",
};

function foundry({ publication, quiet }: Scenario): Lane {
  const events: Moment[] = [
    {
      body: "The public API check passed across all six packages.",
      id: "api",
      kind: "result",
      label: "API report",
      minute: 6,
      source: "API Check",
      title: "12 new exports, no removals",
    },
    {
      body: "Two flags changed in the command reference.",
      evidence: diff,
      id: "diff",
      kind: "result",
      label: "CLI diff",
      minute: 20,
      source: "Docs Refresh",
      start: 17,
      title: "CLI reference regenerated",
    },
    {
      body: publication
        ? "Docs Refresh received your answer."
        : "Push docs/cli to origin in foundry. Two flags changed.",
      evidence: diff,
      id: "publish",
      kind: publication ? "answered" : "ask",
      label: publication ? "Decision logged" : "Publish docs?",
      minute: 27,
      source: "Docs Refresh",
      start: 20,
      title: publication
        ? `${publication} · publish request`
        : "Publish the updated CLI reference?",
    },
  ];
  if (publication) {
    const published = publication === "Approve";
    events.push({
      body: published
        ? "The push to origin completed. Search Index runs at 14:38."
        : "The workflow skipped the push. The diff is still available.",
      evidence: diff,
      id: "report",
      kind: "result",
      label: published ? "Docs published" : "Draft retained",
      minute: quiet ? 28 : NOW,
      source: "Docs Refresh",
      start: 27,
      title: published
        ? "Published the CLI reference"
        : "Kept the reference as a draft",
    });
  }
  events.push({
    body: "Scheduled hourly in foundry. The last index took 42 seconds.",
    id: "index",
    kind: "next",
    label: "Index docs in 8m",
    minute: 38,
    source: "Search Index",
    title: "Index documentation at 14:38",
  });
  return { events, focus: publication ? "report" : "publish", name: "foundry" };
}

function handbook({ audience, quiet }: Scenario): Lane {
  const events: Moment[] = [
    {
      body: "No broken examples or missing links in this version.",
      id: "copy",
      kind: "result",
      label: "Copy reviewed",
      minute: 11,
      source: "Copy Review",
      title: "All seven sections passed review",
    },
    {
      body: "The draft covers three new commands and two migration steps.",
      id: "audience",
      kind: audience ? "answered" : "ask",
      label: audience ? "Audience selected" : "Choose audience",
      minute: 24,
      source: "Release Notes",
      start: 19,
      title: audience
        ? `Writing for ${audience.toLowerCase()}`
        : "Who should the notes address?",
    },
  ];
  if (audience) {
    events.push({
      body: quiet
        ? "The draft is ready for editorial review."
        : "The agent resumed with your answer and is drafting the migration guide.",
      id: "notes",
      kind: quiet ? "result" : "live",
      label: quiet ? "Notes ready" : "Writing notes",
      minute: quiet ? 28 : NOW,
      source: "Release Notes",
      start: 24,
      title: quiet
        ? "Release notes ready"
        : `Writing for ${audience.toLowerCase()}`,
    });
  }
  return { events, focus: audience ? "notes" : "audience", name: "handbook" };
}

function workspaces(scenario: Scenario): Lane[] {
  const { quiet, steered } = scenario;
  const check: Moment = {
    body: "The previous check passed in 21 seconds.",
    id: "check",
    kind: "result",
    label: "Check passed",
    minute: 4,
    source: "Typecheck Guard",
    title: "Typecheck passed",
  };
  const failure: Moment = {
    body: "The monitor failed during typecheck. No files were changed.",
    evidence: {
      lines: [
        "14:15  viewer.ts(42,9)  TS2322",
        "Type string is not assignable to type number.",
      ],
      name: "monitor.log",
    },
    id: "error",
    kind: "failure",
    label: "Typecheck failed",
    minute: 15,
    source: "Typecheck Guard",
    start: 12,
    title: "The latest check failed in viewer.ts",
  };
  const review: Moment = quiet
    ? {
        body: "Three redirects lead to valid destinations.",
        id: "review",
        kind: "result",
        label: "Review complete",
        minute: 26,
        source: "Link Review",
        start: 24,
        title: "All redirects verified",
      }
    : {
        body: steered
          ? "The agent acknowledged your instruction."
          : "The agent is checking the new destinations. Running for 6 minutes.",
        id: "review",
        kind: "live",
        label: steered ? "Internal only" : "Reviewing links",
        minute: NOW,
        source: "Link Review",
        start: 24,
        title: steered
          ? "Checking internal redirects only"
          : "Reviewing three redirected links",
      };
  return [
    foundry(scenario),
    handbook(scenario),
    {
      events: quiet ? [check] : [check, failure],
      focus: quiet ? "check" : "error",
      name: "spyglass",
    },
    {
      events: [
        {
          body: "No broken links found. Three redirects need review.",
          id: "links",
          kind: "result",
          label: "Links checked",
          minute: 9,
          source: "Link Check",
          title: "Checked 82 links",
        },
        review,
        {
          body: "Scheduled in website. The previous build took 92 seconds.",
          id: "build",
          kind: "next",
          label: "Site build in 6m",
          minute: 36,
          source: "Site Build",
          title: "Build the site at 14:36",
        },
      ],
      focus: "review",
      name: "website",
    },
  ];
}

/** @public Shared with optional Textbook experiments. */
export { END, type Lane, type Moment, type Scenario, workspaces };
