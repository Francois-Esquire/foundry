import {
  type ExecutionObservation,
  type ExecutionRun,
  type ExecutionStatus,
  type ExecutionUsage,
  type ObservationStatus,
  SETTLED_EXECUTION_STATUSES,
} from "@foundry.sh/marbles/lib";
import { WORKS_TASKS } from "./execution";
import {
  fileSaveEvidence,
  gatewayCall,
  OBSERVATION,
  type SaveActor,
  savedEvidence,
  unrecordedGatewayCalls,
} from "./observations";

export type AuditRunStatus = ExecutionStatus;
export type AuditObservationStatus = ObservationStatus;
type AuditObservation = ExecutionObservation;

export type AuditRun = Omit<ExecutionRun, "correlation" | "input" | "owner"> & {
  readonly correlation: Readonly<Partial<Record<string, string>>>;
};

export interface RetentionPolicy {
  readonly maxTerminalEntries: number;
  readonly retentionDays: number;
}

export interface AuditRetention {
  readonly defaultPolicy: RetentionPolicy;
  readonly modules: Readonly<Record<string, RetentionPolicy>>;
}

export type AuditEvent =
  | {
      readonly retention: AuditRetention;
      readonly runs: readonly AuditRun[];
      readonly type: "snapshot";
    }
  | { readonly run: AuditRun; readonly type: "run" }
  | {
      readonly ids: readonly string[];
      readonly type: "removed";
    };

export interface AuditState {
  readonly retention?: AuditRetention;
  readonly runs: ReadonlyMap<string, AuditRun>;
}

export function applyAuditEvent(
  state: AuditState | null,
  event: AuditEvent
): AuditState {
  if (event.type === "snapshot") {
    return {
      retention: event.retention,
      runs: new Map(event.runs.map((run) => [run.id, run])),
    };
  }
  const current: AuditState = state ?? { runs: new Map() };
  if (event.type === "removed") {
    const runs = new Map(current.runs);
    for (const id of event.ids) {
      runs.delete(id);
    }
    return {
      ...(current.retention === undefined
        ? {}
        : { retention: current.retention }),
      runs,
    };
  }
  const held = current.runs.get(event.run.id);
  if (held && held.revision >= event.run.revision) {
    return current;
  }
  const runs = new Map(current.runs);
  runs.set(event.run.id, event.run);
  return {
    ...(current.retention === undefined
      ? {}
      : { retention: current.retention }),
    runs,
  };
}

export function runModule(run: AuditRun): string | undefined {
  return run.correlation.moduleId;
}

export function retentionPolicyFor(
  retention: AuditRetention | undefined,
  moduleId: string | undefined
): RetentionPolicy | undefined {
  if (retention === undefined) {
    return undefined;
  }
  return moduleId === undefined
    ? retention.defaultPolicy
    : (retention.modules[moduleId] ?? retention.defaultPolicy);
}

export interface AuditFilter {
  readonly moduleId?: string;
  readonly since?: number;
}

export function scopedRuns(
  state: AuditState,
  filter: AuditFilter = {}
): AuditRun[] {
  return [...state.runs.values()]
    .filter(
      (run) =>
        (filter.moduleId === undefined || runModule(run) === filter.moduleId) &&
        (filter.since === undefined ||
          Date.parse(run.timestamps.queuedAt) >= filter.since)
    )
    .sort((a, b) => b.sequence - a.sequence);
}

const LABELS: Readonly<Record<string, string>> = {
  [WORKS_TASKS.access]: "Access change",
  [WORKS_TASKS.agentRun]: "Agent run",
  [WORKS_TASKS.aiGenerate]: "AI generate",
  [WORKS_TASKS.aiStream]: "AI stream",
  [WORKS_TASKS.authoringTurn]: "Chat turn",
  [WORKS_TASKS.build]: "Build",
  [WORKS_TASKS.create]: "Module create",
  [WORKS_TASKS.fileCreate]: "File create",
  [WORKS_TASKS.fileRecover]: "File save recovery",
  [WORKS_TASKS.fileSave]: "File save",
  [WORKS_TASKS.import]: "Module import",
  [WORKS_TASKS.mcpResource]: "MCP resource",
  [WORKS_TASKS.mcpTool]: "MCP tool",
  [WORKS_TASKS.moduleCall]: "Inter-module call",
  [WORKS_TASKS.power]: "Module on/off",
  [WORKS_TASKS.program]: "App (Program lifetime)",
  [WORKS_TASKS.publish]: "Release publish",
  [WORKS_TASKS.save]: "Source save",
  [WORKS_TASKS.secretFetch]: "Secret proxy fetch",
  [WORKS_TASKS.select]: "Release select",
  [WORKS_TASKS.settings]: "Settings change",
  [WORKS_TASKS.sourceRecover]: "Source save recovery",
  [WORKS_TASKS.sourceSync]: "Source disk sync",
};

export function runLabel(run: AuditRun): string {
  if (isWorkflowRun(run)) {
    return `Workflow ${run.name}`;
  }
  return LABELS[run.name] ?? run.name;
}

export function isWorkflowRun(run: AuditRun): boolean {
  return run.kind === "workflow" || run.correlation.workflow !== undefined;
}

const SAVE_TASKS: ReadonlySet<string> = new Set([
  WORKS_TASKS.fileCreate,
  WORKS_TASKS.fileSave,
  WORKS_TASKS.publish,
  WORKS_TASKS.save,
  WORKS_TASKS.sourceSync,
]);

type SavedKind = "file" | "release" | "source";

export interface ArtifactSaveRow {
  readonly action: "created" | "saved";
  readonly artifactId: string;
  readonly contentId: string;
  readonly id: string;
  readonly kind: SavedKind;
  readonly moduleId?: string;
  readonly origin: SaveActor;
  readonly recoveredFrom?: string;
  readonly runId: string;
  readonly tag?: string;
  readonly updatedAt: string;
}

function committedSaves(run: AuditRun): ArtifactSaveRow[] {
  return run.observations.flatMap<ArtifactSaveRow>((observation) => {
    const source = savedEvidence(observation);
    if (source) {
      return [
        {
          action: "saved",
          artifactId: source.artifactId,
          contentId: source.contentId,
          id: `${run.id}/${observation.id}`,
          kind: source.kind,
          moduleId: source.moduleId,
          origin: source.actor,
          ...(source.recoveredFrom === undefined
            ? {}
            : { recoveredFrom: source.recoveredFrom }),
          runId: run.id,
          ...(source.tag === undefined ? {} : { tag: source.tag }),
          updatedAt: source.updatedAt,
        },
      ];
    }
    const file = fileSaveEvidence(observation);
    if (!file) {
      return [];
    }
    return [
      {
        action:
          observation.kind === "result" &&
          observation.type === OBSERVATION.create
            ? "created"
            : "saved",
        artifactId: file.artifactId,
        contentId: file.contentId,
        id: `${run.id}/${observation.id}`,
        kind: "file",
        moduleId: file.moduleId,
        origin: file.actor,
        runId: run.id,
        updatedAt: file.updatedAt,
      },
    ];
  });
}

export function artifactSaves(runs: readonly AuditRun[]): ArtifactSaveRow[] {
  const rows = runs.flatMap(committedSaves);
  const recovered = new Map<string, ArtifactSaveRow>();
  for (const row of rows) {
    if (row.recoveredFrom !== undefined) {
      recovered.set(row.recoveredFrom, row);
    }
  }
  return rows
    .filter((row) =>
      row.recoveredFrom === undefined
        ? !recovered.has(row.runId)
        : recovered.get(row.recoveredFrom) === row
    )
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function failedSaveAttempt(run: AuditRun): string | null {
  if (
    !(SAVE_TASKS.has(run.name) && SETTLED_EXECUTION_STATUSES.has(run.status)) ||
    committedSaves(run).length > 0
  ) {
    return null;
  }
  if (run.error) {
    return run.error.code;
  }
  return run.status === "complete" ? "no-change" : run.status;
}

type CallKind = "gateway" | "model-turn" | "tool-call";

export interface CallRow {
  readonly durationMs?: number;
  readonly endedAt?: string;
  readonly errorCode?: string;
  readonly id: string;
  readonly kind: CallKind;
  readonly moduleId?: string;
  readonly name: string;
  readonly provider?: string;
  readonly runId: string;
  readonly sessionId?: string;
  readonly startedAt: string;
  readonly status: AuditObservationStatus;
  readonly usage?: ExecutionUsage;
}

function callOf(run: AuditRun, observation: AuditObservation): CallRow | null {
  const base = {
    ...(observation.endedAt === undefined
      ? {}
      : {
          durationMs:
            Date.parse(observation.endedAt) - Date.parse(observation.startedAt),
          endedAt: observation.endedAt,
        }),
    ...(observation.errorCode === undefined
      ? {}
      : { errorCode: observation.errorCode }),
    id: `${run.id}/${observation.id}`,
    ...(runModule(run) === undefined ? {} : { moduleId: runModule(run) }),
    runId: run.id,
    startedAt: observation.startedAt,
    status: observation.status,
  };
  if (observation.kind === "model-turn") {
    return {
      ...base,
      kind: "model-turn",
      name: observation.model,
      ...(observation.provider === undefined
        ? {}
        : { provider: observation.provider }),
      sessionId: observation.sessionId,
      ...(observation.usage === undefined ? {} : { usage: observation.usage }),
    };
  }
  if (observation.kind === "tool-call") {
    return {
      ...base,
      kind: "tool-call",
      name: observation.name,
      sessionId: observation.sessionId,
    };
  }
  const call = gatewayCall(observation);
  if (call) {
    return {
      ...base,
      kind: "gateway",
      name:
        call.capability === undefined
          ? "Undeclared Capability"
          : `${call.capability}@${String(call.version ?? "?")}`,
    };
  }
  return null;
}

export function callRows(runs: readonly AuditRun[]): CallRow[] {
  return runs
    .flatMap((run) =>
      run.observations.flatMap((observation) => {
        const call = callOf(run, observation);
        return call ? [call] : [];
      })
    )
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function uncountedCalls(runs: readonly AuditRun[]): number {
  let count = 0;
  for (const run of runs) {
    for (const observation of run.observations) {
      count += unrecordedGatewayCalls(observation);
    }
  }
  return count;
}

const USAGE_FIELDS = ["inputTokens", "outputTokens", "totalTokens"] as const;
type UsageField = (typeof USAGE_FIELDS)[number];

export interface UsageTotal {
  readonly known: number;
  readonly unknownTurns: number;
}

export interface AuditDashboard {
  readonly byKind: readonly {
    readonly count: number;
    readonly label: string;
  }[];
  readonly byStatus: readonly {
    readonly count: number;
    readonly status: AuditRunStatus;
  }[];
  readonly calls: Readonly<Record<CallKind, number>>;
  readonly cost: "unknown";
  readonly coverage: { readonly measured: number; readonly turns: number };
  readonly runs: number;
  readonly unrecordedGatewayCalls: number;
  readonly usage: Readonly<Record<UsageField, UsageTotal>>;
}

export function auditDashboard(runs: readonly AuditRun[]): AuditDashboard {
  const byKind = new Map<string, number>();
  const byStatus = new Map<AuditRunStatus, number>();
  for (const run of runs) {
    const label = runLabel(run);
    byKind.set(label, (byKind.get(label) ?? 0) + 1);
    byStatus.set(run.status, (byStatus.get(run.status) ?? 0) + 1);
  }
  const calls = callRows(runs);
  const turns = calls.filter((call) => call.kind === "model-turn");
  const usage = Object.fromEntries(
    USAGE_FIELDS.map((field) => {
      let known = 0;
      let unknownTurns = 0;
      for (const turn of turns) {
        const value = turn.usage?.[field];
        if (value === undefined) {
          unknownTurns += 1;
        } else {
          known += value;
        }
      }
      return [field, { known, unknownTurns }];
    })
  ) as Record<UsageField, UsageTotal>;
  return {
    byKind: [...byKind]
      .map(([label, count]) => ({ count, label }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
    byStatus: [...byStatus].map(([status, count]) => ({ count, status })),
    calls: {
      gateway: calls.filter((call) => call.kind === "gateway").length,
      "model-turn": turns.length,
      "tool-call": calls.filter((call) => call.kind === "tool-call").length,
    },
    cost: "unknown",
    coverage: {
      measured: turns.filter((turn) => turn.usage !== undefined).length,
      turns: turns.length,
    },
    runs: runs.length,
    unrecordedGatewayCalls: uncountedCalls(runs),
    usage,
  };
}
