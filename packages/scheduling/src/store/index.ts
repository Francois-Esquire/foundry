import { Context, type Effect } from "effect";
import type {
  CursorConflictError,
  Instant,
  Occurrence,
  OccurrenceFilter,
  OccurrenceId,
  Schedule,
  ScheduleConflictError,
  ScheduleCursor,
  ScheduleEvent,
  ScheduleId,
  SchedulerOwner,
  StoreError,
} from "../domain";

export interface ExpectedOccurrence {
  readonly id: OccurrenceId;
  readonly occurrence: Occurrence | null;
}

export interface ScheduleWrite {
  readonly cursors?: readonly ScheduleCursor[];
  readonly events?: readonly ScheduleEvent[];
  readonly expectedCursors?: readonly ScheduleCursor[];
  readonly expectedOccurrences?: readonly ExpectedOccurrence[];
  readonly expectedSchedules?: readonly Schedule[];
  readonly maxOccurrencesPerSchedule?: number;
  readonly occurrences?: readonly Occurrence[];
  readonly removed?: readonly ScheduleId[];
  readonly schedules?: readonly Schedule[];
}

export interface ScheduleStoreService {
  readonly claim: (
    occurrence: Occurrence,
    replacing?: Occurrence,
    exclusive?: boolean
  ) => Effect.Effect<boolean, StoreError>;
  readonly commit: (
    write: ScheduleWrite
  ) => Effect.Effect<
    void,
    StoreError | CursorConflictError | ScheduleConflictError
  >;
  readonly getCursor: (
    id: ScheduleId
  ) => Effect.Effect<ScheduleCursor | undefined, StoreError>;
  readonly getOccurrence: (
    id: OccurrenceId
  ) => Effect.Effect<Occurrence | undefined, StoreError>;
  readonly getSchedule: (
    id: ScheduleId
  ) => Effect.Effect<Schedule | undefined, StoreError>;
  readonly latestOccurrence: (
    scheduleId: ScheduleId
  ) => Effect.Effect<Occurrence | undefined, StoreError>;
  readonly listDueSchedules?: (
    now: Instant
  ) => Effect.Effect<readonly Schedule[], StoreError>;
  readonly listOccurrences: (
    filter?: OccurrenceFilter
  ) => Effect.Effect<readonly Occurrence[], StoreError>;
  readonly listSchedules: Effect.Effect<readonly Schedule[], StoreError>;
  readonly nextDueAt?: (
    after?: Instant
  ) => Effect.Effect<Instant | undefined, StoreError>;
  readonly releaseClaim: (
    id: OccurrenceId,
    owner: SchedulerOwner,
    expected?: Occurrence
  ) => Effect.Effect<void, StoreError>;
}

export class ScheduleStore extends Context.Service<
  ScheduleStore,
  ScheduleStoreService
>()("@foundry/scheduling/ScheduleStore") {}
