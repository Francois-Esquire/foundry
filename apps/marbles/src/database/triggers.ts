import type { ProcessIdentity } from "@foundry/lib/process-identity";
import type {
  JobOutcome,
  Occurrence,
  ScheduleCursor,
  Schedule as StoredSchedule,
} from "@foundry/scheduling";
import type { ScheduleStoreService } from "@foundry/scheduling/store";
import { makeSqliteScheduleStore } from "@foundry/scheduling/store/sqlite";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { asBusy } from "~/database/busy";
import { readExecution } from "~/database/executions";
import { marblesMonitorStates } from "~/database/tables";
import type { StoreDatabase } from "~/database/types";
import { RecordsGate } from "~/lib/events/records-gate";
import type { OwnerLiveness } from "~/lib/recovery/liveness";
import { PORTABLE_OWNER_LIVENESS } from "~/lib/recovery/liveness";
import { runStoreEffect } from "~/lib/runs/records";
import { outcomeOf, scheduledTarget } from "~/lib/schedule";
import { refusedAt } from "~/lib/schedule/dispatch";
import type {
  MonitorFailure,
  MonitorFailureStage,
  MonitorState,
  TriggerStore,
} from "~/lib/schedule/store";
import {
  gatedScheduleStore,
  monitorFailureSchema,
  monitorStateSchema,
  storedMonitorState,
} from "~/lib/schedule/store";

export interface DatabaseTriggerStoreOptions {
  readonly database: StoreDatabase;
  readonly scope: string;
}

export class DatabaseTriggerStore implements TriggerStore {
  readonly #database: StoreDatabase;
  readonly #scope: string;
  readonly #gate = new RecordsGate("the trigger store is closed");
  readonly #schedules: ScheduleStoreService;

  constructor(options: DatabaseTriggerStoreOptions) {
    this.#database = options.database;
    this.#scope = options.scope;
    this.#schedules = gatedScheduleStore(
      makeSqliteScheduleStore({
        database: options.database,
        scope: options.scope,
      }),
      (call) => this.#call(call)
    );
  }

  clearMonitorFailure(key: string, stage?: MonitorFailureStage): Promise<void> {
    return this.#call(async () => {
      const match =
        stage === undefined
          ? this.#monitorKey(key)
          : and(
              this.#monitorKey(key),
              sql`json_valid(${marblesMonitorStates.failure}) and json_extract(${marblesMonitorStates.failure}, '$.stage') = ${stage}`
            );
      await this.#database
        .update(marblesMonitorStates)
        .set({ failure: null })
        .where(match);
    });
  }

  clearPendingLaunch(key: string): Promise<void> {
    return this.#call(async () => {
      await this.#database
        .update(marblesMonitorStates)
        .set({ pending: null })
        .where(this.#monitorKey(key));
    });
  }

  close(): Promise<void> {
    return this.#gate.close();
  }

  forgetMonitor(key: string): Promise<void> {
    return this.#call(async () => {
      await this.#database
        .delete(marblesMonitorStates)
        .where(this.#monitorKey(key));
    });
  }

  monitorFailures(): Promise<ReadonlyMap<string, MonitorFailure>> {
    return this.#call(async () => {
      const rows = await this.#database
        .select({
          failure: marblesMonitorStates.failure,
          key: marblesMonitorStates.key,
        })
        .from(marblesMonitorStates)
        .where(
          and(
            eq(marblesMonitorStates.scope, this.#scope),
            isNotNull(marblesMonitorStates.failure)
          )
        );
      const failures = new Map<string, MonitorFailure>();
      for (const row of rows) {
        const parsed = parsedMonitorFailure(row.failure);
        if (parsed !== undefined) {
          failures.set(row.key, parsed);
        }
      }
      return failures;
    });
  }

  monitorState(key: string): Promise<MonitorState | undefined> {
    return this.#call(async () => {
      const [row] = await this.#database
        .select({
          failure: marblesMonitorStates.failure,
          observed: marblesMonitorStates.observed,
          pending: marblesMonitorStates.pending,
        })
        .from(marblesMonitorStates)
        .where(this.#monitorKey(key));
      return row === undefined ? undefined : monitorStateOf(row);
    });
  }

  saveMonitorFailure(key: string, failure: MonitorFailure): Promise<void> {
    return this.#call(async () => {
      const parsed = monitorFailureSchema.parse(failure);
      await this.#database
        .insert(marblesMonitorStates)
        .values({
          failure: parsed,
          key,
          observed: {},
          pending: null,
          scope: this.#scope,
        })
        .onConflictDoUpdate({
          set: { failure: parsed },
          target: [marblesMonitorStates.scope, marblesMonitorStates.key],
        });
    });
  }

  saveMonitorState(key: string, state: MonitorState): Promise<void> {
    return this.#call(async () => {
      const { failure, observed, pending } = storedMonitorState(key, state);
      const values = {
        failure: failure ?? null,
        observed,
        pending:
          pending === undefined
            ? null
            : { input: pending.input, workflow: pending.workflow },
      };
      await this.#database
        .insert(marblesMonitorStates)
        .values({ ...values, key, scope: this.#scope })
        .onConflictDoUpdate({
          set: values,
          target: [marblesMonitorStates.scope, marblesMonitorStates.key],
        });
    });
  }

  schedules(): Promise<ScheduleStoreService> {
    return this.#call(() => Promise.resolve(this.#schedules));
  }

  #monitorKey(key: string) {
    return and(
      eq(marblesMonitorStates.scope, this.#scope),
      eq(marblesMonitorStates.key, key)
    );
  }

  #call<T>(call: () => Promise<T>): Promise<T> {
    return this.#gate.run(() => asBusy(call));
  }
}

type MonitorRow = Pick<
  typeof marblesMonitorStates.$inferSelect,
  "failure" | "observed" | "pending"
>;

function parsedMonitorFailure(raw: unknown): MonitorFailure | undefined {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  const parsed = monitorFailureSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

function monitorStateOf(row: MonitorRow): MonitorState {
  const failure = parsedMonitorFailure(row.failure);
  const { observed, pending } = monitorStateSchema.parse({
    observed: row.observed,
    ...(row.pending === null ? {} : { pending: row.pending }),
  });
  return {
    ...(failure === undefined ? {} : { failure }),
    observed,
    ...(pending === undefined
      ? {}
      : {
          pending: { input: pending.input, workflow: pending.workflow },
        }),
  };
}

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
  const run = await readExecution(database, scope, state.jobId);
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
  database: StoreDatabase,
  scope: string
): Promise<{
  readonly failures: ReadonlyMap<string, MonitorFailure>;
  readonly pending: ReadonlyMap<string, string>;
}> {
  const monitors = await database
    .select({
      failure: marblesMonitorStates.failure,
      key: marblesMonitorStates.key,
      pending: marblesMonitorStates.pending,
    })
    .from(marblesMonitorStates)
    .where(eq(marblesMonitorStates.scope, scope));
  const pending = new Map(
    monitors.flatMap((row) =>
      row.pending === null ? [] : [[row.key, row.pending.workflow] as const]
    )
  );
  const failures = new Map(
    monitors.flatMap((row) => {
      const parsed = parsedMonitorFailure(row.failure);
      return parsed === undefined ? [] : [[row.key, parsed] as const];
    })
  );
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
  scope: string,
  liveness: OwnerLiveness = PORTABLE_OWNER_LIVENESS
): Promise<readonly ScheduleSnapshot[]> {
  return asBusy(async () => {
    const store = makeSqliteScheduleStore({ database, scope });
    const schedules = [...(await runStoreEffect(store.listSchedules))].sort(
      (a, b) => a.id.localeCompare(b.id)
    );
    const monitors = await monitorStatesForScope(database, scope);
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
