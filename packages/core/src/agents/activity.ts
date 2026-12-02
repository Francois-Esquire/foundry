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

export interface HarnessToolEvent {
  activityId?: string;
  agentId: string;
  harness: string;
  inputSummary: string;
  outcome: "started" | "ran" | "refused" | "failed";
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
