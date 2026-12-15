import type { SessionRef } from "~/lib/definitions/types";
import type { ExecutionRun } from "~/lib/executions/record";
import { SETTLED_EXECUTION_STATUSES } from "~/lib/executions/statuses";
import type { TerminalStatus } from "~/lib/runs/output";
import type { RunRecord } from "~/lib/runs/records";
import { TERMINAL_RUN_STATUSES } from "~/lib/runs/store";
import type { PendingApprovalSummary } from "~/lib/sandbox/interactions";

export const AGENT_DISPATCH = "agent-dispatch";

export type ProjectedRunStatus =
  | TerminalStatus
  | "awaiting_approval"
  | "queued"
  | "running"
  | "suspended";

export interface ProjectedRunIdentity {
  readonly kind: "agent" | "workflow";
  readonly name: string;
  readonly runId: string;
  readonly session?: SessionRef;
}

export interface ProjectedRunDetails extends ProjectedRunIdentity {
  endedAt?: string;
  error?: string;
  output?: unknown;
  pendingApproval?: PendingApprovalSummary;
  queuedAt?: string;
  startedAt?: string;
  text?: string;
}

export interface ProjectedRunInfo extends ProjectedRunDetails {
  readonly status: ProjectedRunStatus;
}

export interface ProjectedRunQuery {
  readonly kind?: "agent" | "workflow";
  readonly name?: string;
  readonly status?: readonly ProjectedRunStatus[];
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function named(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function sessionOf(input: unknown): SessionRef | undefined {
  const session = field(input, "session");
  return named(field(session, "id")) === undefined
    ? undefined
    : (session as SessionRef);
}

function correlationSession(
  correlation: Readonly<Record<string, string>> | undefined
): SessionRef | undefined {
  const raw = correlation?.agentSession;
  if (raw === undefined) {
    return undefined;
  }
  try {
    return sessionOf({ session: JSON.parse(raw) as unknown });
  } catch {
    return undefined;
  }
}

function isoOf(at: number | null | undefined): string | undefined {
  return at === null || at === undefined
    ? undefined
    : new Date(at).toISOString();
}

export function normalizeRunStatus(
  status: RunRecord["status"] | ExecutionRun["status"]
): ProjectedRunStatus {
  if (status === "complete") {
    return "completed";
  }
  if (status === "interrupted") {
    return "failed";
  }
  return status;
}

export function deriveRunIdentity(
  runId: string,
  stepName: string,
  input: unknown,
  correlation?: Readonly<Record<string, string>>
): ProjectedRunIdentity {
  if (stepName !== AGENT_DISPATCH) {
    return { kind: "workflow", name: stepName, runId };
  }
  const session = sessionOf(input) ?? correlationSession(correlation);
  return {
    kind: "agent",
    name:
      named(field(input, "agentId")) ??
      named(field(input, "agent")) ??
      named(correlation?.agentId) ??
      stepName,
    runId,
    ...(session === undefined ? {} : { session }),
  };
}

function applyRunOutput(
  record: {
    readonly kind: "agent" | "workflow";
    output?: unknown;
    text?: string;
  },
  output: unknown
): void {
  if (record.kind !== "agent") {
    record.output = output;
    return;
  }
  const text = field(output, "text");
  record.output = field(output, "output");
  if (typeof text === "string") {
    record.text = text;
  }
}

export function snapshotRunTimes(
  status: RunRecord["status"] | ExecutionRun["status"],
  stored: RunRecord | null | undefined,
  execution: ExecutionRun | null | undefined
): Pick<ProjectedRunInfo, "endedAt" | "queuedAt" | "startedAt"> {
  const normalized = normalizeRunStatus(status);
  const terminal =
    normalized === "completed" ||
    normalized === "failed" ||
    normalized === "cancelled";
  const queuedAt =
    execution?.timestamps.queuedAt ?? isoOf(stored?.timestamps.createdAt);
  const startedAt =
    execution?.timestamps.startedAt ?? isoOf(stored?.timestamps.startedAt);
  const endedAt = terminal
    ? (isoOf(stored?.timestamps.completedAt ?? stored?.timestamps.failedAt) ??
      execution?.timestamps.settledAt)
    : undefined;
  return {
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(queuedAt === undefined ? {} : { queuedAt }),
    ...(startedAt === undefined ? {} : { startedAt }),
  };
}

export function durableRunDetails(
  runId: string,
  stored: RunRecord | null | undefined,
  execution: ExecutionRun | null | undefined
): ProjectedRunDetails | undefined {
  const known =
    stored ?? (execution?.kind === "workflow" ? execution : undefined);
  if (known === undefined) {
    return undefined;
  }
  const record: ProjectedRunDetails = deriveRunIdentity(
    runId,
    stored?.step ?? execution?.name ?? "",
    stored?.input ?? execution?.input,
    execution?.correlation
  );
  const status = stored?.status ?? execution?.status ?? "queued";
  if (stored?.status === "complete") {
    applyRunOutput(record, stored.output);
    return record;
  }
  const errorMessage = stored?.error?.message ?? execution?.error?.message;
  if (
    errorMessage !== undefined &&
    (SETTLED_EXECUTION_STATUSES as ReadonlySet<string>).has(status)
  ) {
    record.error = errorMessage;
  }
  return record;
}

export function durableRunInfo(
  runId: string,
  stored: RunRecord | null | undefined,
  execution: ExecutionRun | null | undefined
): ProjectedRunInfo | undefined {
  const details = durableRunDetails(runId, stored, execution);
  if (details === undefined) {
    return undefined;
  }
  const rawStatus = stored?.status ?? execution?.status ?? "queued";
  return {
    ...details,
    ...snapshotRunTimes(rawStatus, stored, execution),
    status: normalizeRunStatus(rawStatus),
  };
}

export function runSummaryFromRecord(
  record: RunRecord,
  workspaceId: string,
  includeTrace: boolean
) {
  const base = deriveRunIdentity(record.id, record.step, record.input);
  const status = normalizeRunStatus(record.status);
  const terminal = TERMINAL_RUN_STATUSES.has(record.status);
  const endedAt = terminal
    ? isoOf(record.timestamps.completedAt ?? record.timestamps.failedAt)
    : undefined;
  const startedAt = isoOf(record.timestamps.startedAt);
  return {
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(terminal && record.error !== null
      ? { error: record.error.message }
      : {}),
    id: record.id,
    kind: base.kind,
    name: base.name,
    queuedAt: new Date(record.timestamps.createdAt).toISOString(),
    ...(includeTrace ? { record } : {}),
    ...(base.session === undefined ? {} : { session: base.session }),
    ...(startedAt === undefined ? {} : { startedAt }),
    status,
    workspaceId,
  };
}

export function matchesRunQuery(
  item: {
    readonly kind: "agent" | "workflow";
    readonly name: string;
    readonly status: ProjectedRunStatus;
  },
  query: ProjectedRunQuery | undefined
): boolean {
  if (query === undefined) {
    return true;
  }
  const statusMatches =
    query.status === undefined ||
    query.status.includes(item.status) ||
    (item.status === "awaiting_approval" && query.status.includes("running"));
  return (
    (query.kind === undefined || item.kind === query.kind) &&
    (query.name === undefined || item.name === query.name) &&
    statusMatches
  );
}
