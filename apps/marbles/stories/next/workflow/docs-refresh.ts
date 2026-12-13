import type { Entry } from "../activity-feed/feed";
import { ink } from "../control/ink";
import type { routes } from "../control/ledger";

export const currentRun = "R-214";
export const previousRun = "R-207";
export type RunId = typeof currentRun | typeof previousRun;
export const verify = 2;
export const review = 3;
export const push = 4;

const status = {
  blocked: { color: ink.muted, label: "Blocked", mark: "○" },
  complete: { color: ink.result, label: "Complete", mark: "●" },
  declined: { color: ink.failure, label: "Declined", mark: "×" },
  held: { color: ink.answered, label: "On hold", mark: "◇" },
  running: { color: ink.live, label: "Running", mark: "◉" },
  waiting: { color: ink.ask, label: "Your review", mark: "◆" },
};
type Phase = keyof typeof status;

export interface Progress {
  guidance: { id: number; text: string }[];
  held: boolean;
  passed: boolean;
}

function row(
  name: string,
  short: string,
  agent: keyof typeof routes,
  phase: Phase,
  detail: string,
  [start, end]: [number, number]
) {
  return { agent, detail, end, name, phase, short, start, ...status[phase] };
}

function verification(passed: boolean, guided: boolean) {
  if (passed) {
    return "All six examples passed. The verification report is ready.";
  }
  return guided
    ? "Guidance received. The Verifier is rechecking the examples."
    : "Five examples passed. The Verifier is checking the JSON output against the generated reference.";
}

function decision(approved: boolean, held: boolean) {
  if (approved) {
    return "One push approved for docs/cli.";
  }
  return held
    ? "You put the push on hold. Review the diff to release it."
    : "Waiting for permission to push docs/cli.";
}

function publication(past: boolean, ready: boolean, remaining: string) {
  if (past) {
    return "Pushed the reference to docs/cli.";
  }
  return ready
    ? "The Operator is pushing the approved reference to docs/cli."
    : `Waiting for ${remaining} before publishing docs/cli.`;
}

function reviewState(past: boolean, held: boolean, permission?: Entry): Phase {
  const response = permission?.response;
  if (past || response?.startsWith("Approved once")) {
    return "complete";
  }
  if (response) {
    return "declined";
  }
  return held ? "held" : "waiting";
}
export function docsRun(id: RunId, progress: Progress, permission?: Entry) {
  const past = id === previousRun;
  const passed = past || progress.passed;
  const decisionState = reviewState(past, progress.held, permission);
  const approved = decisionState === "complete";
  const held = decisionState === "held";
  const declined = decisionState === "declined";
  const ready = approved && passed;
  const remaining = [!passed && "tests", !approved && "review"]
    .filter(Boolean)
    .join(" and ");
  const guidance = past ? [] : progress.guidance;

  const delivery = ready ? "running" : "blocked";
  const rows = [
    row(
      "Read flags",
      "Read",
      "Researcher",
      "complete",
      "Found four CLI changes and saved the flag list.",
      past ? [0, 30] : [0, 24]
    ),
    row(
      "Write diff",
      "Write",
      "Writer",
      "complete",
      "Updated the workspace flag and added JSON output examples.",
      past ? [30, 107] : [24, 116]
    ),
    row(
      "Test examples",
      "Test",
      "Verifier",
      passed ? "complete" : "running",
      verification(passed, guidance.length > 0),
      past ? [107, 223] : [116, 270]
    ),
    row(
      "Review diff",
      "Review",
      "Reviewer",
      decisionState,
      declined
        ? "Permission to push docs/cli was declined."
        : decision(approved, held),
      past ? [107, 175] : [116, 184]
    ),
    row(
      "Push",
      "Push",
      "Operator",
      past ? "complete" : delivery,
      declined
        ? "Push blocked by the declined review."
        : publication(past, ready, remaining),
      past ? [223, 240] : [270, 270]
    ),
  ] as const;
  return {
    approved,
    declined,
    guidance,
    held,
    id,
    passed,
    past,
    ready,
    remaining,
    rows,
    total: past ? 240 : 270,
  };
}
export type DocsRun = ReturnType<typeof docsRun>;
export type StepRow = DocsRun["rows"][number];
