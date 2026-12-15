import { canonicalizeJson } from "@foundry/lib/json";
import type { ProcessIdentity } from "@foundry/lib/process-identity";
import { Effect } from "effect";
import { dueOccurrences, nextDue } from "./cadence";
import { type ClaimCache, makeClaimer } from "./claim";
import { DEFAULT_CLAIM_TTL_MS } from "./defaults";
import type { ScheduleDispatchService } from "./dispatch";
import {
  type DispatchedOccurrence,
  type Instant,
  InvalidCadenceError,
  type Occurrence,
  occurrenceId,
  type Schedule,
  ScheduleConflictError,
  type ScheduleCursor,
  type ScheduleError,
  type ScheduleEvent,
  type ScheduleId,
  ScheduleNotFoundError,
  type SchedulerOwner,
  type SkipReason,
} from "./domain";
import type {
  ExpectedOccurrence,
  ScheduleStoreService,
  ScheduleWrite,
} from "./store/index";

export type Fact = ScheduleEvent extends infer Event
  ? Event extends ScheduleEvent
    ? Omit<Event, "at" | "id">
    : never
  : never;

export type Commit = (
  now: Instant,
  facts: readonly Fact[],
  write: Omit<ScheduleWrite, "events">
) => Effect.Effect<void, ScheduleError>;

interface Progress {
  readonly cancelJobIds: readonly string[];
  readonly contended?: boolean;
  readonly cursor: ScheduleCursor;
  readonly decided: readonly Occurrence[];
  readonly expectedOccurrences: readonly ExpectedOccurrence[];
  readonly facts: readonly Fact[];
  readonly writes: readonly Occurrence[];
}

export interface Evaluation {
  readonly decided: readonly Occurrence[];
  readonly nextDueAt: Instant | null;
  readonly open: boolean;
}

export interface EvaluatorOptions {
  readonly claimTtlMs?: number;
  readonly commit: Commit;
  readonly dispatch: ScheduleDispatchService;
  readonly isOwnerGone: (owner: ProcessIdentity) => boolean;
  readonly maxOccurrencesPerSchedule: number;
  readonly self: SchedulerOwner;
  readonly store: ScheduleStoreService;
}

const SUPERSEDED = "superseded by next schedule occurrence";
const ORPHANED = "orphaned after claim loss";

const CURSOR_CONFLICT_RETRIES = 3;

const retryingConflicts = <A>(attempt: Effect.Effect<A, ScheduleError>) =>
  Effect.retry(attempt, {
    times: CURSOR_CONFLICT_RETRIES,
    while: (error) =>
      error._tag === "CursorConflictError" ||
      error._tag === "ScheduleConflictError",
  });

export const sameJson = (one: unknown, other: unknown) =>
  canonicalizeJson(one) === canonicalizeJson(other);

const withActive = (
  cursor: ScheduleCursor,
  jobId: string | undefined
): ScheduleCursor => {
  const { activeJobId: _previous, ...rest } = cursor;
  return jobId === undefined ? rest : { ...rest, activeJobId: jobId };
};

const skipped = (
  occurrence: Omit<Occurrence, "state">,
  reason: SkipReason,
  at: Instant
): Occurrence => ({ ...occurrence, state: { at, kind: "skipped", reason } });

const skippedFact = (occurrence: Occurrence): Fact => ({
  occurrence,
  type: "occurrence.skipped",
});

const record = (
  progress: Progress,
  cursor: ScheduleCursor,
  occurrence: Occurrence,
  facts: readonly Fact[],
  persist: boolean,
  expectedOccurrence?: ExpectedOccurrence,
  cancelJobId?: string
): Progress => ({
  cancelJobIds:
    cancelJobId === undefined
      ? progress.cancelJobIds
      : [...progress.cancelJobIds, cancelJobId],
  cursor,
  decided: [...progress.decided, occurrence],
  expectedOccurrences:
    expectedOccurrence === undefined
      ? progress.expectedOccurrences
      : [...progress.expectedOccurrences, expectedOccurrence],
  facts: [...progress.facts, ...facts],
  writes: persist ? [...progress.writes, occurrence] : progress.writes,
});

const occurrenceAt = (scheduleId: ScheduleId, scheduledFor: Instant) => ({
  id: occurrenceId(scheduleId, scheduledFor),
  scheduledFor,
  scheduleId,
});

const latestSettle = (settled: readonly Occurrence[]) =>
  settled.reduce<Instant | undefined>(
    (latest, occurrence) =>
      occurrence.state.kind === "settled"
        ? Math.max(
            latest ?? occurrence.state.settledAt,
            occurrence.state.settledAt
          )
        : latest,
    undefined
  );

export const defaultNextEventId = (): string => `ev-${crypto.randomUUID()}`;

export const makeStoreCommit =
  (
    store: ScheduleStoreService,
    nextEventId: () => string = defaultNextEventId
  ): Commit =>
  (at, facts, write) =>
    store.commit({
      ...write,
      events: facts.map(
        (fact): ScheduleEvent => ({
          ...fact,
          at,
          id: nextEventId(),
        })
      ),
    });

export const settleCursor = (
  schedule: Schedule | undefined,
  cursor: ScheduleCursor,
  activeJobId: string | undefined,
  settledAt: Instant | undefined
): ScheduleCursor => {
  const lastSettledAt =
    settledAt === undefined
      ? cursor.lastSettledAt
      : Math.max(cursor.lastSettledAt ?? settledAt, settledAt);
  const base = withActive(
    {
      ...cursor,
      ...(lastSettledAt === undefined ? {} : { lastSettledAt }),
    },
    activeJobId
  );
  return schedule?.cadence.kind === "delay" &&
    settledAt !== undefined &&
    base.activeJobId === undefined
    ? {
        ...base,
        nextDueAt: nextDue(schedule.cadence, lastSettledAt ?? settledAt),
      }
    : base;
};

export const makeEvaluator = ({
  claimTtlMs = DEFAULT_CLAIM_TTL_MS,
  commit,
  dispatch,
  isOwnerGone,
  maxOccurrencesPerSchedule,
  self,
  store,
}: EvaluatorOptions) => {
  const settledOf = (occurrence: Occurrence) => {
    if (occurrence.state.kind !== "dispatched") {
      return Effect.succeed(undefined);
    }
    const { jobId } = occurrence.state;
    return Effect.map(
      dispatch.status(jobId),
      (status): Occurrence | undefined =>
        status.kind === "open"
          ? undefined
          : {
              ...occurrence,
              state: {
                jobId,
                kind: "settled",
                outcome: status.outcome,
                settledAt: status.settledAt,
              },
            }
    );
  };

  const supersededOpenJobs = (
    schedule: Schedule,
    checked: readonly {
      readonly done: Occurrence | undefined;
      readonly occurrence: Occurrence;
    }[],
    stillOpen: readonly DispatchedOccurrence[]
  ): Effect.Effect<readonly string[], ScheduleError> => {
    if (schedule.overlap !== "cancel-previous" || stillOpen.length === 0) {
      return Effect.succeed([]);
    }
    return Effect.map(
      store.listOccurrences({
        scheduleId: schedule.id,
        state: "settled",
      }),
      (alreadySettled) => {
        const latestChecked = checked.at(-1)?.occurrence.scheduledFor;
        const latestSettled = alreadySettled.at(-1)?.scheduledFor;
        let newestDispatched = stillOpen.at(-1)?.scheduledFor ?? 0;
        if (latestChecked !== undefined) {
          newestDispatched = Math.max(newestDispatched, latestChecked);
        }
        if (latestSettled !== undefined) {
          newestDispatched = Math.max(newestDispatched, latestSettled);
        }
        return stillOpen
          .filter((occurrence) => occurrence.scheduledFor < newestDispatched)
          .map((occurrence) => occurrence.state.jobId);
      }
    );
  };

  const refresh = (schedule: Schedule, cursor: ScheduleCursor) =>
    Effect.gen(function* () {
      const open = yield* store.listOccurrences({
        scheduleId: cursor.scheduleId,
        state: "dispatched",
      });
      const checked = yield* Effect.forEach(open, (occurrence) =>
        Effect.map(settledOf(occurrence), (done) => ({
          done,
          occurrence,
        }))
      );
      const settled = checked.flatMap(({ done }) => (done ? [done] : []));
      const stillOpen: DispatchedOccurrence[] = [];
      for (const { done, occurrence } of checked) {
        if (done === undefined && occurrence.state.kind === "dispatched") {
          stillOpen.push({ ...occurrence, state: occurrence.state });
        }
      }
      const activeOccurrence = stillOpen.at(-1);
      const active = activeOccurrence?.state.jobId;
      const supersededJobIds = yield* supersededOpenJobs(
        schedule,
        checked,
        stillOpen
      );
      const settledAt = latestSettle(settled);
      const expectedOccurrences: ExpectedOccurrence[] = checked.flatMap(
        ({ done, occurrence }) =>
          done === undefined ? [] : [{ id: occurrence.id, occurrence }]
      );
      if (activeOccurrence !== undefined && active !== cursor.activeJobId) {
        expectedOccurrences.push({
          id: activeOccurrence.id,
          occurrence: activeOccurrence,
        });
      }
      return {
        cancelJobIds: supersededJobIds,
        cursor: settleCursor(schedule, cursor, active, settledAt),
        decided: [],
        expectedOccurrences,
        facts: settled.map((occurrence) => ({
          occurrence,
          type: "occurrence.settled" as const,
        })),
        writes: settled,
      } satisfies Progress;
    });

  const {
    claim,
    claimedOccurrence,
    claimStale,
    clearInFlight,
    isInFlight,
    untrackClaim,
  } = makeClaimer({
    claimTtlMs,
    isOwnerGone,
    self,
    store,
  });

  interface CachedDispatch {
    readonly cancelJobId?: string;
    readonly claimed: Occurrence;
    readonly dispatchedAt: Instant;
    readonly fromNextDueAt?: Instant | null;
    readonly jobId: string;
    readonly toNextDueAt?: Instant | null;
  }

  interface CallDispatchCache extends ClaimCache {
    readonly dispatched: Map<Occurrence["id"], CachedDispatch>;
  }

  const nextCursorForCached = (
    cursor: ScheduleCursor,
    scheduledFor: Instant,
    prior: CachedDispatch
  ): ScheduleCursor => {
    const lastScheduledFor =
      cursor.lastScheduledFor === undefined
        ? scheduledFor
        : Math.max(cursor.lastScheduledFor, scheduledFor);
    const keepExistingActive =
      cursor.activeJobId !== undefined &&
      cursor.lastScheduledFor !== undefined &&
      scheduledFor < cursor.lastScheduledFor;
    const nextDueAt =
      prior.fromNextDueAt !== undefined &&
      cursor.nextDueAt === prior.fromNextDueAt
        ? (prior.toNextDueAt ?? null)
        : cursor.nextDueAt;
    const baseCursor: ScheduleCursor = {
      ...cursor,
      lastScheduledFor,
      nextDueAt,
    };
    return keepExistingActive
      ? baseCursor
      : withActive(baseCursor, prior.jobId);
  };

  const shouldCancelOrphan = (
    existing: Occurrence | undefined,
    jobId: string
  ): boolean => {
    if (existing === undefined || existing.state.kind === "skipped") {
      return true;
    }
    if (existing.state.kind === "claimed") {
      return false;
    }
    return existing.state.jobId !== jobId;
  };

  const cancelOrphaned = (jobId: string) =>
    dispatch
      .cancel(jobId, ORPHANED)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("failed to cancel orphaned job", error)
        )
      );

  const applyCachedDispatch = (
    progress: Progress,
    cursor: ScheduleCursor,
    prior: CachedDispatch,
    callCache: CallDispatchCache
  ): Effect.Effect<Progress, ScheduleError> =>
    Effect.gen(function* () {
      if (progress.writes.some((write) => write.id === prior.claimed.id)) {
        return progress;
      }
      const existing = yield* store.getOccurrence(prior.claimed.id);
      if (existing === undefined || !sameJson(existing, prior.claimed)) {
        callCache.dispatched.delete(prior.claimed.id);
        if (shouldCancelOrphan(existing, prior.jobId)) {
          yield* cancelOrphaned(prior.jobId);
        }
        return progress;
      }
      const base = {
        id: prior.claimed.id,
        scheduledFor: prior.claimed.scheduledFor,
        scheduleId: prior.claimed.scheduleId,
      };
      const dispatched: Occurrence = {
        ...base,
        state: {
          dispatchedAt: prior.dispatchedAt,
          jobId: prior.jobId,
          kind: "dispatched",
        },
      };
      return record(
        progress,
        nextCursorForCached(cursor, base.scheduledFor, prior),
        dispatched,
        [
          { occurrence: prior.claimed, type: "occurrence.claimed" },
          { occurrence: dispatched, type: "occurrence.dispatched" },
        ],
        true,
        { id: base.id, occurrence: prior.claimed },
        prior.cancelJobId
      );
    });

  const reconcileCachedDispatches = (
    progress: Progress,
    callCache: CallDispatchCache
  ): Effect.Effect<Progress, ScheduleError> =>
    Effect.gen(function* () {
      let current = progress;
      for (const prior of [...callCache.dispatched.values()]) {
        current = yield* applyCachedDispatch(
          current,
          current.cursor,
          prior,
          callCache
        );
      }
      return current;
    });

  const unclaimedProgress = (
    outcome: "decided" | "held-by-peer",
    base: ReturnType<typeof occurrenceAt>,
    cursor: ScheduleCursor,
    progress: Progress,
    now: Instant,
    contendedBase?: Progress
  ) => {
    const taken = skipped(base, "already-claimed", now);
    if (outcome === "held-by-peer") {
      const kept = contendedBase ?? progress;
      return {
        ...record(kept, kept.cursor, taken, [skippedFact(taken)], false),
        contended: true,
      };
    }
    return record(progress, cursor, taken, [skippedFact(taken)], false);
  };

  const cancelSuperseded = (jobIds: readonly string[]) =>
    Effect.forEach(
      [...new Set(jobIds)],
      (jobId) =>
        dispatch
          .cancel(jobId, SUPERSEDED)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("failed to cancel superseded job", error)
            )
          ),
      { discard: true }
    );

  const ensureActiveSchedule = (
    schedule: Schedule,
    claimed: Occurrence,
    callCache: CallDispatchCache | undefined
  ) =>
    Effect.gen(function* () {
      const fresh = yield* store.getSchedule(schedule.id);
      if (
        fresh !== undefined &&
        fresh.state === "active" &&
        sameJson(fresh, schedule)
      ) {
        return;
      }
      yield* Effect.ignore(store.releaseClaim(claimed.id, self, claimed));
      untrackClaim(claimed.id, callCache);
      return yield* Effect.fail(
        new ScheduleConflictError({ scheduleId: schedule.id })
      );
    });

  interface DueTransition {
    readonly fromNextDueAt: Instant | null;
    readonly toNextDueAt: Instant | null;
  }

  interface SubmitClaimedInput {
    readonly active: string | undefined;
    readonly base: ReturnType<typeof occurrenceAt>;
    readonly callCache: CallDispatchCache | undefined;
    readonly claimed: Occurrence;
    readonly cursor: ScheduleCursor;
    readonly dueTransition?: DueTransition;
    readonly now: Instant;
    readonly progress: Progress;
    readonly schedule: Schedule;
  }

  const submitClaimed = ({
    active,
    base,
    callCache,
    claimed,
    cursor,
    dueTransition,
    now,
    progress,
    schedule,
  }: SubmitClaimedInput) =>
    Effect.gen(function* () {
      const claimedFact: Fact = {
        occurrence: claimed,
        type: "occurrence.claimed",
      };
      const expectedClaim: ExpectedOccurrence = {
        id: base.id,
        occurrence: claimed,
      };
      if (active !== undefined && schedule.overlap === "skip") {
        const overlapped = skipped(base, "overlap", now);
        return record(
          progress,
          cursor,
          overlapped,
          [claimedFact, skippedFact(overlapped)],
          true,
          expectedClaim
        );
      }
      const { jobId } = yield* Effect.tapError(
        dispatch.submit({
          idempotencyKey: base.id,
          scheduledFor: base.scheduledFor,
          scheduleId: schedule.id,
          target: schedule.target,
        }),
        () => Effect.ignore(store.releaseClaim(base.id, self, claimed))
      );
      const cancelJobId =
        active !== undefined &&
        active !== jobId &&
        schedule.overlap === "cancel-previous"
          ? active
          : undefined;
      callCache?.dispatched.set(base.id, {
        ...(cancelJobId === undefined ? {} : { cancelJobId }),
        claimed,
        dispatchedAt: now,
        ...(dueTransition ?? {}),
        jobId,
      });
      const dispatched: Occurrence = {
        ...base,
        state: { dispatchedAt: now, jobId, kind: "dispatched" },
      };
      return record(
        progress,
        withActive(cursor, jobId),
        dispatched,
        [
          claimedFact,
          { occurrence: dispatched, type: "occurrence.dispatched" },
        ],
        true,
        expectedClaim,
        cancelJobId
      );
    });

  interface DispatchDueInput {
    readonly callCache?: CallDispatchCache;
    readonly contendedBase?: Progress;
    readonly dueTransition?: DueTransition;
    readonly now: Instant;
    readonly progress: Progress;
    readonly requireActive: boolean;
    readonly schedule: Schedule;
    readonly scheduledFor: Instant;
  }

  const dispatchDue = ({
    callCache,
    contendedBase,
    dueTransition,
    now,
    progress,
    requireActive,
    schedule,
    scheduledFor,
  }: DispatchDueInput) =>
    Effect.gen(function* () {
      const base = occurrenceAt(schedule.id, scheduledFor);
      const cursor = { ...progress.cursor, lastScheduledFor: scheduledFor };
      const prior = callCache?.dispatched.get(base.id);
      if (prior !== undefined && callCache !== undefined) {
        return yield* applyCachedDispatch(progress, cursor, prior, callCache);
      }
      const claimed = claimedOccurrence(base, now);
      const exclusive = schedule.overlap !== "allow";
      const outcome = yield* claim(claimed, exclusive, now, callCache);
      if (outcome !== "claimed") {
        return unclaimedProgress(
          outcome,
          base,
          cursor,
          progress,
          now,
          contendedBase
        );
      }
      if (requireActive) {
        yield* ensureActiveSchedule(schedule, claimed, callCache);
      }
      const active =
        exclusive && progress.cursor.activeJobId === undefined
          ? (yield* refresh(schedule, progress.cursor)).cursor.activeJobId
          : progress.cursor.activeJobId;
      return yield* submitClaimed({
        active,
        base,
        callCache,
        claimed,
        cursor,
        ...(dueTransition === undefined ? {} : { dueTransition }),
        now,
        progress,
        schedule,
      });
    });

  const save = (
    current: Schedule,
    stored: ScheduleCursor | undefined,
    before: ScheduleCursor,
    progress: Progress,
    now: Instant
  ) => {
    const cursorChanged = !sameJson(before, progress.cursor);
    return progress.writes.length === 0 &&
      progress.facts.length === 0 &&
      !cursorChanged
      ? Effect.void
      : commit(now, progress.facts, {
          ...(cursorChanged ? { cursors: [progress.cursor] } : {}),
          ...(cursorChanged && stored !== undefined
            ? { expectedCursors: [stored] }
            : {}),
          ...(progress.expectedOccurrences.length > 0
            ? { expectedOccurrences: progress.expectedOccurrences }
            : {}),
          expectedSchedules: [current],
          maxOccurrencesPerSchedule,
          occurrences: progress.writes,
        });
  };

  const missedEntry = (
    scheduleId: ScheduleId,
    at: Instant,
    now: Instant,
    willClaimExclusive: boolean
  ): Effect.Effect<
    | { readonly expected: ExpectedOccurrence; readonly missed: Occurrence }
    | undefined,
    ScheduleError
  > =>
    Effect.gen(function* () {
      const base = occurrenceAt(scheduleId, at);
      const existing = yield* store.getOccurrence(base.id);
      if (existing === undefined) {
        return {
          expected: { id: base.id, occurrence: null },
          missed: skipped(base, "misfire", now),
        };
      }
      if (
        existing.state.kind !== "claimed" ||
        isInFlight(existing.id, existing.state.lease.owner) ||
        !(yield* claimStale(existing.state.lease, now))
      ) {
        return;
      }
      if (willClaimExclusive) {
        yield* store.releaseClaim(
          existing.id,
          existing.state.lease.owner,
          existing
        );
        if ((yield* store.getOccurrence(existing.id)) !== undefined) {
          return;
        }
      }
      return {
        expected: {
          id: base.id,
          occurrence: willClaimExclusive ? null : existing,
        },
        missed: skipped(base, "misfire", now),
      };
    });

  const synthesizeMissed = (
    schedule: Schedule,
    skippedTimes: readonly Instant[],
    now: Instant,
    willClaimExclusive: boolean
  ): Effect.Effect<
    {
      readonly expected: readonly ExpectedOccurrence[];
      readonly missed: readonly Occurrence[];
    },
    ScheduleError
  > =>
    Effect.gen(function* () {
      const missed: Occurrence[] = [];
      const expected: ExpectedOccurrence[] = [];
      for (const at of skippedTimes) {
        const entry = yield* missedEntry(
          schedule.id,
          at,
          now,
          willClaimExclusive
        );
        if (entry !== undefined) {
          missed.push(entry.missed);
          expected.push(entry.expected);
        }
      }
      return { expected, missed };
    });

  const advance = (
    schedule: Schedule,
    progress: Progress,
    now: Instant,
    callCache: CallDispatchCache
  ): Effect.Effect<Progress, ScheduleError> => {
    const { nextDueAt } = progress.cursor;
    if (nextDueAt === null || now < nextDueAt) {
      return Effect.succeed(progress);
    }
    return Effect.gen(function* () {
      const due = yield* Effect.try({
        catch: (error) =>
          new InvalidCadenceError({
            cadence: schedule.cadence,
            reason: error instanceof Error ? error.message : String(error),
          }),
        try: () =>
          dueOccurrences(schedule.cadence, nextDueAt, now, schedule.misfire),
      });
      const willClaimExclusive =
        due.toDispatch !== null && schedule.overlap !== "allow";
      const { expected, missed } = yield* synthesizeMissed(
        schedule,
        due.skipped,
        now,
        willClaimExclusive
      );
      const advanced: Progress = {
        cancelJobIds: progress.cancelJobIds,
        cursor: {
          ...progress.cursor,
          lastScheduledFor: due.toDispatch ?? due.skipped.at(-1),
          nextDueAt: due.nextDueAt,
        },
        decided: [...progress.decided, ...missed],
        expectedOccurrences: [...progress.expectedOccurrences, ...expected],
        facts: [...progress.facts, ...missed.map(skippedFact)],
        writes: [...progress.writes, ...missed],
      };
      if (due.toDispatch === null) {
        return advanced;
      }
      return yield* dispatchDue({
        callCache,
        contendedBase: progress,
        dueTransition: { fromNextDueAt: nextDueAt, toNextDueAt: due.nextDueAt },
        now,
        progress: advanced,
        requireActive: true,
        schedule,
        scheduledFor: due.toDispatch,
      });
    });
  };

  const releaseUncommittedClaims = (
    callCache: CallDispatchCache,
    written: ReadonlySet<Occurrence["id"]> = new Set()
  ) =>
    Effect.forEach(
      [...callCache.claimed.entries()].filter(
        ([id]) => !(callCache.dispatched.has(id) || written.has(id))
      ),
      ([id, claimed]) => Effect.ignore(store.releaseClaim(id, self, claimed)),
      { discard: true }
    );

  const EMPTY_EVALUATION: Evaluation = {
    decided: [],
    nextDueAt: null,
    open: false,
  };

  const cleanupRetriedClaims = (
    callCache: CallDispatchCache,
    writes: readonly Occurrence[],
    retrying: boolean
  ) =>
    retrying && callCache.claimed.size > 0
      ? releaseUncommittedClaims(callCache, new Set(writes.map((o) => o.id)))
      : Effect.void;

  interface FinalizeCommitInput {
    readonly before: ScheduleCursor;
    readonly callCache: CallDispatchCache;
    readonly current: Schedule;
    readonly now: Instant;
    readonly progress: Progress;
    readonly retrying: boolean;
    readonly stored: ScheduleCursor | undefined;
  }

  const finalizeCommit = ({
    before,
    callCache,
    current,
    now,
    progress,
    retrying,
    stored,
  }: FinalizeCommitInput) =>
    Effect.gen(function* () {
      yield* save(current, stored, before, progress, now);
      yield* cancelSuperseded(progress.cancelJobIds);
      yield* cleanupRetriedClaims(callCache, progress.writes, retrying);
    });

  const evaluationResult = (
    current: Schedule,
    progress: Progress
  ): Evaluation => ({
    decided: progress.decided,
    nextDueAt:
      current.state === "active" && !progress.contended
        ? progress.cursor.nextDueAt
        : null,
    open:
      progress.cursor.activeJobId !== undefined ||
      progress.contended === true ||
      (current.cadence.kind === "delay" && progress.cursor.nextDueAt === null),
  });

  const evaluateOnce = (
    schedule: Schedule,
    now: Instant,
    callCache: CallDispatchCache,
    retrying: boolean
  ) =>
    Effect.gen(function* () {
      const current = yield* store.getSchedule(schedule.id);
      const cursor =
        current === undefined ? undefined : yield* store.getCursor(current.id);
      if (current === undefined || cursor === undefined) {
        yield* releaseUncommittedClaims(callCache);
        return EMPTY_EVALUATION;
      }
      const refreshed: Progress = yield* refresh(current, cursor);
      const advanced: Progress =
        current.state === "active"
          ? yield* advance(current, refreshed, now, callCache)
          : refreshed;
      const progress: Progress =
        retrying && callCache.dispatched.size > 0
          ? yield* reconcileCachedDispatches(advanced, callCache)
          : advanced;
      yield* finalizeCommit({
        before: cursor,
        callCache,
        current,
        now,
        progress,
        retrying,
        stored: cursor,
      });
      return evaluationResult(current, progress);
    });

  const triggerNowOnce = (
    schedule: Schedule,
    now: Instant,
    callCache: CallDispatchCache,
    retrying: boolean
  ) =>
    Effect.gen(function* () {
      const current = yield* store.getSchedule(schedule.id);
      if (current === undefined) {
        return yield* Effect.fail(
          new ScheduleNotFoundError({ id: schedule.id })
        );
      }
      const stored = yield* store.getCursor(current.id);
      const cursor = stored ?? { nextDueAt: null, scheduleId: current.id };
      const progress = yield* dispatchDue({
        callCache,
        now,
        progress: yield* refresh(current, cursor),
        requireActive: false,
        schedule: current,
        scheduledFor: now,
      });
      yield* finalizeCommit({
        before: cursor,
        callCache,
        current,
        now,
        progress,
        retrying,
        stored,
      });
      return (
        progress.decided.at(-1) ??
        (yield* store.getOccurrence(occurrenceId(current.id, now)))
      );
    });

  const runRetried = <A>(
    attemptFn: (
      callCache: CallDispatchCache,
      retrying: boolean
    ) => Effect.Effect<A, ScheduleError>
  ) =>
    Effect.suspend(() => {
      const callCache: CallDispatchCache = {
        claimed: new Map(),
        dispatched: new Map(),
        inFlight: new Map(),
      };
      let attempt = 0;
      return retryingConflicts(
        Effect.suspend(() => {
          const retrying = attempt > 0;
          attempt += 1;
          return attemptFn(callCache, retrying);
        })
      ).pipe(
        Effect.tapError(() => releaseUncommittedClaims(callCache)),
        Effect.ensuring(clearInFlight(callCache))
      );
    });

  const evaluate = (schedule: Schedule, now: Instant) =>
    runRetried((callCache, retrying) =>
      evaluateOnce(schedule, now, callCache, retrying)
    );

  const triggerNow = (schedule: Schedule, now: Instant) =>
    runRetried((callCache, retrying) =>
      triggerNowOnce(schedule, now, callCache, retrying)
    );

  return { evaluate, triggerNow };
};
