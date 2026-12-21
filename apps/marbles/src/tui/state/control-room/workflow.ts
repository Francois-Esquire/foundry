import type { FeedEntrySnapshot } from "~/lib/feed/read";
import type { RunSnapshot, StepSnapshot } from "~/model/dashboard";
import {
  type InputAttention,
  isPaused,
  statusDisplay,
} from "~/model/run-status";
import {
  type DashboardSnapshot,
  flattenSteps,
  type ResolvedSelection,
  selectionKey,
  underSelection,
} from "../dashboard-model";
import { type RunRow, runRows } from "../dashboard-tree";
import { duration } from "../operating-model";
import { costCell } from "../usage-format";
import { ownedElsewhere } from "../workspace-scope";

type SignalColor = "warning" | "accent" | "info" | "error" | "mutedForeground";

export interface Signal {
  readonly color: SignalColor;
  readonly label: string;
  readonly mark: "◆" | "◉" | "●" | "×" | "○";
}

interface WorkflowTrackRow extends RunRow, Signal {
  readonly agent?: string;
  readonly detail: string;
  readonly interval?: { readonly end: number; readonly start: number };
  readonly key: string;
}

export interface WorkflowModel extends Signal {
  readonly elapsed: string;
  readonly error?: string;
  readonly id: string;
  readonly name: string;
  readonly rows: readonly WorkflowTrackRow[];
  readonly scale: string;
  readonly selected?: WorkflowTrackRow;
  readonly start: number;
  readonly steps: readonly WorkflowTrackRow[];
  readonly total: number;
}

interface Progress {
  readonly attention?: InputAttention;
  readonly error?: string;
  readonly status: string;
}

export function isBlocked(item: Progress): boolean {
  return Boolean(item.attention) || isPaused(item.status);
}

export function hasFailed(item: Progress): boolean {
  return Boolean(item.error) || item.status === "failed";
}

export function focusOf<T extends Progress>(
  items: readonly T[]
): T | undefined {
  return (
    items.findLast(isBlocked) ??
    items.findLast((item) => item.status === "running") ??
    items.find(hasFailed)
  );
}

export function signal(item: Parameters<typeof statusDisplay>[0]): Signal {
  const { label, tone } = statusDisplay(item);
  if (tone === "warning" || isPaused(item.status)) {
    return { color: "warning", label, mark: "◆" };
  }
  if (item.status === "running") {
    return { color: "accent", label, mark: "◉" };
  }
  if (item.status === "complete") {
    return { color: "info", label, mark: "●" };
  }
  if (item.status === "failed") {
    return { color: "error", label, mark: "×" };
  }
  return { color: "mutedForeground", label, mark: "○" };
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

export function workflowModel(
  run: RunSnapshot,
  cursor?: string
): WorkflowModel {
  const steps = new Map(
    flattenSteps(run.steps).map(({ step }) => [step.id, step])
  );
  const rows: WorkflowTrackRow[] = runRows([run], new Set(), true)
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
    rows.find((row) => row.key === cursor) ?? focusOf(rows) ?? rows[0];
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

export function showsStepStream(
  step: Pick<StepSnapshot, "status">,
  hasLocalStream: boolean
): boolean {
  return (
    hasLocalStream &&
    (step.status === "running" ||
      step.status === "paused" ||
      step.status === "complete" ||
      step.status === "failed")
  );
}

export function pendingRequests(
  snapshot: DashboardSnapshot,
  resolved: Extract<ResolvedSelection, { kind: "run" }>
): readonly FeedEntrySnapshot[] {
  if (ownedElsewhere(resolved.run)) {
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
