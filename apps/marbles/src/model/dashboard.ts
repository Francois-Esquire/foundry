import type { HarnessActivityEvent } from "@foundry/core/agents";
import type { DefinitionOptions } from "~/lib/definitions/inputs";
import type { FeedEntrySnapshot } from "~/lib/feed/read";
import type { RunRecord } from "~/lib/runs/records";
import type { LiveWork } from "~/lib/runs/step-work";
import type { MonitorFailure } from "~/lib/schedule/store";
import type { JsonValue } from "~/model/json";
import type { LogEntry, SetupLogEntry } from "~/model/log";
import type { InputAttention, RunStatus } from "~/model/run-status";
import type {
  SettingsSnapshot,
  WorkspaceConfigSnapshot,
} from "~/model/settings";
import type { StepUsage, UsageTotal, WorkspaceUsage } from "~/model/usage";

export type ItemKind = "schedule" | "monitor" | "workflow" | "step";

export interface TriggerSnapshot {
  readonly configuration?: JsonValue;
  readonly description: string;
  readonly failure?: MonitorFailure;
  readonly id: string;
  readonly kind: "schedule" | "monitor";
  readonly lifetime?: "durable" | "sandbox";
  readonly managed?: boolean;
  readonly name: string;
  readonly next?: string;
  readonly nextAt?: number;
  readonly owner?: string;
  readonly status: "waiting" | "watching" | "running" | "failed" | "paused";
  readonly targetId: string;
  readonly workspace?: OwnerWorkspace;
}

export function canRunSchedule(trigger: TriggerSnapshot): boolean {
  return (
    trigger.kind === "schedule" &&
    trigger.status !== "paused" &&
    trigger.workspace === undefined
  );
}

export interface OwnerWorkspace {
  readonly id: string;
  readonly name: string;
}

export interface CatalogOrigin {
  readonly external: boolean;
  readonly source: string;
  readonly workspaceId?: string;
}

export interface DefinitionSnapshot extends DefinitionOptions {
  readonly description: string;
  readonly id: string;
  readonly kind: "workflow" | "step";
  readonly name: string;
  readonly origin?: CatalogOrigin;
}

export type LiveWorkSnapshot = LiveWork & {
  readonly attention?: InputAttention;
};

export interface LiveRun {
  readonly record: RunRecord;
  readonly work: readonly LiveWork[];
}

export interface StepSnapshot {
  readonly attention?: InputAttention;
  readonly awaiting?: readonly string[];
  readonly children: readonly StepSnapshot[];
  readonly elapsed?: string;
  readonly error?: string;
  readonly id: string;
  readonly input?: JsonValue;
  readonly name: string;
  readonly result?: JsonValue;
  readonly status: RunStatus;
  readonly timing?: {
    readonly startedAt: number;
    readonly endedAt?: number;
  };
  readonly usage?: StepUsage;
  readonly work?: readonly LiveWorkSnapshot[];
}

export const OTHER_WORKSPACE_STOP_REASON =
  "Switch to this workspace to control its activities.";

export type HarnessActivitySnapshot = Readonly<HarnessActivityEvent> & {
  readonly attention?: InputAttention;
  readonly stepId?: string;
};

export interface RunSnapshot {
  readonly activities?: readonly HarnessActivitySnapshot[];
  readonly attention?: InputAttention;
  readonly definitionId: string;
  readonly elapsed: string;
  readonly error?: string;
  readonly id: string;
  readonly input?: JsonValue;
  readonly logs?: readonly LogEntry[];
  readonly name: string;
  readonly result?: JsonValue;
  readonly started: string;
  readonly status: RunStatus;
  readonly steps: readonly StepSnapshot[];
  readonly timing?: {
    readonly createdAt: number;
    readonly sampledAt?: number;
    readonly endedAt?: number;
    readonly startedAt?: number;
  };
  readonly triggerId?: string;
  readonly usage?: UsageTotal;
  readonly workspace?: OwnerWorkspace;
}

export interface RunCounts {
  readonly cancelled: number;
  readonly complete: number;
  readonly failed: number;
  readonly queued: number;
  readonly running: number;
  readonly waiting: number;
}

export interface DashboardMetricsView {
  readonly counts: RunCounts;
  readonly notes: readonly string[];
  readonly spend: { readonly detail: string; readonly value: string };
  readonly successRate: string;
}

export interface DashboardSnapshot {
  readonly definitions: readonly DefinitionSnapshot[];
  readonly diagnostics?: readonly LogEntry[];
  readonly feed: readonly FeedEntrySnapshot[];
  readonly mode: "snapshot" | "live";
  readonly notices?: readonly string[];
  readonly runs: readonly RunSnapshot[];
  readonly settings?: SettingsSnapshot;
  readonly setupLogs?: readonly SetupLogEntry[];
  readonly status: string;
  readonly triggers: readonly TriggerSnapshot[];
  readonly usage?: WorkspaceUsage;
  readonly workspace: string;
  readonly workspaceConfig?: WorkspaceConfigSnapshot;
  readonly workspaceId?: string;
}
