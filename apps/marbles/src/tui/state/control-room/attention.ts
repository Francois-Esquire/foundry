import type { RunSnapshot } from "~/model/dashboard";
import { isPaused, isTerminal } from "~/model/run-status";

type RunUrgency =
  | "judgment"
  | "blocked"
  | "failed"
  | "running"
  | "queued"
  | "settled";

const URGENCY_ORDER: readonly RunUrgency[] = [
  "judgment",
  "blocked",
  "failed",
  "running",
  "queued",
  "settled",
];

const OPERATOR_URGENCIES: ReadonlySet<RunUrgency> = new Set([
  "judgment",
  "blocked",
  "failed",
]);

export interface RunTriage {
  readonly byUrgency: (a: RunSnapshot, b: RunSnapshot) => number;
  readonly needsOperator: (run: RunSnapshot) => boolean;
  readonly urgency: (run: RunSnapshot) => RunUrgency;
}

function definitionKey(run: RunSnapshot): string {
  return JSON.stringify([run.workspace?.id ?? null, run.definitionId]);
}

function createdAt(run: RunSnapshot): number {
  return run.timing?.createdAt ?? Number.NEGATIVE_INFINITY;
}

function latestFailures(runs: readonly RunSnapshot[]): ReadonlySet<string> {
  const latest = new Map<string, RunSnapshot>();
  for (const run of runs) {
    const key = definitionKey(run);
    const current = latest.get(key);
    if (!current || createdAt(run) > createdAt(current)) {
      latest.set(key, run);
    }
  }
  return new Set(
    [...latest.values()]
      .filter((run) => run.status === "failed")
      .map((run) => run.id)
  );
}

export function triageRuns(runs: readonly RunSnapshot[]): RunTriage {
  const failures = latestFailures(runs);
  const urgency = (run: RunSnapshot): RunUrgency => {
    if (run.attention) {
      return "judgment";
    }
    if (isPaused(run.status)) {
      return "blocked";
    }
    if (isTerminal(run.status)) {
      return failures.has(run.id) ? "failed" : "settled";
    }
    return run.status === "running" ? "running" : "queued";
  };
  return {
    byUrgency: (a, b) =>
      URGENCY_ORDER.indexOf(urgency(a)) - URGENCY_ORDER.indexOf(urgency(b)),
    needsOperator: (run) => OPERATOR_URGENCIES.has(urgency(run)),
    urgency,
  };
}
