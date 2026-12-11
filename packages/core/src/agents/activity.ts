export type HarnessActivityStop =
  | { available: true }
  | { available: false; reason: string };

export const ACTIVITY_ENDED_STOP_REASON = "Activity has already ended.";
export const ACTIVITY_UNKNOWN_STOP_REASON = "Activity state is unknown.";

export interface HarnessActivity {
  actions?: readonly "stop"[];
  command?: string;
  deadline?: number;
  endedAt?: number;
  id: string;
  kind: "subagent" | "task" | "watch" | "schedule";
  lifetime: "session" | "sandbox";
  nativeId?: string;
  parentId?: string;
  prompt?: string;
  schedule?: string;
  startedAt?: number;
  status:
    | "running"
    | "waiting"
    | "complete"
    | "failed"
    | "cancelled"
    | "unknown";
  stop?: HarnessActivityStop;
  summary?: string;
  title: string;
}

export interface HarnessActivityObservationOptions {
  readonly executionOrder?: string;
  readonly population?: string;
  readonly reopen?: boolean;
}

export interface HarnessActivityPopulationSnapshot {
  readonly liveIds: readonly string[];
  readonly population: string;
}

export interface HarnessActivityEvent extends HarnessActivity {
  agentId: string;
  harness: string;
  revision: number;
  sessionId: string;
}

export type HarnessToolOutcome =
  | "started"
  | "ran"
  | "denied"
  | "failed"
  | "refused";

export interface HarnessToolEvent {
  activityId?: string;
  agentId: string;
  harness: string;
  inputSummary: string;
  outcome: HarnessToolOutcome;
  reason?: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
}

export function isActivityActiveStatus(
  status: HarnessActivity["status"]
): boolean {
  return status === "running" || status === "waiting";
}

export function isActivityTerminalStatus(
  status: HarnessActivity["status"]
): boolean {
  return status === "complete" || status === "failed" || status === "cancelled";
}

export function deriveActivityActions(
  status: HarnessActivity["status"],
  stop: HarnessActivityStop | undefined
): readonly "stop"[] {
  return isActivityActiveStatus(status) && stop?.available === true
    ? ["stop"]
    : [];
}

export function canStopHarnessActivity(
  activity: Pick<HarnessActivity, "actions" | "status" | "stop"> | undefined
): boolean {
  if (activity === undefined || !isActivityActiveStatus(activity.status)) {
    return false;
  }
  return activity.stop === undefined
    ? activity.actions?.includes("stop") === true
    : activity.stop.available;
}

export function stopUnavailable(reason: string): HarnessActivityStop {
  return { available: false, reason };
}

export type HarnessActivityExecutionOrder = "stale" | "newer" | "current";

export function classifyActivityExecutionOrder(
  previous: Pick<HarnessActivity, "status"> | undefined,
  previousOrder: string | undefined,
  incomingOrder: string | undefined,
  options?: { readonly reopen?: boolean }
): HarnessActivityExecutionOrder {
  if (incomingOrder === undefined) {
    return "current";
  }
  if (previousOrder === undefined) {
    return previous === undefined ||
      isActivityActiveStatus(previous.status) ||
      options?.reopen === true
      ? "newer"
      : "current";
  }
  if (incomingOrder < previousOrder) {
    return "stale";
  }
  return incomingOrder > previousOrder ? "newer" : "current";
}

export function isLateActivityUpdate(
  previous: Pick<HarnessActivity, "status">,
  status: HarnessActivity["status"],
  kind: HarnessActivity["kind"]
): boolean {
  return (
    isActivityTerminalStatus(previous.status) &&
    (isActivityActiveStatus(status) || status === "unknown") &&
    kind !== "watch" &&
    kind !== "schedule"
  );
}

export function resolveActivityControls(
  activity: Pick<HarnessActivity, "actions" | "status" | "stop">,
  previous: Pick<HarnessActivity, "status" | "stop"> | undefined,
  newerExecution: boolean,
  formatStopReason: (reason: string) => string = (reason) => reason
): {
  readonly actions: HarnessActivity["actions"];
  readonly stop: HarnessActivityStop | undefined;
} {
  if (isActivityTerminalStatus(activity.status)) {
    const stop = stopUnavailable(ACTIVITY_ENDED_STOP_REASON);
    return {
      actions: deriveActivityActions(activity.status, stop),
      stop,
    };
  }
  if (isActivityActiveStatus(activity.status)) {
    if (activity.stop !== undefined) {
      const stop: HarnessActivityStop = activity.stop.available
        ? { available: true }
        : stopUnavailable(formatStopReason(activity.stop.reason));
      return {
        actions: deriveActivityActions(activity.status, stop),
        stop,
      };
    }
    if (activity.actions !== undefined) {
      return {
        actions: activity.actions,
        stop: undefined,
      };
    }
    if (
      !newerExecution &&
      previous !== undefined &&
      isActivityActiveStatus(previous.status) &&
      previous.stop !== undefined
    ) {
      return {
        actions: deriveActivityActions(activity.status, previous.stop),
        stop: previous.stop,
      };
    }
    return { actions: undefined, stop: undefined };
  }
  const stop =
    activity.stop === undefined || activity.stop.available
      ? stopUnavailable(ACTIVITY_UNKNOWN_STOP_REASON)
      : stopUnavailable(formatStopReason(activity.stop.reason));
  return {
    actions: deriveActivityActions(activity.status, stop),
    stop,
  };
}

export function resolveActivityTimestamps(
  activity: Pick<HarnessActivity, "endedAt" | "startedAt" | "status">,
  previous: Pick<HarnessActivity, "endedAt" | "startedAt"> | undefined,
  newerExecution: boolean,
  clock: () => number,
  options?: { readonly defaultStartedAt?: boolean }
): {
  readonly endedAt: number | undefined;
  readonly startedAt: number | undefined;
} {
  const active = isActivityActiveStatus(activity.status);
  const startedAt = newerExecution
    ? (activity.startedAt ?? (active ? clock() : undefined))
    : (activity.startedAt ??
      previous?.startedAt ??
      (active && options?.defaultStartedAt === true ? clock() : undefined));
  if (isActivityTerminalStatus(activity.status)) {
    return {
      endedAt:
        activity.endedAt ??
        (newerExecution ? undefined : previous?.endedAt) ??
        clock(),
      startedAt,
    };
  }
  return {
    endedAt: undefined,
    startedAt,
  };
}
