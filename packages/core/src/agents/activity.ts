export type HarnessActivityStop =
  | { available: true }
  | { available: false; reason: string };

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
