import type { ProcessIdentity } from "@foundry/lib/process-identity";
import type {
  JobOutcome,
  Occurrence,
  Schedule as StoredSchedule,
} from "@foundry/scheduling";
import type { ScheduleStoreService } from "@foundry/scheduling/store";
import { makeSqliteScheduleStore } from "@foundry/scheduling/store/sqlite";
import { and, eq, isNotNull } from "drizzle-orm";
import { asBusy } from "~/database/busy";
import type { ChangeRecorder } from "~/database/changes";
import { changeChannelFor } from "~/database/changes";
import { readExecution } from "~/database/executions";
import { marblesMonitorStates } from "~/database/tables";
import type { StoreDatabase } from "~/database/types";
import { RecordsGate } from "~/lib/events/records-gate";
import { MONITORS_KEY } from "~/lib/events/source";
import type { OwnerLiveness } from "~/lib/recovery/liveness";
import { PORTABLE_OWNER_LIVENESS } from "~/lib/recovery/liveness";
import { runStoreEffect } from "~/lib/runs/records";
import { outcomeOf, scheduledTarget } from "~/lib/schedule";
import { refusedAt } from "~/lib/schedule/dispatch";
import type {
  MonitorEvent,
  MonitorFailure,
  MonitorState,
  MonitorTransition,
  MonitorTransitionOutcome,
  MonitorTransitionResult,
} from "~/lib/schedule/monitor-state";
import {
  applyMonitorTransition,
  monitorFailureSchema,
  monitorStateSchema,
  storedMonitorState,
} from "~/lib/schedule/monitor-state";
import type {
  MonitorEventSink,
  MonitorEvents,
  MonitorEventTicket,
  TriggerStore,
} from "~/lib/schedule/store";
import {
  gatedScheduleStore,
  MonitorEventDispatcher,
} from "~/lib/schedule/store";

type DatabaseTriggerEventMode =
  | {
      readonly changes: ChangeRecorder;
      readonly kind: "integrated";
      readonly location?: string;
    }
  | {
      readonly kind: "external";
      readonly onEvents?: MonitorEventSink;
    };

export interface DatabaseTriggerStoreOptions {
  readonly database: StoreDatabase;
  readonly events: DatabaseTriggerEventMode;
  readonly now?: () => number;
  readonly scope: string;
}

type TriggerEventDelivery =
  | { readonly changes: ChangeRecorder; readonly kind: "integrated" }
  | { readonly dispatcher: MonitorEventDispatcher; readonly kind: "external" };

export class DatabaseTriggerStore implements TriggerStore {
  readonly monitorEvents: MonitorEvents;
  readonly #database: StoreDatabase;
  readonly #delivery: TriggerEventDelivery;
  readonly #now: () => number;
  readonly #scope: string;
  readonly #gate = new RecordsGate("the trigger store is closed");
  readonly #schedules: ScheduleStoreService;

  constructor(options: DatabaseTriggerStoreOptions) {
    this.#database = options.database;
    this.#scope = options.scope;
    this.#now = options.now ?? Date.now;
    if (options.events.kind === "integrated") {
      if (options.events.changes.scope !== options.scope) {
        throw new Error(
          `the change recorder of workspace ${options.events.changes.scope} cannot record workspace ${options.scope}'s triggers`
        );
      }
      this.#delivery = {
        changes: options.events.changes,
        kind: "integrated",
      };
      this.monitorEvents = {
        channel: changeChannelFor(
          options.database,
          options.scope,
          options.events.location
        ),
        kind: "integrated",
      };
    } else {
      const dispatcher = new MonitorEventDispatcher(options.events.onEvents);
      this.#delivery = { dispatcher, kind: "external" };
      this.monitorEvents = {
        kind: "external",
        observe: (sink) => dispatcher.observe(sink),
      };
    }
    this.#schedules = gatedScheduleStore(
      makeSqliteScheduleStore({
        database: options.database,
        scope: options.scope,
      }),
      (call) => this.#call(call)
    );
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
      return parsedMonitorFailures(rows);
    });
  }

  monitorState(key: string): Promise<MonitorState | undefined> {
    return this.#call(async () => {
      const [row] = await this.#database
        .select({
          failure: marblesMonitorStates.failure,
          observed: marblesMonitorStates.observed,
          pending: marblesMonitorStates.pending,
          pollFailure: marblesMonitorStates.pollFailure,
        })
        .from(marblesMonitorStates)
        .where(this.#monitorKey(key));
      return row === undefined ? undefined : monitorStateOf(row);
    });
  }

  saveMonitorState(key: string, state: MonitorState): Promise<void> {
    return this.#call(async () => {
      const normalized = storedMonitorState(key, state);
      const values = monitorRowValues(normalized);
      await this.#database
        .insert(marblesMonitorStates)
        .values({ ...values, key, scope: this.#scope })
        .onConflictDoUpdate({
          set: values,
          target: [marblesMonitorStates.scope, marblesMonitorStates.key],
        });
    });
  }

  transitionMonitor(
    key: string,
    transition: MonitorTransition
  ): Promise<MonitorTransitionResult> {
    if (this.#delivery.kind === "integrated") {
      const { changes } = this.#delivery;
      return this.#call(async () => {
        const cause = changes.cause();
        const at = new Date(this.#now()).toISOString();
        return await this.#database.transaction(async (transaction) => {
          const outcome = await this.#applyTransition(
            transaction,
            key,
            transition,
            at
          );
          await changes.record(
            transaction,
            MONITORS_KEY,
            outcome.events,
            cause
          );
          return { applied: outcome.applied, state: outcome.state };
        });
      });
    }
    const { dispatcher } = this.#delivery;
    return this.#gate.run(async () => {
      const at = new Date(this.#now()).toISOString();
      let ticket: MonitorEventTicket | undefined;
      let committed: {
        readonly applied: boolean;
        readonly events: readonly MonitorEvent[];
        readonly state: MonitorState | undefined;
      };
      try {
        committed = await asBusy(() =>
          this.#database.transaction(async (transaction) => {
            const outcome = await this.#applyTransition(
              transaction,
              key,
              transition,
              at
            );
            if (outcome.events.length > 0) {
              ticket = dispatcher.reserve();
            }
            return {
              applied: outcome.applied,
              events: outcome.events,
              state: outcome.state,
            };
          })
        );
      } catch (error) {
        ticket?.cancel();
        throw error;
      }
      if (ticket !== undefined) {
        await ticket.deliver(committed.events);
      }
      return { applied: committed.applied, state: committed.state };
    });
  }

  schedules(): Promise<ScheduleStoreService> {
    return this.#call(() => Promise.resolve(this.#schedules));
  }

  async #applyTransition(
    transaction: Pick<StoreDatabase, "insert" | "select">,
    key: string,
    transition: MonitorTransition,
    at: string
  ): Promise<MonitorTransitionOutcome> {
    const [existing] = await transaction
      .select({
        failure: marblesMonitorStates.failure,
        observed: marblesMonitorStates.observed,
        pending: marblesMonitorStates.pending,
        pollFailure: marblesMonitorStates.pollFailure,
      })
      .from(marblesMonitorStates)
      .where(this.#monitorKey(key));
    const previous =
      existing === undefined ? undefined : monitorStateOf(existing);
    const outcome = applyMonitorTransition(key, previous, transition, at);
    if (outcome.changed && outcome.state !== undefined) {
      const values = monitorRowValues(outcome.state);
      await transaction
        .insert(marblesMonitorStates)
        .values({ ...values, key, scope: this.#scope })
        .onConflictDoUpdate({
          set: values,
          target: [marblesMonitorStates.scope, marblesMonitorStates.key],
        });
    }
    return outcome;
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
  "failure" | "observed" | "pending" | "pollFailure"
>;

function monitorRowValues(state: MonitorState) {
  return {
    failure: state.failure ?? null,
    observed: state.observed as Record<string, unknown>,
    pending:
      state.pending === undefined
        ? null
        : { input: state.pending.input, workflow: state.pending.workflow },
    pollFailure: state.pollFailure ?? null,
  };
}

function failureOf(value: unknown): MonitorFailure | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  const parsed = monitorFailureSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function monitorStateOf(row: MonitorRow): MonitorState {
  const { failure, observed, pending, pollFailure } = monitorStateSchema.parse({
    ...(row.failure === null ? {} : { failure: row.failure }),
    observed: row.observed,
    ...(row.pending === null ? {} : { pending: row.pending }),
    ...(row.pollFailure === null ? {} : { pollFailure: row.pollFailure }),
  });
  return {
    ...(failure === undefined ? {} : { failure }),
    observed,
    ...(pending === undefined
      ? {}
      : { pending: { input: pending.input, workflow: pending.workflow } }),
    ...(pollFailure === undefined ? {} : { pollFailure }),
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

function parsedMonitorFailures(
  rows: readonly { readonly failure: unknown; readonly key: string }[]
): Map<string, MonitorFailure> {
  return new Map(
    rows.flatMap((row) => {
      const failure = failureOf(row.failure);
      return failure === undefined ? [] : [[row.key, failure] as const];
    })
  );
}

async function storedMonitorMetadata(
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
  return { failures: parsedMonitorFailures(monitors), pending };
}

async function scheduleSnapshotOf(
  database: StoreDatabase,
  scope: string,
  store: ScheduleStoreService,
  schedule: StoredSchedule,
  monitors: {
    readonly failures: ReadonlyMap<string, MonitorFailure>;
    readonly pending: ReadonlyMap<string, string>;
  },
  liveness: OwnerLiveness
): Promise<ScheduleSnapshot> {
  const target = scheduledTarget(schedule.target);
  const kind = target?.kind ?? "schedule";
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
    const monitors = await storedMonitorMetadata(database, scope);
    const stored: ScheduleSnapshot[] = [];
    for (const schedule of schedules) {
      stored.push(
        await scheduleSnapshotOf(
          database,
          scope,
          store,
          schedule,
          monitors,
          liveness
        )
      );
    }
    return stored;
  });
}
