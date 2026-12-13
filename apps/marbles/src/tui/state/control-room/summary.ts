import type { DashboardSnapshot } from "~/model/dashboard";
import { flattenSteps } from "../dashboard-model";
import { type CatalogSelection, scopedRuns } from "../dashboard-tree";
import { duration, nextSchedule, operatingStats } from "../operating-model";
import { costCell, tokensLabel } from "../usage-format";
import type { Page } from "./navigation";
import type { RoomRow } from "./rows";

export function liveResources(snapshot: DashboardSnapshot) {
  const work = snapshot.runs.flatMap((run) =>
    flattenSteps(run.steps).flatMap(({ step }) => step.work ?? [])
  );
  const agents = work.filter((item) => item.kind === "agent").length;
  const commands = work.length - agents;
  return [
    `${agents} live agent${agents === 1 ? "" : "s"}`,
    ...(commands ? [`${commands} process${commands === 1 ? "" : "es"}`] : []),
  ].join(" · ");
}
function insights(snapshot: DashboardSnapshot) {
  const local = snapshot.runs.filter((run) => !run.workspace);
  const stats = operatingStats(local);
  const answered = new Set(
    snapshot.feed
      .filter(
        (entry) =>
          entry.input?.status === "answered" &&
          (!snapshot.workspaceId || entry.workspace.id === snapshot.workspaceId)
      )
      .map((entry) => entry.run)
  );
  const helped = local.filter(
    (run) => run.status === "complete" && answered.has(run.id)
  ).length;
  return [
    `${stats.counts.complete} completed · ${helped} with recorded input · ${stats.counts.failed} failed`,
    stats.medianRunMs === undefined
      ? ""
      : `Median run ${duration(stats.medianRunMs)}`,
    stats.medianQueueMs === undefined
      ? ""
      : `Median wait ${duration(stats.medianQueueMs)}`,
  ]
    .filter(Boolean)
    .join("   ");
}
function count(n: number, noun: string) {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}
function workSummary(snapshot: DashboardSnapshot, filter?: CatalogSelection) {
  const { counts } = operatingStats(scopedRuns(snapshot, filter));
  return `${counts.running} running   ${counts.waiting} waiting   ${counts.queued} queued   ${counts.failed} failed`;
}
export function pageSummary(
  page: Page,
  snapshot: DashboardSnapshot,
  rows: readonly RoomRow[],
  filter?: CatalogSelection
) {
  const { usage, triggers, definitions } = snapshot;
  const next = nextSchedule(triggers);
  switch (page) {
    case "work":
      return workSummary(snapshot, filter);
    case "horizon":
      return [
        `${triggers.filter((t) => t.kind === "monitor").length} monitors`,
        `${triggers.filter((t) => t.kind === "schedule").length} schedules`,
        next && `Next · ${next.name} ${next.next}`,
      ]
        .filter(Boolean)
        .join("   ");
    case "library":
      return `${count(definitions.filter((d) => d.kind === "workflow").length, "workflow")}   ${count(definitions.filter((d) => d.kind === "step").length, "step")}   ${count(triggers.length, "trigger")}`;
    case "usage":
      return usage
        ? `${costCell(usage.total) || "—"}   ·   ${tokensLabel(usage.total)}   ·   Bars show USD`
        : "No recorded usage";
    case "insights":
      return insights(snapshot);
    case "compare":
      return "Consecutive runs of the same workflow · Enter opens the later run";
    case "costs":
      return "Share of ranked USD spend · highest cost first";
    case "tasks":
      return "Share of priced USD spend · one segment per run";
    case "mix":
      return "Run volume by workspace";
    case "agents":
      return liveResources(snapshot);
    case "infrastructure":
      return `${rows.filter((item) => item.meta.startsWith("Sandbox ·")).length} sandboxes   ${rows.filter((item) => item.meta.startsWith("Session ·")).length} sessions`;
    case "artifacts":
      return `${rows.filter((item) => item.meta === "Artifact · ready").length} ready   ·   ${snapshot.workspace}`;
    default:
      return "";
  }
}
