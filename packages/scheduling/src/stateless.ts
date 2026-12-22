import { closeInstance, openInstance } from "@foundry/lib/instance-identity";
import {
  neverGone,
  type ProcessIdentity,
  portableProcess,
} from "@foundry/lib/process-identity";
import { Clock, Effect } from "effect";
import { firstDue, validateCadence, validatePolicies } from "./cadence";
import {
  DEFAULT_CLAIM_TTL_MS,
  DEFAULT_MAX_OCCURRENCES,
  DEFAULT_SETTLE_POLL_MS,
  earliest,
} from "./defaults";
import type { ScheduleDispatchService } from "./dispatch";
import {
  type DispatchedOccurrence,
  type Instant,
  type JobOutcome,
  type Occurrence,
  type OccurrenceId,
  type RegisterScheduleInput,
  type Schedule,
  type ScheduleCursor,
  type ScheduleError,
  type ScheduleId,
  ScheduleNotFoundError,
  type SchedulerOwner,
} from "./domain";
import {
  type Commit,
  type Evaluation,
  makeEvaluator,
  makeStoreCommit,
  sameJson,
  settleCursor,
} from "./evaluator";
import type { ScheduleStoreService } from "./store/index";

const upcomingDueAfter = (store: ScheduleStoreService, after: Instant) =>
  store.nextDueAt === undefined
    ? Effect.succeed<Instant | null>(null)
    : Effect.map(store.nextDueAt(after), (upcoming) =>
        upcoming !== undefined && upcoming > after ? upcoming : null
      );

export interface StatelessScheduleOptions {
  readonly commit?: Commit;
  readonly nextEventId?: () => string;
  readonly now?: Instant;
}

export interface TriggerScheduleNowOptions extends StatelessScheduleOptions {
  readonly claimTtlMs?: number;
  readonly isOwnerGone?: (owner: ProcessIdentity) => boolean;
  readonly maxOccurrencesPerSchedule?: number;
  readonly owner?: SchedulerOwner;
}

export interface RecordSettlementOptions extends StatelessScheduleOptions {
  readonly maxOccurrencesPerSchedule?: number;
  readonly settledAt?: Instant;
}

const resolveCommit = (
  store: ScheduleStoreService,
  options: StatelessScheduleOptions
): Commit => options.commit ?? makeStoreCommit(store, options.nextEventId);

const retryingScheduleConflicts = <A>(
  attempt: Effect.Effect<A, ScheduleError>
) =>
  Effect.retry(attempt, {
    times: 3,
    while: (error) => error._tag === "ScheduleConflictError",
  });

const retryingWriteConflicts = <A>(attempt: Effect.Effect<A, ScheduleError>) =>
  Effect.retry(attempt, {
    times: 3,
    while: (error) =>
      error._tag === "ScheduleConflictError" ||
      error._tag === "CursorConflictError",
  });

const requireSchedule = (store: ScheduleStoreService, id: ScheduleId) =>
  Effect.flatMap(store.getSchedule(id), (schedule) =>
    schedule === undefined
      ? Effect.fail(new ScheduleNotFoundError({ id }))
      : Effect.succeed(schedule)
  );

export const registerSchedule = (
  store: ScheduleStoreService,
  input: RegisterScheduleInput,
  options: StatelessScheduleOptions = {}
): Effect.Effect<Schedule, ScheduleError> => {
  const commit = resolveCommit(store, options);
  return retryingWriteConflicts(
    Effect.gen(function* () {
      const cadence = yield* validateCadence(input.cadence);
      const misfire = input.misfire ?? "run-once";
      const overlap = input.overlap ?? "skip";
      yield* validatePolicies(cadence, overlap, misfire);
      const now = options.now ?? (yield* Clock.currentTimeMillis);
      const existing = yield* store.getSchedule(input.id);
      const previous = yield* store.getCursor(input.id);
      const schedule: Schedule = {
        cadence,
        createdAt: existing?.createdAt ?? now,
        id: input.id,
        ...(input.links === undefined ? {} : { links: input.links }),
        misfire,
        overlap,
        state: input.state ?? existing?.state ?? "active",
        target: input.target,
      };
      const keepsCursor =
        existing !== undefined &&
        previous !== undefined &&
        sameJson(existing.cadence, cadence);
      const cursor: ScheduleCursor = {
        ...previous,
        nextDueAt: firstDue(cadence, now),
        scheduleId: input.id,
      };
      yield* commit(now, [{ schedule, type: "schedule.registered" }], {
        ...(keepsCursor ? {} : { cursors: [cursor] }),
        ...(keepsCursor || previous === undefined
          ? {}
          : { expectedCursors: [previous] }),
        ...(existing === undefined ? {} : { expectedSchedules: [existing] }),
        schedules: [schedule],
      });
      return schedule;
    })
  );
};

const setScheduleState = (
  store: ScheduleStoreService,
  id: ScheduleId,
  state: Schedule["state"],
  options: StatelessScheduleOptions = {}
): Effect.Effect<Schedule, ScheduleError> => {
  const commit = resolveCommit(store, options);
  return retryingScheduleConflicts(
    Effect.gen(function* () {
      const existing = yield* requireSchedule(store, id);
      const schedule: Schedule = { ...existing, state };
      const now = options.now ?? (yield* Clock.currentTimeMillis);
      yield* commit(
        now,
        [
          {
            schedule,
            type: state === "paused" ? "schedule.paused" : "schedule.resumed",
          },
        ],
        { expectedSchedules: [existing], schedules: [schedule] }
      );
      return schedule;
    })
  );
};

export const pauseSchedule = (
  store: ScheduleStoreService,
  id: ScheduleId,
  options: StatelessScheduleOptions = {}
): Effect.Effect<Schedule, ScheduleError> =>
  setScheduleState(store, id, "paused", options);

export const resumeSchedule = (
  store: ScheduleStoreService,
  id: ScheduleId,
  options: StatelessScheduleOptions = {}
): Effect.Effect<Schedule, ScheduleError> =>
  setScheduleState(store, id, "active", options);

export const unregisterSchedule = (
  store: ScheduleStoreService,
  id: ScheduleId,
  options: StatelessScheduleOptions = {}
): Effect.Effect<void, ScheduleError> => {
  const commit = resolveCommit(store, options);
  return Effect.gen(function* () {
    yield* requireSchedule(store, id);
    const now = options.now ?? (yield* Clock.currentTimeMillis);
    yield* commit(now, [{ scheduleId: id, type: "schedule.removed" }], {
      removed: [id],
    });
  });
};

export const triggerScheduleNow = (
  store: ScheduleStoreService,
  dispatch: ScheduleDispatchService,
  id: ScheduleId,
  options: TriggerScheduleNowOptions = {}
): Effect.Effect<Occurrence, ScheduleError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const schedule = yield* requireSchedule(store, id);
      const self: SchedulerOwner =
        options.owner ??
        (yield* Effect.acquireRelease(
          Effect.sync(() => openInstance(portableProcess())),
          (instance) => Effect.sync(() => closeInstance(instance))
        ));
      const { triggerNow } = makeEvaluator({
        claimTtlMs: options.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS,
        commit: resolveCommit(store, options),
        dispatch,
        isOwnerGone: options.isOwnerGone ?? neverGone,
        maxOccurrencesPerSchedule:
          options.maxOccurrencesPerSchedule ?? DEFAULT_MAX_OCCURRENCES,
        self,
        store,
      });
      const now = options.now ?? (yield* Clock.currentTimeMillis);
      const occurrence = yield* triggerNow(schedule, now);
      return (
        occurrence ?? (yield* Effect.die(new Error("nothing was decided")))
      );
    })
  );

const resolveActiveAfterSettlement = (
  store: ScheduleStoreService,
  existing: DispatchedOccurrence,
  cursor: ScheduleCursor | undefined
) => {
  if (cursor === undefined || cursor.activeJobId !== existing.state.jobId) {
    return Effect.succeed<{
      readonly activeJobId: string | undefined;
      readonly activeOccurrence: Occurrence | undefined;
    }>({ activeJobId: cursor?.activeJobId, activeOccurrence: undefined });
  }
  return Effect.map(
    store.listOccurrences({
      scheduleId: existing.scheduleId,
      state: "dispatched",
    }),
    (open) => {
      const activeOccurrence = open
        .filter(
          (occurrence) =>
            occurrence.id !== existing.id &&
            occurrence.state.kind === "dispatched"
        )
        .at(-1);
      return {
        activeJobId:
          activeOccurrence?.state.kind === "dispatched"
            ? activeOccurrence.state.jobId
            : undefined,
        activeOccurrence,
      };
    }
  );
};

export const recordSettlement = (
  store: ScheduleStoreService,
  occurrenceId: OccurrenceId,
  outcome: JobOutcome,
  options: RecordSettlementOptions = {}
): Effect.Effect<Occurrence | undefined, ScheduleError> => {
  const commit = resolveCommit(store, options);
  return retryingWriteConflicts(
    Effect.gen(function* () {
      const existing = yield* store.getOccurrence(occurrenceId);
      if (existing === undefined || existing.state.kind !== "dispatched") {
        return;
      }
      const dispatchedExisting: DispatchedOccurrence = {
        ...existing,
        state: existing.state,
      };
      const settledAt =
        options.settledAt ?? options.now ?? (yield* Clock.currentTimeMillis);
      const settled: Occurrence = {
        ...existing,
        state: {
          jobId: dispatchedExisting.state.jobId,
          kind: "settled",
          outcome,
          settledAt,
        },
      };
      const [schedule, cursor] = yield* Effect.all([
        store.getSchedule(existing.scheduleId),
        store.getCursor(existing.scheduleId),
      ]);
      const { activeJobId, activeOccurrence } =
        yield* resolveActiveAfterSettlement(store, dispatchedExisting, cursor);
      const nextCursor =
        cursor === undefined
          ? undefined
          : settleCursor(schedule, cursor, activeJobId, settledAt);
      yield* commit(
        settledAt,
        [{ occurrence: settled, type: "occurrence.settled" }],
        {
          ...(nextCursor === undefined ? {} : { cursors: [nextCursor] }),
          ...(nextCursor !== undefined && cursor !== undefined
            ? { expectedCursors: [cursor] }
            : {}),
          expectedOccurrences: [
            { id: existing.id, occurrence: existing },
            ...(activeOccurrence === undefined
              ? []
              : [{ id: activeOccurrence.id, occurrence: activeOccurrence }]),
          ],
          ...(nextCursor !== undefined && schedule !== undefined
            ? { expectedSchedules: [schedule] }
            : {}),
          maxOccurrencesPerSchedule:
            options.maxOccurrencesPerSchedule ?? DEFAULT_MAX_OCCURRENCES,
          occurrences: [settled],
        }
      );
      return settled;
    })
  );
};

export interface EvaluateDueSchedulesOptions {
  readonly claimTtlMs?: number;
  readonly dispatch: ScheduleDispatchService;
  readonly isOwnerGone?: (owner: ProcessIdentity) => boolean;
  readonly maxOccurrencesPerSchedule?: number;
  readonly nextEventId?: () => string;
  readonly now?: Instant;
  readonly owner?: SchedulerOwner;
  readonly settlePollMs?: number;
  readonly signal?: AbortSignal;
  readonly store: ScheduleStoreService;
}

export interface ScheduleEvaluationFailure {
  readonly error: ScheduleError;
  readonly scheduleId: ScheduleId;
}

export interface EvaluateDueSchedulesResult {
  readonly decided: readonly Occurrence[];
  readonly errors: readonly ScheduleEvaluationFailure[];
  readonly soonest: Instant | undefined;
}

const loadCandidates = (store: ScheduleStoreService, now: Instant) =>
  store.listDueSchedules !== undefined && store.nextDueAt !== undefined
    ? Effect.map(store.listDueSchedules(now), (candidates) => ({
        candidates,
        useIndexedDue: true,
      }))
    : Effect.map(store.listSchedules, (candidates) => ({
        candidates,
        useIndexedDue: false,
      }));

export const evaluateDueSchedules = (
  options: EvaluateDueSchedulesOptions
): Effect.Effect<EvaluateDueSchedulesResult, ScheduleError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const self: SchedulerOwner =
        options.owner ??
        (yield* Effect.acquireRelease(
          Effect.sync(() => openInstance(portableProcess())),
          (instance) => Effect.sync(() => closeInstance(instance))
        ));
      const settlePollMs = options.settlePollMs ?? DEFAULT_SETTLE_POLL_MS;
      const commit = makeStoreCommit(options.store, options.nextEventId);
      const { evaluate } = makeEvaluator({
        claimTtlMs: options.claimTtlMs ?? DEFAULT_CLAIM_TTL_MS,
        commit,
        dispatch: options.dispatch,
        isOwnerGone: options.isOwnerGone ?? neverGone,
        maxOccurrencesPerSchedule:
          options.maxOccurrencesPerSchedule ?? DEFAULT_MAX_OCCURRENCES,
        self,
        store: options.store,
      });
      const now = options.now ?? (yield* Clock.currentTimeMillis);
      const { candidates, useIndexedDue } = yield* loadCandidates(
        options.store,
        now
      );
      const decided: Occurrence[] = [];
      const errors: ScheduleEvaluationFailure[] = [];
      let soonest: Instant | undefined;
      for (const schedule of candidates) {
        if (options.signal?.aborted) {
          break;
        }
        const result = yield* evaluate(schedule, now).pipe(
          Effect.catch((error) => {
            errors.push({ error, scheduleId: schedule.id });
            return Effect.succeed<Evaluation>({
              decided: [],
              nextDueAt: now + settlePollMs,
              open: false,
            });
          })
        );
        decided.push(...result.decided);
        soonest = earliest(soonest, result.nextDueAt);
        if (result.open) {
          soonest = earliest(soonest, now + settlePollMs);
        }
      }
      if (useIndexedDue && !options.signal?.aborted) {
        soonest = earliest(
          soonest,
          yield* upcomingDueAfter(options.store, now)
        );
      }
      return { decided, errors, soonest };
    })
  );
