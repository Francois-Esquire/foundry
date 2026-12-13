import type { DashboardSnapshot } from "~/model/dashboard";
import { flattenSteps } from "../dashboard-model";
import { duration, operatingStats } from "../operating-model";
import { ownedElsewhere } from "../workspace-scope";

export function liveResources(snapshot: DashboardSnapshot): string {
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

export function insightsSummary(snapshot: DashboardSnapshot): string {
  const local = snapshot.runs.filter((run) => !ownedElsewhere(run));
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
