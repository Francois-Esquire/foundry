import type { Entry } from "../activity-feed/feed";
import { ink } from "../control/ink";
import type { Project, routes } from "../control/ledger";
import {
  currentRun,
  type DocsRun,
  push,
  review,
  verify,
} from "../workflow/docs-refresh";
export const phases = {
  Queued: { color: ink.result, mark: "○" },
  Running: { color: ink.live, mark: "◉" },
  Scheduled: { color: ink.answered, mark: "◷" },
  Waiting: { color: ink.ask, mark: "◆" },
};
export interface Work {
  agent: keyof typeof routes;
  currentJob?: string;
  detail: string;
  end?: number;
  jobs: string[];
  project: Project;
  run: string;
  start: number;
  state: keyof typeof phases;
  step: number;
  task: string;
  workflow: string;
}
export const hosts = {
  foundry: {
    agents: ["Writer", "Verifier", "Operator", "Researcher"],
    catalog: ["Docs Refresh", "Isolation", "Search Index", "Smoke Test"],
    pool: "local / core",
    sandboxes: ["docs", "cache", "build"],
  },
  handbook: {
    agents: ["Writer", "Reviewer"],
    catalog: ["Release Notes", "Copy Review"],
    pool: "eu-west / docs",
    sandboxes: ["draft"],
  },
  spyglass: {
    agents: ["Builder", "Reviewer"],
    catalog: ["Locale Check", "Preview Build"],
    pool: "local / product",
    sandboxes: ["editor", "preview"],
  },
  website: {
    agents: ["Verifier", "Builder"],
    catalog: ["Link Review", "Site Build"],
    pool: "us-east / web",
    sandboxes: ["crawl", "static"],
  },
} as const;
export function workNow(items: Entry[], run: DocsRun): Work[] {
  const checking = run.approved ? verify : review;
  const current = run.ready ? push : checking;
  const audience = items.find((item) => item.id === "audience")?.response;
  const work: Work[] = [
    {
      agent: "Verifier",
      detail: "Testing cross-workspace cache reads.",
      jobs: ["Prepare", "Build", "Verify", "Deliver"],
      project: "foundry",
      run: "R-218",
      start: 21,
      state: "Running",
      step: 2,
      task: "Cache isolation",
      workflow: "Isolation",
    },
    {
      agent: "Verifier",
      detail: "Verifying three redirects after the crawl.",
      jobs: ["Crawl", "Check links", "Report"],
      project: "website",
      run: "R-219",
      start: 24,
      state: "Running",
      step: 1,
      task: "Repair redirects",
      workflow: "Link Review",
    },
    {
      agent: run.rows[current].agent,
      currentJob: run.rows[current].name,
      detail: run.rows[current].detail,
      jobs: ["Read flags", "Write diff", "Test + review", "Push"],
      project: "foundry",
      run: currentRun,
      start: 25,
      state: run.approved ? "Running" : "Waiting",
      step: run.ready ? 3 : 2,
      task: "CLI reference",
      workflow: "Docs Refresh",
    },
    {
      agent: "Writer",
      detail: audience
        ? `Writing for ${audience.split(" · ")[0]}.`
        : "Waiting for a reader profile.",
      jobs: ["Collect", "Audience", "Write", "Review"],
      project: "handbook",
      run: "R-216",
      start: 19,
      state: audience ? "Running" : "Waiting",
      step: audience ? 2 : 1,
      task: "Release notes",
      workflow: "Release Notes",
    },
    {
      agent: "Reviewer",
      detail: "Next in the review pool when a reviewer is available.",
      jobs: ["Build", "Review", "Publish"],
      project: "spyglass",
      run: "R-220",
      start: 28,
      state: "Queued",
      step: 0,
      task: "Locale fallback",
      workflow: "Locale Check",
    },
    {
      agent: "Builder",
      detail: "Runs every hour. Last build took 92 seconds.",
      end: 39,
      jobs: ["Compile", "Preview", "Check"],
      project: "website",
      run: "Scheduled",
      start: 36,
      state: "Scheduled",
      step: 0,
      task: "Rebuild site",
      workflow: "Site Build",
    },
    {
      agent: "Researcher",
      detail: "Recurring search refresh across the public reference.",
      end: 44,
      jobs: ["Scan", "Index", "Publish"],
      project: "foundry",
      run: "Scheduled",
      start: 38,
      state: "Scheduled",
      step: 0,
      task: "Refresh search",
      workflow: "Search Index",
    },
  ];
  return work.filter((item) => !(item.run === currentRun && run.declined));
}
