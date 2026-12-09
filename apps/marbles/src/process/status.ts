import {
  isGone,
  type ProcessState,
  processState,
} from "@foundry/lib/node/process-identity";
import { desc, inArray } from "drizzle-orm";
import { asBusy } from "~/database/busy";
import { readObserverStatus } from "~/database/changes";
import type { GenerationRecord, GenerationState } from "~/database/generations";
import { readDatabase } from "~/database/open";
import type { RunResource, Shown, StoredResource } from "~/database/resources";
import { ResourceView } from "~/database/resources";
import {
  marblesGenerations,
  marblesRecoveries,
  marblesWorkspaces,
} from "~/database/tables";
import { type ScheduleSnapshot, storedSchedules } from "~/database/triggers";
import { NODE_OWNER_LIVENESS } from "~/host/liveness";
import { stateDatabase } from "~/layout";
import type { FailedDelivery, ObserverSummary } from "~/lib/events/store";
import type { RecoveryReport } from "~/lib/recovery";
import { recoveryReportSchema } from "~/lib/recovery/report";
import { TERMINAL_RUN_STATUSES } from "~/lib/runs/store";
import { runSteps } from "~/lib/runs/trace";
import type { MonitorFailure } from "~/lib/schedule/store";
import type { ProcessStatus } from "~/process/instance";
import { readProcess } from "~/process/instance";
import { insideState } from "~/state/workspace";

export interface StatusReport {
  readonly generations: readonly GenerationStatus[];
  readonly process: ProcessStatus | null;
  readonly root: string;
  readonly workspaces: readonly WorkspaceStatus[];
}

interface GenerationStatus {
  readonly alive: boolean;
  readonly number: number;
  readonly pid: number;
  readonly state: GenerationState | "cannot tell";
}

export interface WorkspaceStatus {
  readonly alive: boolean;
  readonly artifacts: number;
  readonly config: string | null;
  readonly failedDeliveries: readonly FailedDelivery[];
  readonly host: "generation" | null;
  readonly hosted: boolean;
  readonly id: string;
  readonly lastSeen: string | null;
  readonly observers: readonly ObserverSummary[];
  readonly pid: number | null;
  readonly recovery: RecoveryReport | null;
  readonly root: string;
  readonly runs: RunsStatus;
  readonly schedules: readonly ScheduleStatus[];
  readonly sessions: number;
}

interface ScheduleStatus {
  readonly failure?: MonitorFailure;
  readonly key: string;
  readonly kind: "monitor" | null;
  readonly lastFinish: string | null;
  readonly lastStatus: string | null;
  readonly name: string;
  readonly nextDue: string | null;
  readonly running: number | null;
}

interface RunsStatus {
  readonly recent: readonly RunSummary[];
  readonly total: number;
}

interface RunSummary {
  readonly createdAt: number;
  readonly id: string;
  readonly orphaned: boolean;
  readonly status: string;
  readonly step: string;
  readonly steps: readonly { readonly name: string; readonly status: string }[];
}

interface Shows {
  readonly artifacts: number;
  readonly delivery: Awaited<ReturnType<typeof readObserverStatus>>;
  readonly recovery: RecoveryReport | null;
  readonly runs: readonly Shown<RunResource>[];
  readonly schedules: readonly ScheduleSnapshot[];
  readonly sessions: number;
}

const NOTHING_SHOWN: Shows = {
  artifacts: 0,
  delivery: { failedDeliveries: [], observers: [] },
  recovery: null,
  runs: [],
  schedules: [],
  sessions: 0,
};

const RECENT = 5;

export async function readStatus(stateRoot: string): Promise<StatusReport> {
  const durable = await asBusy(() =>
    readDatabase(stateDatabase(stateRoot), async (database) => {
      const rootView = new ResourceView({ database });
      const listed = (await rootView.all("workspace")).filter(({ ref }) =>
        insideState(stateRoot, ref.id)
      );
      const hostedRows = await database
        .select({
          hosted: marblesWorkspaces.hosted,
          id: marblesWorkspaces.id,
        })
        .from(marblesWorkspaces);
      const hostedById = new Map(hostedRows.map((row) => [row.id, row.hosted]));
      const generationRows = await database
        .select()
        .from(marblesGenerations)
        .where(
          inArray(marblesGenerations.state, ["loading", "current", "retiring"])
        )
        .orderBy(desc(marblesGenerations.number));
      const live: GenerationRecord[] = generationRows.map((row) => ({
        error: row.error,
        fingerprint: row.fingerprint,
        number: row.number,
        pid: row.pid,
        started: row.started,
        state: row.state,
        workspaces: row.workspaces,
      }));
      const recoveryRows = await database.select().from(marblesRecoveries);
      const recoveryById = new Map<string, RecoveryReport>();
      for (const row of recoveryRows) {
        const parsed = recoveryReportSchema.safeParse({
          at: row.at,
          steps: row.steps,
        });
        if (parsed.success) {
          recoveryById.set(row.scope, parsed.data);
        }
      }
      const shows = new Map<string, Shows>();
      for (const { ref } of listed) {
        const view = new ResourceView({
          database,
          scope: { workspace: ref.id },
        });
        shows.set(ref.id, {
          artifacts: await view.count("artifact"),
          delivery: await readObserverStatus(database, ref.id),
          recovery: recoveryById.get(ref.id) ?? null,
          runs: await view.runs(),
          schedules: await storedSchedules(
            database,
            ref.id,
            NODE_OWNER_LIVENESS
          ),
          sessions: await view.count("session"),
        });
      }
      return { hostedById, listed, live, shows };
    })
  );
  const records = durable?.listed ?? [];
  const live = durable?.live ?? [];
  const generations = live.map(generationStatus);
  const index = generations.findIndex(
    (generation) => generation.state === "current" && generation.alive
  );
  const current =
    index === -1
      ? undefined
      : {
          pid: live[index]?.pid ?? 0,
          workspaces: live[index]?.workspaces ?? [],
        };
  return {
    generations,
    process: readProcess(stateRoot) ?? null,
    root: stateRoot,
    workspaces: records.map((record) =>
      readWorkspaceStatus(
        current,
        record,
        durable?.hostedById.get(record.ref.id) ?? false,
        durable?.shows.get(record.ref.id) ?? NOTHING_SHOWN
      )
    ),
  };
}

function generationStatus(record: GenerationRecord): GenerationStatus {
  const seen = processOf(record);
  return {
    alive: seen === "running",
    number: record.number,
    pid: record.pid,
    state: seen === "unknown" ? "cannot tell" : record.state,
  };
}

function processOf(record: GenerationRecord): ProcessState {
  if (record.pid <= 0) {
    return "gone";
  }
  if (record.started === null) {
    return "unknown";
  }
  return processState({ pid: record.pid, started: record.started });
}

interface CurrentHost {
  readonly pid: number;
  readonly workspaces: readonly string[];
}

function readWorkspaceStatus(
  current: CurrentHost | undefined,
  { value: record }: StoredResource<"workspace">,
  hosted: boolean,
  shows: Shows
): WorkspaceStatus {
  const host =
    hosted && current?.workspaces.includes(record.id) === true
      ? current
      : undefined;
  return {
    alive: host !== undefined,
    artifacts: shows.artifacts,
    config: record.config,
    failedDeliveries: shows.delivery.failedDeliveries,
    host: host === undefined ? null : "generation",
    hosted,
    id: record.id,
    lastSeen: record.lastSeen,
    observers: shows.delivery.observers,
    pid: host?.pid ?? null,
    recovery: shows.recovery,
    root: record.root,
    runs: runsStatus(shows.runs),
    schedules: shows.schedules.map(scheduleStatus),
    sessions: shows.sessions,
  };
}

function scheduleStatus(stored: ScheduleSnapshot): ScheduleStatus {
  return {
    ...(stored.failure === undefined ? {} : { failure: stored.failure }),
    key: stored.key,
    kind: stored.kind === "monitor" ? "monitor" : null,
    lastFinish: stored.lastSettledAt ?? null,
    lastStatus: stored.lastStatus ?? null,
    name: stored.label,
    nextDue: stored.nextDue ?? null,
    running: stored.running,
  };
}

function runsStatus(shown: readonly Shown<RunResource>[]): RunsStatus {
  const runs = shown.map(
    ({ value: { owner, record } }): RunSummary => ({
      createdAt: record.timestamps.createdAt,
      id: record.id,
      orphaned:
        !TERMINAL_RUN_STATUSES.has(record.status) &&
        (owner === null || isGone(owner)),
      status: record.status,
      step: record.step,
      steps: runSteps(record).map(({ name, status }) => ({ name, status })),
    })
  );
  return { recent: runs.slice(0, RECENT), total: runs.length };
}
