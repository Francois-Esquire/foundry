import type { ExpectedRevisionEntry } from "@foundry/lib/revision";
import { Context, type Effect } from "effect";
import type {
  ConcurrencyPool,
  Job,
  JobFilter,
  JobId,
  PoolName,
  QueueEvent,
  Run,
  RunEntry,
  RunEntryInput,
  RunFilter,
  RunId,
  StoreError,
  Suspension,
  SuspensionFilter,
  SuspensionId,
  WriteConflictError,
} from "../domain";

export type ExpectedRevision<Id extends string> = ExpectedRevisionEntry<Id>;

export interface ExpectedPoolCapacity {
  readonly limit: number;
  readonly pool: PoolName;
}

export interface ExpectedRevisions {
  readonly poolCapacity?: readonly ExpectedPoolCapacity[];
  readonly poolsAbsent?: readonly PoolName[];
  readonly runs?: readonly ExpectedRevision<RunId>[];
  readonly suspensions?: readonly ExpectedRevision<SuspensionId>[];
}

export interface QueueWrite {
  readonly deleteJobs?: readonly JobId[];
  readonly deleteRuns?: readonly RunId[];
  readonly deleteSuspensions?: readonly SuspensionId[];
  readonly events?: readonly QueueEvent[];
  readonly expected?: ExpectedRevisions;
  readonly jobs?: readonly Job[];
  readonly pools?: readonly ConcurrencyPool[];
  readonly runEntries?: readonly RunEntryInput[];
  readonly runs?: readonly Run[];
  readonly suspensions?: readonly Suspension[];
}

export interface QueueStoreCapabilities {
  readonly watermark?: boolean;
}

export interface QueueStoreService {
  readonly capabilities?: QueueStoreCapabilities;
  readonly commit: (
    write: QueueWrite
  ) => Effect.Effect<void, StoreError | WriteConflictError>;
  readonly getJob: (id: JobId) => Effect.Effect<Job | undefined, StoreError>;
  readonly getRun: (id: RunId) => Effect.Effect<Run | undefined, StoreError>;
  readonly getSuspension: (
    id: SuspensionId
  ) => Effect.Effect<Suspension | undefined, StoreError>;
  readonly listJobs: (
    filter?: JobFilter
  ) => Effect.Effect<readonly Job[], StoreError>;
  readonly listPools: Effect.Effect<readonly ConcurrencyPool[], StoreError>;
  readonly listRunEntries: (
    runId: RunId
  ) => Effect.Effect<readonly RunEntry[], StoreError>;
  readonly listRuns: (
    filter?: RunFilter
  ) => Effect.Effect<readonly Run[], StoreError>;
  readonly listSuspensions: (
    filter?: SuspensionFilter
  ) => Effect.Effect<readonly Suspension[], StoreError>;
  readonly watermark: Effect.Effect<number, StoreError>;
}

export class QueueStore extends Context.Service<
  QueueStore,
  QueueStoreService
>()("@foundry/queue/QueueStore") {}
