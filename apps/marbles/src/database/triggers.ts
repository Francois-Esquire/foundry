import type { ProcessIdentity } from "@foundry/lib/process-identity";
import type {
  JobOutcome,
  Occurrence,
  ScheduleCursor,
  Schedule as StoredSchedule,
} from "@foundry/scheduling";
import { makeSqliteScheduleStore } from "@foundry/scheduling/store/sqlite";
import { asBusy } from "~/database/busy";
import { readExecution } from "~/database/executions";
import type { StoreDatabase } from "~/database/types";
import type { OwnerLiveness } from "~/lib/recovery/liveness";
import { PORTABLE_OWNER_LIVENESS } from "~/lib/recovery/liveness";
import { runStoreEffect } from "~/lib/runs/records";
import { outcomeOf, scheduledTarget } from "~/lib/schedule";
import { refusedAt } from "~/lib/schedule/dispatch";
import type { MonitorFailure } from "~/lib/schedule/store";
import { monitorFailureSchema } from "~/lib/schedule/store";
import { readMonitors } from "~/storage/monitors";
export interface ScheduleSnapshot {
  readonly failure?: MonitorFailure;
  readonly key: string;
  readonly kind: "schedule" | "monitor";
  readonly label: string;
  readonly lastSettledAt?: string;
  readonly lastStatus?: JobOutcome;
  readonly nextDue?: string;
  readonly pending?: string;
  readonly running: number | null;
}

interface LatestOutcome {
  readonly lastSettledAt?: string;
  readonly lastStatus?: JobOutcome;
  readonly running: number | null;
}

const isoOf = (at: number) => new Date(at).toISOString();

const liveOwner = (
  owner: ProcessIdentity | undefined,
  liveness: OwnerLiveness
): number | null =>
  owner === undefined || liveness.isGone(owner) ? null : owner.pid;

async function latestOutcomeOf(
  database: StoreDatabase,
  scope: string,
  occurrence: Occurrence | undefined,
  liveness: OwnerLiveness
): Promise<LatestOutcome> {
  if (occurrence === undefined) {
    return { running: null };
  }
  const { state } = occurrence;
  if (state.kind === "settled") {
    return {
      lastSettledAt: isoOf(state.settledAt),
      lastStatus: state.outcome,
      running: null,
    };
  }
  if (state.kind === "claimed") {
    return { running: liveOwner(state.lease.owner, liveness) };
  }
  if (state.kind !== "dispatched") {
    return { running: null };
  }
  const refused = refusedAt(state.jobId);
  if (refused !== undefined) {
    return {
      lastSettledAt: isoOf(refused),
      lastStatus: "failed",
      running: null,
    };
  }
  const run = await readExecution(database, state.jobId, scope);
  if (run === null) {
    return { lastStatus: "cancelled", running: null };
  }
  const outcome = outcomeOf(run.status);
  return outcome === undefined
    ? { running: liveOwner(run.owner, liveness) }
    : {
        lastSettledAt: run.timestamps.settledAt ?? run.timestamps.updatedAt,
        lastStatus: outcome,
        running: null,
      };
}

async function monitorStatesForScope(
  directory: string,
  scope: string
): Promise<{
  readonly failures: ReadonlyMap<string, MonitorFailure>;
  readonly pending: ReadonlyMap<string, string>;
}> {
  const entries = Object.entries(await readMonitors(directory, scope));
  const pending = new Map<string, string>();
  const failures = new Map<string, MonitorFailure>();
  for (const [key, monitor] of entries) {
    if (monitor.pending) {
      pending.set(key, monitor.pending.workflow);
    }
    const parsed = monitorFailureSchema.safeParse(monitor.failure);
    if (parsed.success) {
      failures.set(key, parsed.data);
    }
  }
  return { failures, pending };
}

function snapshotOfSchedule(
  schedule: Awaited<
    ReturnType<typeof runStoreEffect<readonly StoredSchedule[]>>
  >[number],
  latest: LatestOutcome,
  cursor: ScheduleCursor | undefined,
  monitors: {
    readonly failures: ReadonlyMap<string, MonitorFailure>;
    readonly pending: ReadonlyMap<string, string>;
  }
): ScheduleSnapshot {
  const target = scheduledTarget(schedule.target);
  const kind = target?.kind ?? "schedule";
  const settled = cursor?.lastSettledAt;
  const nextDueAt = cursor?.nextDueAt ?? null;
  const launch =
    kind === "monitor" ? monitors.pending.get(schedule.id) : undefined;
  const failure =
    kind === "monitor" ? monitors.failures.get(schedule.id) : undefined;
  return {
    ...(failure === undefined ? {} : { failure }),
    key: schedule.id,
    kind,
    label: target?.label ?? schedule.id,
    ...(settled === undefined ? {} : { lastSettledAt: isoOf(settled) }),
    ...latest,
    ...(nextDueAt === null ? {} : { nextDue: isoOf(nextDueAt) }),
    ...(launch === undefined ? {} : { pending: launch }),
  };
}

export function storedSchedules(
  database: StoreDatabase,
  directory: string,
  scope: string,
  liveness: OwnerLiveness = PORTABLE_OWNER_LIVENESS
): Promise<readonly ScheduleSnapshot[]> {
  return asBusy(async () => {
    const store = makeSqliteScheduleStore({ database, scope });
    const schedules = [...(await runStoreEffect(store.listSchedules))].sort(
      (a, b) => a.id.localeCompare(b.id)
    );
    const monitors = await monitorStatesForScope(directory, scope);
    const stored: ScheduleSnapshot[] = [];
    for (const schedule of schedules) {
      const cursor = await runStoreEffect(store.getCursor(schedule.id));
      const occurrences = await runStoreEffect(
        store.listOccurrences({ scheduleId: schedule.id })
      );
      const latest = await latestOutcomeOf(
        database,
        scope,
        occurrences.filter((each) => each.state.kind !== "skipped").at(-1),
        liveness
      );
      stored.push(snapshotOfSchedule(schedule, latest, cursor, monitors));
    }
    return stored;
  });
}
