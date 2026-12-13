import type { RunSnapshot, StepSnapshot } from "~/model/dashboard";
import { statusDisplay } from "~/model/run-status";
import {
  type DashboardSnapshot,
  flattenSteps,
  type ResolvedSelection,
  selectionKey,
  underSelection,
} from "../dashboard-model";
import { runRows } from "../dashboard-tree";
import { duration } from "../operating-model";
import { costCell } from "../usage-format";

export function signal(item: Parameters<typeof statusDisplay>[0]) {
  const { label, tone } = statusDisplay(item);
  if (tone === "warning") {
    return { color: "warning", label, mark: "◆" } as const;
  }
  if (item.status === "running") {
    return { color: "accent", label, mark: "◉" } as const;
  }
  if (item.status === "complete") {
    return { color: "info", label, mark: "●" } as const;
  }
  if (item.status === "failed") {
    return { color: "error", label, mark: "×" } as const;
  }
  return { color: "mutedForeground", label, mark: "○" } as const;
}

function bounds(run: RunSnapshot, step: StepSnapshot) {
  const start = step.timing?.startedAt;
  const end =
    step.timing?.endedAt ??
    (step.status === "running" && run.status === "running"
      ? run.timing?.sampledAt
      : undefined);
  if (
    start === undefined ||
    end === undefined ||
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    end < start
  ) {
    return;
  }
  return { end, start };
}

export function workflowModel(run: RunSnapshot, cursor?: string) {
  const steps = new Map(
    flattenSteps(run.steps).map(({ step }) => [step.id, step])
  );
  const rows = runRows([run], new Set(), true)
    .slice(1)
    .map((row) => {
      const step =
        row.selection.kind === "run" && row.selection.stepId
          ? steps.get(row.selection.stepId)
          : undefined;
      const work = step?.work?.[0];
      const agent =
        work?.kind === "agent"
          ? (work.agent ?? work.provider ?? work.model)
          : work?.command;
      return {
        ...row,
        ...signal(row),
        agent,
        depth: row.depth - 1,
        detail:
          step?.error ??
          [step?.id, agent, costCell(step?.usage?.inclusive)]
            .filter(Boolean)
            .join("  ·  "),
        interval: step && bounds(run, step),
        key: selectionKey(row.selection),
      };
    });
  const intervals = rows.flatMap((row) => (row.interval ? [row.interval] : []));
  const start = Math.min(
    run.timing?.startedAt ?? Number.POSITIVE_INFINITY,
    ...intervals.map((i) => i.start)
  );
  const end = Math.max(
    run.timing?.endedAt ?? Number.NEGATIVE_INFINITY,
    ...intervals.map((i) => i.end)
  );
  const total = end - start;
  const selected =
    rows.find((row) => row.key === cursor) ??
    rows.find((row) => row.attention) ??
    rows.find((row) => row.status === "running") ??
    rows.find((row) => row.status === "failed") ??
    rows[0];
  return {
    elapsed: run.elapsed,
    error: run.error,
    id: run.id,
    name: run.name,
    rows,
    scale: intervals.length && total > 0 ? duration(total) : "",
    selected,
    start,
    steps: rows.filter(
      ({ selection }) =>
        selection.kind === "run" && selection.stepId !== undefined
    ),
    total,
    ...signal(run),
  };
}

export function pendingRequests(
  snapshot: DashboardSnapshot,
  resolved: Extract<ResolvedSelection, { kind: "run" }>
) {
  if (resolved.run.workspace) {
    return [];
  }
  const steps = underSelection(resolved).filter(
    (step) => step.awaiting?.length
  );
  if (!steps.length) {
    return [];
  }
  return snapshot.feed.filter(
    (entry) =>
      entry.run === resolved.run.id &&
      entry.kind === "input" &&
      entry.input?.status === "open" &&
      (!snapshot.workspaceId || snapshot.workspaceId === entry.workspace.id) &&
      steps.some(
        (step) => step.id === entry.step && step.awaiting?.includes(entry.id)
      )
  );
}
