import type {
  ConcurrencyPool,
  JobId,
  PoolName,
  Run,
  RunId,
  WriteConflictReason,
} from "../domain";
import { validPoolLimit } from "../transitions";
import type { ExpectedRevision, QueueWrite } from "./index";

export interface StoredRevisions {
  readonly holderOf: (idempotencyKey: string) => JobId | undefined;
  readonly poolOf: (name: PoolName) => ConcurrencyPool | undefined;
  readonly runningInPool: (name: PoolName) => number;
  readonly runOf: (id: RunId) => Run | undefined;
  readonly runRevision: (id: string) => number | undefined;
  readonly suspensionRevision: (id: string) => number | undefined;
}

export interface Conflict {
  readonly id: string;
  readonly reason: WriteConflictReason;
}

const mismatched = <Id extends string>(
  expected: readonly ExpectedRevision<Id>[] | undefined,
  revisionOf: (id: string) => number | undefined
): Conflict | undefined => {
  const found = expected?.find(
    ({ id, revision }) => (revisionOf(id) ?? null) !== revision
  );
  return found === undefined ? undefined : { id: found.id, reason: "revision" };
};

const duplicateJob = (
  jobs: QueueWrite["jobs"],
  stored: StoredRevisions
): Conflict | undefined => {
  if (!jobs) {
    return undefined;
  }
  const seen = new Map<string, JobId>();
  for (const job of jobs) {
    const key = job.policy.idempotencyKey;
    if (key === undefined) {
      continue;
    }
    const holder = seen.get(key) ?? stored.holderOf(key);
    if (holder !== undefined && holder !== job.id) {
      return { id: job.id, reason: "idempotency" };
    }
    seen.set(key, job.id);
  }
  return undefined;
};

const isRunningIn = (run: Run | undefined, pool: PoolName): boolean =>
  run?.state.kind === "running" && run.pool === pool;

const projectedPoolRunning = (
  pool: PoolName,
  writtenById: ReadonlyMap<RunId, Run>,
  deletedIds: ReadonlySet<RunId>,
  stored: StoredRevisions
): number => {
  let projected = stored.runningInPool(pool);
  for (const run of writtenById.values()) {
    const wasRunning = isRunningIn(stored.runOf(run.id), pool);
    const nowRunning = !deletedIds.has(run.id) && isRunningIn(run, pool);
    if (!wasRunning && nowRunning) {
      projected += 1;
    } else if (wasRunning && !nowRunning) {
      projected -= 1;
    }
  }
  for (const id of deletedIds) {
    if (!writtenById.has(id) && isRunningIn(stored.runOf(id), pool)) {
      projected -= 1;
    }
  }
  return projected;
};

const poolCapacityConflict = (
  write: QueueWrite,
  stored: StoredRevisions
): Conflict | undefined => {
  const checks = write.expected?.poolCapacity;
  if (checks === undefined || checks.length === 0) {
    return undefined;
  }
  const writtenById = new Map<RunId, Run>();
  for (const run of write.runs ?? []) {
    writtenById.set(run.id, run);
  }
  const writtenPools = new Map<PoolName, ConcurrencyPool>();
  for (const pool of write.pools ?? []) {
    writtenPools.set(pool.name, pool);
  }
  const deletedIds = new Set<RunId>(write.deleteRuns ?? []);
  for (const { limit, pool } of checks) {
    if (!validPoolLimit(limit)) {
      return { id: pool, reason: "pool_capacity" };
    }
    const persisted = writtenPools.get(pool) ?? stored.poolOf(pool);
    if (persisted?.state === "paused") {
      return { id: pool, reason: "pool_capacity" };
    }
    const effectiveLimit =
      persisted !== undefined && validPoolLimit(persisted.limit)
        ? Math.min(limit, persisted.limit)
        : limit;
    if (
      projectedPoolRunning(pool, writtenById, deletedIds, stored) >
      effectiveLimit
    ) {
      return { id: pool, reason: "pool_capacity" };
    }
  }
  return undefined;
};

const existingPool = (
  poolsAbsent: readonly PoolName[] | undefined,
  stored: StoredRevisions
): Conflict | undefined => {
  const found = poolsAbsent?.find((name) => stored.poolOf(name) !== undefined);
  return found === undefined ? undefined : { id: found, reason: "revision" };
};

export const conflictOf = (
  write: QueueWrite,
  stored: StoredRevisions
): Conflict | undefined =>
  mismatched(write.expected?.runs, stored.runRevision) ??
  mismatched(write.expected?.suspensions, stored.suspensionRevision) ??
  existingPool(write.expected?.poolsAbsent, stored) ??
  duplicateJob(write.jobs, stored) ??
  poolCapacityConflict(write, stored);
