import { EventChannel } from "@foundry/events/binding";
import { Effect, Layer, Ref } from "effect";
import {
  type ConcurrencyPool,
  type Job,
  type Run,
  type RunEntry,
  type RunEntryInput,
  type RunFilter,
  type RunId,
  type Suspension,
  WriteConflictError,
} from "../domain";
import { factOf } from "../facts";
import { conflictOf } from "./conflict";
import { QueueStore, type QueueStoreService, type QueueWrite } from "./index";

interface Records {
  readonly jobs: ReadonlyMap<string, Job>;
  readonly pools: ReadonlyMap<string, ConcurrencyPool>;
  readonly runEntries: ReadonlyMap<RunId, ReadonlyMap<string, RunEntry>>;
  readonly runs: ReadonlyMap<string, Run>;
  readonly suspensions: ReadonlyMap<string, Suspension>;
  readonly watermark: number;
}

const upsert = <T>(
  current: ReadonlyMap<string, T>,
  values: readonly T[] | undefined,
  key: (value: T) => string
): ReadonlyMap<string, T> => {
  if (values === undefined || values.length === 0) {
    return current;
  }
  const next = new Map(current);
  for (const value of values) {
    next.set(key(value), value);
  }
  return next;
};

const without = <T>(
  current: ReadonlyMap<string, T>,
  ids: readonly string[] | undefined
): ReadonlyMap<string, T> => {
  if (ids === undefined || ids.length === 0) {
    return current;
  }
  const next = new Map(current);
  for (const id of ids) {
    next.delete(id);
  }
  return next;
};

const maxEntryPosition = (
  entries: ReadonlyMap<string, RunEntry> | undefined
): number => {
  let max = 0;
  if (entries === undefined) {
    return max;
  }
  for (const entry of entries.values()) {
    if (entry.position > max) {
      max = entry.position;
    }
  }
  return max;
};

const upsertRunEntries = (
  current: ReadonlyMap<RunId, ReadonlyMap<string, RunEntry>>,
  entries: readonly RunEntryInput[] | undefined
): ReadonlyMap<RunId, ReadonlyMap<string, RunEntry>> => {
  if (entries === undefined || entries.length === 0) {
    return current;
  }
  const next = new Map(current);
  const touched = new Map<RunId, Map<string, RunEntry>>();
  const maxByRun = new Map<RunId, number>();
  for (const entry of entries) {
    let bucket = touched.get(entry.runId);
    if (bucket === undefined) {
      const existing = next.get(entry.runId);
      bucket = new Map(existing);
      touched.set(entry.runId, bucket);
      next.set(entry.runId, bucket);
      maxByRun.set(entry.runId, maxEntryPosition(existing));
    }
    const last = maxByRun.get(entry.runId) ?? 0;
    const position = entry.position ?? last + 1;
    maxByRun.set(entry.runId, Math.max(last, position));
    bucket.set(entry.entryId, {
      body: entry.body,
      entryId: entry.entryId,
      position,
      runId: entry.runId,
    });
  }
  return next;
};

const withoutRunEntries = (
  current: ReadonlyMap<RunId, ReadonlyMap<string, RunEntry>>,
  runIds: readonly RunId[] | undefined
): ReadonlyMap<RunId, ReadonlyMap<string, RunEntry>> => {
  if (runIds === undefined || runIds.length === 0) {
    return current;
  }
  const next = new Map(current);
  for (const runId of runIds) {
    next.delete(runId);
  }
  return next;
};

const applied = (current: Records, write: QueueWrite): Records => ({
  jobs: without(
    upsert(current.jobs, write.jobs, (job) => job.id),
    write.deleteJobs
  ),
  pools: upsert(current.pools, write.pools, (pool) => pool.name),
  runEntries: withoutRunEntries(
    upsertRunEntries(current.runEntries, write.runEntries),
    write.deleteRuns
  ),
  runs: without(
    upsert(current.runs, write.runs, (run) => run.id),
    write.deleteRuns
  ),
  suspensions: without(
    upsert(
      current.suspensions,
      write.suspensions,
      (suspension) => suspension.id
    ),
    write.deleteSuspensions
  ),
  watermark: current.watermark + 1,
});

export const makeMemoryQueueStoreWithEvents = (
  channel: EventChannel
): Effect.Effect<QueueStoreService> =>
  Effect.map(
    Ref.make<Records>({
      jobs: new Map(),
      pools: new Map(),
      runEntries: new Map(),
      runs: new Map(),
      suspensions: new Map(),
      watermark: 0,
    }),
    (records) => {
      const read = <T>(pick: (current: Records) => T) =>
        Effect.map(Ref.get(records), pick);
      return {
        capabilities: { watermark: true },
        commit: (write) =>
          Effect.flatMap(
            Ref.modify(records, (current) => {
              const conflict = conflictOf(write, {
                holderOf: (key) =>
                  [...current.jobs.values()].find(
                    (job) => job.policy.idempotencyKey === key
                  )?.id,
                poolOf: (name) => current.pools.get(name),
                runningInPool: (name) => {
                  let count = 0;
                  for (const run of current.runs.values()) {
                    if (run.state.kind === "running" && run.pool === name) {
                      count += 1;
                    }
                  }
                  return count;
                },
                runOf: (id) => current.runs.get(id),
                runRevision: (id) => current.runs.get(id)?.revision,
                suspensionRevision: (id) =>
                  current.suspensions.get(id)?.revision,
              });
              if (conflict !== undefined) {
                return [conflict, current];
              }
              const next = applied(current, write);
              if (channel.recorder) {
                channel.prepare(write.events?.map(factOf))?.commit();
              }
              return [undefined, next];
            }),
            (conflict) =>
              conflict === undefined
                ? Effect.void
                : Effect.fail(new WriteConflictError(conflict))
          ),
        getJob: (id) => read((current) => current.jobs.get(id)),
        getRun: (id) => read((current) => current.runs.get(id)),
        getSuspension: (id) => read((current) => current.suspensions.get(id)),
        listJobs: (filter = {}) =>
          read((current) =>
            [...current.jobs.values()].filter(
              (job) =>
                (filter.state === undefined ||
                  job.state.kind === filter.state) &&
                (filter.idempotencyKey === undefined ||
                  job.policy.idempotencyKey === filter.idempotencyKey)
            )
          ),
        listPools: read((current) => [...current.pools.values()]),
        listRunEntries: (runId) =>
          read((current) =>
            [...(current.runEntries.get(runId)?.values() ?? [])].sort(
              (a, b) =>
                a.position - b.position || compareIds(a.entryId, b.entryId)
            )
          ),
        listRuns: (filter = {}) =>
          read((current) => {
            const matched = [...current.runs.values()].filter((run) =>
              matchesRunFilter(run, filter)
            );
            sortRuns(matched, filter.orderBy);
            return filter.limit === undefined
              ? matched
              : matched.slice(0, Math.max(0, filter.limit));
          }),
        listSuspensions: (filter = {}) =>
          read((current) =>
            [...current.suspensions.values()].filter(
              (suspension) =>
                (filter.state === undefined ||
                  suspension.state.kind === filter.state) &&
                (filter.runId === undefined ||
                  suspension.runId === filter.runId)
            )
          ),
        watermark: read((current) => current.watermark),
      };
    }
  );

const matchesRunFilter = (run: Run, filter: RunFilter): boolean => {
  if (filter.state !== undefined && run.state.kind !== filter.state) {
    return false;
  }
  if (filter.jobId !== undefined && run.jobId !== filter.jobId) {
    return false;
  }
  if (filter.pool !== undefined && run.pool !== filter.pool) {
    return false;
  }
  if (
    filter.availableBefore !== undefined &&
    (run.state.kind !== "queued" ||
      run.state.availableAt > filter.availableBefore)
  ) {
    return false;
  }
  if (
    filter.leaseExpiredBefore !== undefined &&
    (run.state.kind !== "running" ||
      run.state.lease.expiresAt === undefined ||
      run.state.lease.expiresAt > filter.leaseExpiredBefore)
  ) {
    return false;
  }
  if (filter.orderBy === "availableAt" && run.state.kind !== "queued") {
    return false;
  }
  if (
    filter.orderBy === "leaseExpiresAt" &&
    (run.state.kind !== "running" || run.state.lease.expiresAt === undefined)
  ) {
    return false;
  }
  if (filter.after !== undefined) {
    return matchesRunCursor(run, filter.after);
  }
  return true;
};

const matchesRunCursor = (
  run: Run,
  after: NonNullable<RunFilter["after"]>
): boolean => {
  if ("availableAt" in after) {
    return (
      run.state.kind === "queued" &&
      (run.state.availableAt > after.availableAt ||
        (run.state.availableAt === after.availableAt &&
          compareIds(run.id, after.id) > 0))
    );
  }
  return (
    run.state.kind === "running" &&
    run.state.lease.expiresAt !== undefined &&
    (run.state.lease.expiresAt > after.leaseExpiresAt ||
      (run.state.lease.expiresAt === after.leaseExpiresAt &&
        compareIds(run.id, after.id) > 0))
  );
};

const runOrderKey = (
  run: Run,
  orderBy: NonNullable<RunFilter["orderBy"]>
): number => {
  if (orderBy === "availableAt") {
    return run.state.kind === "queued"
      ? run.state.availableAt
      : Number.POSITIVE_INFINITY;
  }
  return run.state.kind === "running"
    ? (run.state.lease.expiresAt ?? Number.POSITIVE_INFINITY)
    : Number.POSITIVE_INFINITY;
};

const compareIds = (a: string, b: string): number => {
  if (a === b) {
    return 0;
  }
  return a < b ? -1 : 1;
};

const sortRuns = (runs: Run[], orderBy: RunFilter["orderBy"]): void => {
  if (orderBy === undefined) {
    return;
  }
  runs.sort((a, b) => {
    const diff = runOrderKey(a, orderBy) - runOrderKey(b, orderBy);
    return diff === 0 ? compareIds(a.id, b.id) : diff;
  });
};

export const makeMemoryQueueStore = Effect.suspend(() =>
  makeMemoryQueueStoreWithEvents(new EventChannel("queue"))
);
export const MemoryQueueStore: Layer.Layer<QueueStore> = Layer.effect(
  QueueStore,
  makeMemoryQueueStore
);
