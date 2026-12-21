import type { RunSnapshot } from "~/model/dashboard";
import { isPaused } from "~/model/run-status";
import { runSelection, selectionKey } from "../dashboard-model";

type RunUrgency =
  | "judgment"
  | "blocked"
  | "failed"
  | "running"
  | "queued"
  | "settled";

const URGENCY_RANK: Readonly<Record<RunUrgency, number>> = {
  blocked: 1,
  failed: 2,
  judgment: 0,
  queued: 4,
  running: 3,
  settled: 5,
};

interface RunCounts {
  readonly failed: number;
  readonly needYou: number;
  readonly queued: number;
  readonly running: number;
}

export interface RunTriage {
  readonly byUrgency: (a: RunSnapshot, b: RunSnapshot) => number;
  readonly counts: (runs: readonly RunSnapshot[]) => RunCounts;
  readonly isActive: (run: RunSnapshot) => boolean;
  readonly needsOperator: (run: RunSnapshot) => boolean;
}

function runKey(run: RunSnapshot): string {
  return selectionKey(runSelection(run));
}

function definitionKey(run: RunSnapshot): string {
  return JSON.stringify([run.workspace?.id ?? null, run.definitionId]);
}

function recency(run: RunSnapshot): number {
  const { timing } = run;
  return (
    timing?.createdAt ??
    timing?.startedAt ??
    timing?.endedAt ??
    Number.NEGATIVE_INFINITY
  );
}

function newerFirst(a: RunSnapshot, b: RunSnapshot): number {
  return Number(recency(b) > recency(a)) - Number(recency(a) > recency(b));
}

function supersedes(run: RunSnapshot, current: RunSnapshot): boolean {
  const order = newerFirst(run, current);
  return order < 0 || (order === 0 && run.status === "failed");
}

function latestFailures(runs: readonly RunSnapshot[]): ReadonlySet<string> {
  const latest = new Map<string, RunSnapshot>();
  for (const run of runs) {
    const key = definitionKey(run);
    const current = latest.get(key);
    if (!current || supersedes(run, current)) {
      latest.set(key, run);
    }
  }
  return new Set(
    [...latest.values()].filter((run) => run.status === "failed").map(runKey)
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
    switch (run.status) {
      case "running":
        return "running";
      case "queued":
        return "queued";
      case "failed":
        return failures.has(runKey(run)) ? "failed" : "settled";
      default:
        return "settled";
    }
  };
  const needsOperator = (run: RunSnapshot) =>
    URGENCY_RANK[urgency(run)] <= URGENCY_RANK.failed;
  const isActive = (run: RunSnapshot) => {
    const tier = urgency(run);
    return tier === "running" || tier === "queued";
  };
  return {
    byUrgency: (a, b) =>
      URGENCY_RANK[urgency(a)] - URGENCY_RANK[urgency(b)] || newerFirst(a, b),
    counts: (scoped) => {
      const tiers = scoped.map(urgency);
      const count = (...wanted: RunUrgency[]) =>
        tiers.filter((tier) => wanted.includes(tier)).length;
      return {
        failed: count("failed"),
        needYou: count("judgment", "blocked"),
        queued: count("queued"),
        running: count("running"),
      };
    },
    isActive,
    needsOperator,
  };
}
