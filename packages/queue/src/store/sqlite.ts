import { EVENTS, type EventRecorder } from "@foundry/events/binding";
import { SqliteEvents } from "@foundry/events/binding/sqlite";
import {
  assertScope,
  resolveMaxParameters,
  rowBatches,
  type SqliteDatabase,
  type SqliteTransaction,
  withCommitEffects,
} from "@foundry/lib/sqlite";
import { Turns } from "@foundry/lib/turns";
import {
  and,
  asc,
  eq,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type {
  SQLiteColumn,
  SQLiteTable,
  SQLiteUpdateSetSource,
} from "drizzle-orm/sqlite-core";
import { Effect, Layer } from "effect";
import {
  type ConcurrencyPool,
  type Job,
  type JobId,
  type Run,
  type RunEntryInput,
  type RunFilter,
  type RunId,
  StoreError,
  type Suspension,
  WriteConflictError,
} from "../domain";
import { factOf } from "../facts";
import { conflictOf, type StoredRevisions } from "./conflict";
import { QueueStore, type QueueStoreService, type QueueWrite } from "./index";
import {
  queueJobs,
  queuePools,
  queueRunEntries,
  queueRuns,
  queueSuspensions,
  queueWatermarks,
} from "./tables";

export type QueueDatabase = SqliteDatabase;

export type QueueTransaction = SqliteTransaction;

export interface SqliteQueueStoreOptions {
  readonly database: QueueDatabase;
  readonly events?: EventRecorder;
  readonly maxParameters?: number;
  readonly onCommit?: (
    transaction: QueueTransaction,
    write: QueueWrite
  ) => Promise<void>;
  readonly scope: string;
  readonly watermark?: boolean;
  readonly [EVENTS]?: SqliteEvents;
}

const REENTRY =
  "SqliteQueueStore was called from inside its own transaction or onCommit hook; use the transaction passed to onCommit instead";

const DEFAULT_BATCH_PARAMETERS = 500;

const upsert = async <Table extends SQLiteTable>(
  transaction: QueueTransaction,
  table: Table,
  target: readonly SQLiteColumn[],
  rows: readonly Table["$inferInsert"][],
  update: readonly (keyof Table["$inferInsert"] & string)[],
  maxParameters: number
) => {
  const columns: Record<string, SQLiteColumn> = getTableColumns(table);
  const set = Object.fromEntries(
    update.map((key) => [
      key,
      sql.raw(`excluded."${columns[key]?.name ?? key}"`),
    ])
  ) as SQLiteUpdateSetSource<Table>;
  for (const batch of rowBatches(
    rows,
    Object.keys(columns).length,
    maxParameters
  )) {
    await transaction
      .insert(table)
      .values(batch)
      .onConflictDoUpdate({ set, target: [...target] });
  }
};

const maxPositionsIn = async (
  transaction: QueueTransaction,
  scope: string,
  runIds: readonly RunId[],
  maxParameters: number
) => {
  const found = new Map<RunId, number>();
  for (const batch of rowBatches(runIds, 1, maxParameters, 1)) {
    const rows = await transaction
      .select({
        position: sql<number>`coalesce(max(${queueRunEntries.position}), 0)`,
        runId: queueRunEntries.runId,
      })
      .from(queueRunEntries)
      .where(
        and(
          eq(queueRunEntries.scope, scope),
          inArray(queueRunEntries.runId, batch)
        )
      )
      .groupBy(queueRunEntries.runId);
    for (const row of rows) {
      found.set(row.runId, Number(row.position));
    }
  }
  return found;
};

const writeRunEntries = async (
  transaction: QueueTransaction,
  scope: string,
  entries: readonly RunEntryInput[] | undefined,
  maxParameters: number
) => {
  if (entries === undefined || entries.length === 0) {
    return;
  }
  const unpositionedRuns = [
    ...new Set(
      entries
        .filter((entry) => entry.position === undefined)
        .map((entry) => entry.runId)
    ),
  ];
  const maxByRun =
    unpositionedRuns.length > 0
      ? await maxPositionsIn(
          transaction,
          scope,
          unpositionedRuns,
          maxParameters
        )
      : new Map<RunId, number>();
  const resolved = new Map<string, typeof queueRunEntries.$inferInsert>();
  for (const entry of entries) {
    const last = maxByRun.get(entry.runId) ?? 0;
    const position = entry.position ?? last + 1;
    maxByRun.set(entry.runId, Math.max(last, position));
    resolved.set(`${entry.runId}\0${entry.entryId}`, {
      body: entry.body,
      entryId: entry.entryId,
      position,
      runId: entry.runId,
      scope,
    });
  }
  await upsert(
    transaction,
    queueRunEntries,
    [queueRunEntries.scope, queueRunEntries.runId, queueRunEntries.entryId],
    [...resolved.values()],
    ["body", "position"],
    maxParameters
  );
};

const writeRecords = async (
  transaction: QueueTransaction,
  scope: string,
  write: QueueWrite,
  maxParameters: number
) => {
  await upsert(
    transaction,
    queueJobs,
    [queueJobs.scope, queueJobs.id],
    (write.jobs ?? []).map((job) => ({
      body: job,
      id: job.id,
      idempotencyKey: job.policy.idempotencyKey ?? null,
      scope,
      state: job.state.kind,
    })),
    ["body", "idempotencyKey", "state"],
    maxParameters
  );
  await upsert(
    transaction,
    queueRuns,
    [queueRuns.scope, queueRuns.id],
    (write.runs ?? []).map((run) => ({
      availableAt: run.state.kind === "queued" ? run.state.availableAt : null,
      body: run,
      id: run.id,
      jobId: run.jobId,
      leaseExpiresAt:
        run.state.kind === "running"
          ? (run.state.lease.expiresAt ?? null)
          : null,
      pool: run.pool,
      scope,
      state: run.state.kind,
    })),
    ["availableAt", "body", "leaseExpiresAt", "pool", "state"],
    maxParameters
  );
  await upsert(
    transaction,
    queueSuspensions,
    [queueSuspensions.scope, queueSuspensions.id],
    (write.suspensions ?? []).map((suspension) => ({
      body: suspension,
      id: suspension.id,
      runId: suspension.runId,
      scope,
      state: suspension.state.kind,
    })),
    ["body", "state"],
    maxParameters
  );
  await upsert(
    transaction,
    queuePools,
    [queuePools.scope, queuePools.name],
    (write.pools ?? []).map((pool) => ({
      limit: Number.isFinite(pool.limit) ? pool.limit : null,
      name: pool.name,
      scope,
      state: pool.state,
    })),
    ["limit", "state"],
    maxParameters
  );
  await writeRunEntries(transaction, scope, write.runEntries, maxParameters);
};

const remove = async (
  transaction: QueueTransaction,
  table:
    | typeof queueJobs
    | typeof queueRunEntries
    | typeof queueRuns
    | typeof queueSuspensions,
  column: SQLiteColumn,
  scope: string,
  ids: readonly string[] | undefined,
  maxParameters: number
) => {
  for (const batch of rowBatches(ids ?? [], 1, maxParameters, 1)) {
    await transaction
      .delete(table)
      .where(and(eq(table.scope, scope), inArray(column, batch)));
  }
};

const deleteRecords = async (
  transaction: QueueTransaction,
  scope: string,
  write: QueueWrite,
  maxParameters: number
) => {
  await remove(
    transaction,
    queueSuspensions,
    queueSuspensions.id,
    scope,
    write.deleteSuspensions,
    maxParameters
  );
  await remove(
    transaction,
    queueRunEntries,
    queueRunEntries.runId,
    scope,
    write.deleteRuns,
    maxParameters
  );
  await remove(
    transaction,
    queueRuns,
    queueRuns.id,
    scope,
    write.deleteRuns,
    maxParameters
  );
  await remove(
    transaction,
    queueJobs,
    queueJobs.id,
    scope,
    write.deleteJobs,
    maxParameters
  );
};

const raiseWatermark = (transaction: QueueTransaction, scope: string) =>
  transaction
    .insert(queueWatermarks)
    .values({ scope, value: 1 })
    .onConflictDoUpdate({
      set: { value: sql`${queueWatermarks.value} + 1` },
      target: queueWatermarks.scope,
    });

const runsIn = async (
  transaction: QueueTransaction,
  scope: string,
  ids: readonly RunId[],
  maxParameters: number
) => {
  const found = new Map<string, Run>();
  for (const batch of rowBatches(ids, 1, maxParameters, 1)) {
    const rows = await transaction
      .select({ body: queueRuns.body, id: queueRuns.id })
      .from(queueRuns)
      .where(and(eq(queueRuns.scope, scope), inArray(queueRuns.id, batch)));
    for (const row of rows) {
      found.set(row.id, row.body);
    }
  }
  return found;
};

const revisionsIn = async (
  transaction: QueueTransaction,
  table: typeof queueSuspensions,
  scope: string,
  ids: readonly string[],
  maxParameters: number
) => {
  const found = new Map<string, number>();
  const column: SQLiteColumn = table.id;
  for (const batch of rowBatches(ids, 1, maxParameters, 1)) {
    const rows = await transaction
      .select({ body: table.body, id: table.id })
      .from(table)
      .where(and(eq(table.scope, scope), inArray(column, batch)));
    for (const row of rows) {
      found.set(row.id, row.body.revision);
    }
  }
  return found;
};

const toConcurrencyPool = (
  row: typeof queuePools.$inferSelect
): ConcurrencyPool => ({
  limit: row.limit ?? Number.POSITIVE_INFINITY,
  name: row.name,
  state: row.state,
});

const poolsIn = async (
  transaction: QueueTransaction,
  scope: string,
  names: readonly string[],
  maxParameters: number
) => {
  const found = new Map<string, ConcurrencyPool>();
  for (const batch of rowBatches(names, 1, maxParameters, 1)) {
    const rows = await transaction
      .select()
      .from(queuePools)
      .where(and(eq(queuePools.scope, scope), inArray(queuePools.name, batch)));
    for (const row of rows) {
      found.set(row.name, toConcurrencyPool(row));
    }
  }
  return found;
};

const runningCountsIn = async (
  transaction: QueueTransaction,
  scope: string,
  names: readonly string[],
  maxParameters: number
) => {
  const counts = new Map<string, number>();
  for (const batch of rowBatches(names, 1, maxParameters, 2)) {
    const rows = await transaction
      .select({
        count: sql<number>`count(*)`,
        pool: queueRuns.pool,
      })
      .from(queueRuns)
      .where(
        and(
          eq(queueRuns.scope, scope),
          eq(queueRuns.state, "running"),
          inArray(queueRuns.pool, batch)
        )
      )
      .groupBy(queueRuns.pool);
    for (const row of rows) {
      if (row.pool !== null) {
        counts.set(row.pool, Number(row.count));
      }
    }
  }
  return counts;
};

const holdersIn = async (
  transaction: QueueTransaction,
  scope: string,
  keys: readonly string[],
  maxParameters: number
) => {
  const found = new Map<string, JobId>();
  for (const batch of rowBatches(keys, 1, maxParameters, 1)) {
    const rows = await transaction
      .select({ id: queueJobs.id, key: queueJobs.idempotencyKey })
      .from(queueJobs)
      .where(
        and(
          eq(queueJobs.scope, scope),
          inArray(queueJobs.idempotencyKey, batch)
        )
      );
    for (const row of rows) {
      if (row.key !== null) {
        found.set(row.key, row.id);
      }
    }
  }
  return found;
};

const storedRevisions = async (
  transaction: QueueTransaction,
  scope: string,
  write: QueueWrite,
  maxParameters: number
): Promise<StoredRevisions> => {
  const poolChecks = write.expected?.poolCapacity ?? [];
  const runIdsToLoad = new Set<RunId>(
    (write.expected?.runs ?? []).map(({ id }) => id)
  );
  if (poolChecks.length > 0) {
    for (const run of write.runs ?? []) {
      runIdsToLoad.add(run.id);
    }
    for (const id of write.deleteRuns ?? []) {
      runIdsToLoad.add(id);
    }
  }
  const runs = await runsIn(
    transaction,
    scope,
    [...runIdsToLoad],
    maxParameters
  );
  const suspensions = await revisionsIn(
    transaction,
    queueSuspensions,
    scope,
    (write.expected?.suspensions ?? []).map(({ id }) => id),
    maxParameters
  );
  const holders = await holdersIn(
    transaction,
    scope,
    (write.jobs ?? []).flatMap((job) =>
      job.policy.idempotencyKey === undefined ? [] : [job.policy.idempotencyKey]
    ),
    maxParameters
  );
  const poolNames = [
    ...new Set([
      ...poolChecks.map(({ pool }) => pool),
      ...(write.expected?.poolsAbsent ?? []),
    ]),
  ];
  const pools =
    poolNames.length > 0
      ? await poolsIn(transaction, scope, poolNames, maxParameters)
      : new Map<string, ConcurrencyPool>();
  const runningCounts =
    poolChecks.length > 0
      ? await runningCountsIn(
          transaction,
          scope,
          [...new Set(poolChecks.map(({ pool }) => pool))],
          maxParameters
        )
      : new Map<string, number>();
  return {
    holderOf: (key) => holders.get(key),
    poolOf: (name) => pools.get(name),
    runningInPool: (name) => runningCounts.get(name) ?? 0,
    runOf: (id) => runs.get(id),
    runRevision: (id) => runs.get(id)?.revision,
    suspensionRevision: (id) => suspensions.get(id),
  };
};

const UNIQUE_CONSTRAINT_CODES = new Set([
  "SQLITE_CONSTRAINT_PRIMARYKEY",
  "SQLITE_CONSTRAINT_UNIQUE",
]);

const hasUniqueConstraintSignal = (error: object): boolean => {
  const extendedCode =
    "extendedCode" in error && typeof error.extendedCode === "string"
      ? error.extendedCode
      : undefined;
  if (extendedCode !== undefined) {
    return UNIQUE_CONSTRAINT_CODES.has(extendedCode);
  }
  const code =
    "code" in error && typeof error.code === "string" ? error.code : undefined;
  if (code !== undefined && UNIQUE_CONSTRAINT_CODES.has(code)) {
    return true;
  }
  const message =
    "message" in error && typeof error.message === "string"
      ? error.message
      : undefined;
  return (
    message !== undefined &&
    (message.includes("UNIQUE constraint failed") ||
      message.includes("PRIMARY KEY constraint failed"))
  );
};

const isUniqueConstraintError = (cause: unknown): boolean => {
  const seen = new Set<unknown>();
  let current: unknown = cause;
  while (
    current !== null &&
    current !== undefined &&
    typeof current === "object" &&
    !seen.has(current)
  ) {
    seen.add(current);
    if (hasUniqueConstraintSignal(current)) {
      return true;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
};

const uniqueConflictId = (write: QueueWrite): string =>
  write.jobs?.find((job) => job.policy.idempotencyKey !== undefined)?.id ??
  write.jobs?.[0]?.id ??
  write.runs?.[0]?.id ??
  "unique-constraint";

const matching = (
  ...conditions: readonly [SQLiteColumn, string | undefined][]
): SQL | undefined =>
  and(
    ...conditions.map(([column, value]) =>
      value === undefined ? undefined : eq(column, value)
    )
  );

export const makeSqliteQueueStore = (
  options: SqliteQueueStoreOptions
): QueueStoreService => {
  assertScope(options.scope);
  const { scope } = options;
  const database = withCommitEffects(options.database);
  const channel = options[EVENTS] ?? new SqliteEvents("queue", options);
  const maxParameters = resolveMaxParameters(
    options.maxParameters ?? DEFAULT_BATCH_PARAMETERS
  );
  const turns = new Turns(REENTRY);
  const run = <A>(work: () => Promise<A>) =>
    Effect.tryPromise({
      catch: (cause) => new StoreError({ cause }),
      try: () => turns.run(work),
    });
  const bodies = <Body>(
    table: typeof queueJobs | typeof queueRuns | typeof queueSuspensions,
    where: SQL | undefined
  ) =>
    run(async () => {
      const rows = await database
        .select({ body: table.body })
        .from(table)
        .where(and(eq(table.scope, scope), where));
      return rows.map((row) => row.body as Body);
    });
  const first = <Body>(rows: Effect.Effect<readonly Body[], StoreError>) =>
    Effect.map(rows, ([found]) => found);

  const watermarkEnabled = options.watermark ?? true;

  return {
    capabilities: { watermark: watermarkEnabled },
    commit: (write) =>
      Effect.suspend(() => {
        let writing = false;
        const applyCommit = async (transaction: QueueTransaction) => {
          const conflict = conflictOf(
            write,
            await storedRevisions(transaction, scope, write, maxParameters)
          );
          if (conflict !== undefined) {
            throw new WriteConflictError(conflict);
          }
          writing = true;
          await writeRecords(transaction, scope, write, maxParameters);
          writing = false;
          await deleteRecords(transaction, scope, write, maxParameters);
          if (watermarkEnabled) {
            await raiseWatermark(transaction, scope);
          }
          if (channel.recorder) {
            await channel.record(transaction, write.events?.map(factOf));
          }
          await options.onCommit?.(transaction, write);
        };
        return Effect.tryPromise({
          catch: (cause) => {
            if (cause instanceof WriteConflictError) {
              return cause;
            }
            if (writing && isUniqueConstraintError(cause)) {
              return new WriteConflictError({
                id: uniqueConflictId(write),
                reason: "idempotency",
              });
            }
            return new StoreError({ cause });
          },
          try: () =>
            turns.run(() =>
              database.transaction(applyCommit, { behavior: "immediate" })
            ),
        });
      }),
    getJob: (id) => first(bodies<Job>(queueJobs, eq(queueJobs.id, id))),
    getRun: (id) => first(bodies<Run>(queueRuns, eq(queueRuns.id, id))),
    getSuspension: (id) =>
      first(bodies<Suspension>(queueSuspensions, eq(queueSuspensions.id, id))),
    listJobs: (filter = {}) =>
      bodies<Job>(
        queueJobs,
        matching(
          [queueJobs.state, filter.state],
          [queueJobs.idempotencyKey, filter.idempotencyKey]
        )
      ),
    listPools: run(async () => {
      const rows = await database
        .select()
        .from(queuePools)
        .where(eq(queuePools.scope, scope));
      return rows.map(toConcurrencyPool);
    }),
    listRunEntries: (runId) =>
      run(async () =>
        database
          .select({
            body: queueRunEntries.body,
            entryId: queueRunEntries.entryId,
            position: queueRunEntries.position,
            runId: queueRunEntries.runId,
          })
          .from(queueRunEntries)
          .where(
            and(
              eq(queueRunEntries.scope, scope),
              eq(queueRunEntries.runId, runId)
            )
          )
          .orderBy(asc(queueRunEntries.position), asc(queueRunEntries.entryId))
      ),
    listRuns: (filter = {}) =>
      run(async () => {
        const conditions = buildRunFilterConditions(scope, filter);
        const base = database
          .select({ body: queueRuns.body })
          .from(queueRuns)
          .where(and(...conditions));
        const orderColumn = orderColumnFor(filter.orderBy);
        const orderedQuery =
          orderColumn === undefined
            ? base
            : base.orderBy(orderColumn, asc(queueRuns.id));
        const rows =
          filter.limit === undefined
            ? await orderedQuery
            : await orderedQuery.limit(Math.max(0, filter.limit));
        return rows.map((row) => row.body);
      }),
    listSuspensions: (filter = {}) =>
      bodies<Suspension>(
        queueSuspensions,
        matching(
          [queueSuspensions.state, filter.state],
          [queueSuspensions.runId, filter.runId]
        )
      ),
    watermark: run(async () => {
      const [row] = await database
        .select({ value: queueWatermarks.value })
        .from(queueWatermarks)
        .where(eq(queueWatermarks.scope, scope));
      return row?.value ?? 0;
    }),
  };
};

const buildRunFilterConditions = (
  scope: string,
  filter: RunFilter
): (SQL | undefined)[] => {
  const conditions: (SQL | undefined)[] = [
    eq(queueRuns.scope, scope),
    filter.state === undefined ? undefined : eq(queueRuns.state, filter.state),
    filter.jobId === undefined ? undefined : eq(queueRuns.jobId, filter.jobId),
    filter.pool === undefined ? undefined : eq(queueRuns.pool, filter.pool),
    filter.availableBefore === undefined
      ? undefined
      : and(
          isNotNull(queueRuns.availableAt),
          lte(queueRuns.availableAt, filter.availableBefore)
        ),
    filter.leaseExpiredBefore === undefined
      ? undefined
      : and(
          isNotNull(queueRuns.leaseExpiresAt),
          lte(queueRuns.leaseExpiresAt, filter.leaseExpiredBefore)
        ),
  ];
  if (filter.orderBy === "availableAt") {
    conditions.push(isNotNull(queueRuns.availableAt));
  }
  if (filter.orderBy === "leaseExpiresAt") {
    conditions.push(isNotNull(queueRuns.leaseExpiresAt));
  }
  if (filter.after !== undefined) {
    conditions.push(buildRunCursorCondition(filter.after));
  }
  return conditions;
};

const buildRunCursorCondition = (
  after: NonNullable<RunFilter["after"]>
): SQL | undefined => {
  if ("availableAt" in after) {
    return and(
      isNotNull(queueRuns.availableAt),
      or(
        gt(queueRuns.availableAt, after.availableAt),
        and(
          eq(queueRuns.availableAt, after.availableAt),
          gt(queueRuns.id, after.id)
        )
      )
    );
  }
  return and(
    isNotNull(queueRuns.leaseExpiresAt),
    or(
      gt(queueRuns.leaseExpiresAt, after.leaseExpiresAt),
      and(
        eq(queueRuns.leaseExpiresAt, after.leaseExpiresAt),
        gt(queueRuns.id, after.id)
      )
    )
  );
};

const orderColumnFor = (orderBy: RunFilter["orderBy"]) => {
  if (orderBy === "availableAt") {
    return asc(queueRuns.availableAt);
  }
  if (orderBy === "leaseExpiresAt") {
    return asc(queueRuns.leaseExpiresAt);
  }
};

export const SqliteQueueStore = (
  options: SqliteQueueStoreOptions
): Layer.Layer<QueueStore> => {
  const channel = new SqliteEvents("queue", options);
  return Object.assign(
    Layer.sync(QueueStore, () =>
      makeSqliteQueueStore({ ...options, [EVENTS]: channel })
    ),
    { [EVENTS]: channel }
  );
};
