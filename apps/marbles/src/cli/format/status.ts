import { sanitizeTerminalText } from "~/lib/shared/terminal-text";
import type { StatusReport, WorkspaceStatus } from "~/process/status";

export function workspaceLines(workspace: WorkspaceStatus): string[] {
  return [
    `id: ${workspace.id}`,
    `config: ${workspace.config ?? "none"}`,
    `last seen: ${workspace.lastSeen ?? "unknown"}`,
    `hosted: ${workspace.hosted ? "yes" : "no"}`,
    `process: ${workspace.alive ? `pid ${workspace.pid}${workspace.host === null ? "" : ` (${workspace.host})`}` : "not running"}`,
    `sessions: ${workspace.sessions}`,
    `artifacts: ${workspace.artifacts}`,
    "schedules",
    ...workspace.schedules.flatMap((schedule) => [
      `${schedule.name}${schedule.kind === "monitor" ? " monitor" : ""}  [${scheduleState(schedule)}]`,
      `  last ${schedule.lastFinish ?? "never"} · next ${schedule.nextDue ?? "unknown"}`,
      ...(schedule.failure === undefined
        ? []
        : [
            `  ${schedule.failure.stage} failed ×${String(schedule.failure.count)} since ${schedule.failure.since}: ${sanitizeTerminalText(schedule.failure.error)}`,
          ]),
    ]),
    ...(workspace.schedules.length === 0 ? ["none recorded"] : []),
    `runs (${workspace.runs.total})`,
    ...workspace.runs.recent.flatMap((run) => [
      `${run.step}  [${run.status}]${run.orphaned ? " orphaned (pid gone)" : ""}`,
      `  ${new Date(run.createdAt).toISOString()} · ${run.id}`,
      ...(run.steps.length === 0
        ? []
        : [
            `  steps: ${run.steps.map((step) => `${step.name} [${step.status}]`).join(" · ")}`,
          ]),
    ]),
    ...(workspace.runs.recent.length === 0 ? ["none recorded"] : []),
    ...observerLines(workspace.observers),
    ...failedDeliveryLines(workspace.failedDeliveries),
    ...recoveryLines(workspace.recovery),
  ];
}

function scheduleState(schedule: WorkspaceStatus["schedules"][number]): string {
  if (schedule.running !== null) {
    return `pid ${schedule.running}`;
  }
  if (schedule.failure !== undefined) {
    return `failing ×${String(schedule.failure.count)}`;
  }
  return schedule.lastStatus ?? "never";
}

function observerLines(observers: WorkspaceStatus["observers"]): string[] {
  return [
    "observers",
    ...observers.map((observer) => {
      const state = observerState(observer);
      return `${observer.name} (${observer.source})  [${state}]`;
    }),
    ...(observers.length === 0 ? ["none recorded"] : []),
  ];
}

function observerState(observer: WorkspaceStatus["observers"][number]): string {
  const parts: string[] = [];
  if (observer.pending > 0) {
    parts.push(`${String(observer.pending)} pending`);
  }
  if (observer.failed > 0) {
    parts.push(`${String(observer.failed)} failed`);
  }
  return parts.length === 0 ? "idle" : parts.join(" · ");
}

function failedDeliveryLines(
  failures: WorkspaceStatus["failedDeliveries"]
): string[] {
  if (failures.length === 0) {
    return [];
  }
  return [
    `failed deliveries (${String(failures.length)})`,
    ...failures.flatMap((failure) => [
      `${failure.scope} · ${failure.observer} (${failure.source})  ${failure.eventType} (${failure.eventId}) · ${new Date(failure.failedAt).toISOString()}`,
      `  ${failure.lastError}`,
    ]),
  ];
}

function recoveryLines(recovery: WorkspaceStatus["recovery"]): string[] {
  if (recovery === null) {
    return ["last recovery: none recorded"];
  }
  const failed = recovery.steps.filter((step) => step.outcome === "failed");
  return [
    `last recovery: ${recovery.at}${failed.length === 0 ? "" : ` · ${String(failed.length)} step(s) failed`}`,
    ...recovery.steps.map(
      (step) => `  ${step.step}  [${step.outcome}] ${step.detail}`
    ),
  ];
}

export function processLines(report: StatusReport): string[] {
  const { process: daemon } = report;
  return [
    daemon?.alive
      ? `marbles process: pid ${daemon.pid}${daemon.version === null ? "" : ` · v${daemon.version}`}${daemon.socket === null ? "" : ` · ${daemon.socket}`}`
      : "marbles process: not running",
    ...report.generations
      .filter(
        (generation) => generation.alive || generation.state === "cannot tell"
      )
      .map(
        (generation) =>
          `  engine generation ${String(generation.number)}: pid ${String(generation.pid)} · ${generation.state}`
      ),
  ];
}

export function statusText(report: StatusReport, here?: string): string {
  const processText = processLines(report).join("\n");
  if (report.workspaces.length === 0) {
    return `${processText}\nno workspaces under ${report.root}`;
  }
  const workspaces = report.workspaces.map((workspace) =>
    [
      `${workspace.root}${workspace.id === here ? " (here)" : ""}`,
      ...workspaceLines(workspace),
    ].join("\n")
  );
  return [processText, ...workspaces].join("\n\n");
}
