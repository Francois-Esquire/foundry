import type { Page } from "@foundry/core/pagination";
import { EVENTS, type EventRecorder } from "@foundry/events/binding";
import { SqliteEvents } from "@foundry/events/binding/sqlite";
import { canonicalizeJson } from "@foundry/lib/json";
import { ownedWrite } from "@foundry/lib/plain-json";
import { checkExpectedRevisions, type Revision } from "@foundry/lib/revision";
import {
  assertScope,
  batches,
  maxBatchRows,
  resolveMaxParameters,
  rowBatches,
  SQLITE_MAX_PARAMETERS,
  type SqliteDatabase,
  type SqliteTransaction,
  storableText,
  UNSTORABLE_TEXT,
  withCommitEffects,
} from "@foundry/lib/sqlite";
import { Turns } from "@foundry/lib/turns";
import {
  and,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNull,
  lt,
  max,
  or,
  type SQL,
} from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { TaskConflictError, TaskRevisionConflictError } from "../errors";
import { loadTaskPage, normalizeTask } from "../load";
import {
  childrenOf,
  type DepthOptions,
  expand,
  metadataQueryEntries,
  requireDepth,
  type TaskNode,
  type TaskQuery,
} from "../queries";
import type { Task, TaskDependency, TaskId, TaskStoreWrite } from "../schema";
import { edgeKey } from "../schema";
import type { TaskStore, TaskStoreListQuery } from "./index";
import {
  edgeBelongsToScope,
  referencedTaskIds,
  resolveWriteScope,
} from "./scope";
import {
  hydrateTask,
  isStorableListQuery,
  maxInlineMetadataEntries,
  nextPathPrefix,
  sqliteConflictError,
  unstorableField,
} from "./sqlite-helpers";
import { taskDependencies, taskMetadata, tasks } from "./tables";

export type TaskDatabase = SqliteDatabase;

export type TaskTransaction = SqliteTransaction;

export interface SqliteTaskStoreOptions {
  readonly database: TaskDatabase;
  readonly events?: EventRecorder;
  readonly maxParameters?: number;
  readonly onCommit?: (
    transaction: TaskTransaction,
    write: TaskStoreWrite,
    scope: string
  ) => Promise<void>;
  readonly scope: string;
  readonly [EVENTS]?: SqliteEvents;
}

const { position: _position, ...taskColumns } = getTableColumns(tasks);

const dependencyColumns = {
  dependsOnId: taskDependencies.dependsOnId,
  taskId: taskDependencies.taskId,
};

const taskTextFields = textFields(taskColumns);
const dependencyTextFields = textFields(dependencyColumns);
const IMMEDIATE_TRANSACTION = { behavior: "immediate" } as const;
const MAX_EXPRESSION_DEPTH = 1000;

const REENTRY =
  "SqliteTaskStore was called from inside its own transaction or onCommit hook; use the view passed to the transaction's work, or the transaction passed to onCommit, instead";

export async function getTask(
  database: TaskDatabase,
  id: TaskId,
  options: DepthOptions = {},
  scope?: string
): Promise<TaskNode | null> {
  const depth = requireDepth(options.depth);
  if (!storableText(id)) {
    return null;
  }
  const read = async (source: Pick<TaskDatabase, "select">) => {
    const [row] = await source
      .select(taskColumns)
      .from(tasks)
      .where(
        and(
          eq(tasks.id, id),
          scope === undefined ? undefined : eq(tasks.scope, scope)
        )
      );
    if (row === undefined) {
      return null;
    }
    const normalized = normalizeTask(hydrateTask(row));
    if (depth === 0) {
      return normalized;
    }
    const descendants = (
      await listScopedRows(source, normalized.scope, {
        pathPrefix: normalized.path,
      })
    ).map(normalizeTask);
    const subtree = descendants.some((item) => item.id === normalized.id)
      ? descendants
      : [normalized, ...descendants];
    return expand(normalized, depth, childrenOf(subtree));
  };
  return depth === 0 ? read(database) : database.transaction(read);
}

export interface RebuildTaskMetadataIndexOptions {
  readonly maxParameters?: number;
  readonly scope?: string;
}

export async function rebuildTaskMetadataIndex(
  database: TaskDatabase,
  options: RebuildTaskMetadataIndexOptions = {}
): Promise<number> {
  const maxParameters = resolveMaxParameters(options.maxParameters);
  const { scope } = options;
  if (scope !== undefined) {
    assertScope(scope);
  }
  return await database.transaction(async (transaction) => {
    if (scope === undefined) {
      await transaction.delete(taskMetadata);
    } else {
      await transaction
        .delete(taskMetadata)
        .where(eq(taskMetadata.scope, scope));
    }
    const rows = await transaction
      .select({
        id: tasks.id,
        metadata: tasks.metadata,
        scope: tasks.scope,
      })
      .from(tasks)
      .where(scope === undefined ? undefined : eq(tasks.scope, scope));
    const metadataRows: (typeof taskMetadata.$inferInsert)[] = [];
    for (const row of rows) {
      for (const [key, value] of Object.entries(row.metadata)) {
        metadataRows.push({
          key: JSON.stringify(key),
          scope: row.scope,
          taskId: row.id,
          value: canonicalizeJson(value),
        });
      }
    }
    if (metadataRows.length > 0) {
      const columns = Object.keys(getTableColumns(taskMetadata)).length;
      for (const batch of rowBatches(metadataRows, columns, maxParameters)) {
        await transaction.insert(taskMetadata).values(batch);
      }
    }
    return rows.length;
  }, IMMEDIATE_TRANSACTION);
}

export function listTaskPage(
  database: TaskDatabase,
  query: TaskQuery,
  scope?: string
): Promise<Page<TaskNode, number>> {
  return loadTaskPage(query, (filter) =>
    listScopedRows(database, scope, filter, SQLITE_MAX_PARAMETERS)
  );
}

export class SqliteTaskStore implements TaskStore {
  readonly scope: string;
  readonly [EVENTS]: SqliteEvents;
  readonly #database: TaskDatabase;
  readonly #maxParameters: number;
  readonly #onCommit: SqliteTaskStoreOptions["onCommit"];
  readonly #turns = new Turns(REENTRY);

  constructor(options: SqliteTaskStoreOptions) {
    assertScope(options.scope);
    this[EVENTS] = options[EVENTS] ?? new SqliteEvents("tasks", options);
    this.#database = withCommitEffects(options.database);
    this.#maxParameters = resolveMaxParameters(options.maxParameters);
    this.scope = options.scope;
    this.#onCommit = options.onCommit;
  }

  commit(write: TaskStoreWrite): Promise<void> {
    let owned: TaskStoreWrite;
    try {
      owned = ownedWrite(write);
    } catch (error) {
      return Promise.reject(error);
    }
    const field = unstorableField(owned, taskTextFields, dependencyTextFields);
    if (field !== undefined) {
      return Promise.reject(
        new RangeError(
          `SqliteTaskStore cannot store ${field}: ${UNSTORABLE_TEXT}`
        )
      );
    }
    return this.#turns.run(() =>
      this.#database.transaction(async (transaction) => {
        await this.#checkExpectedRevisions(
          transaction,
          owned.expectedRevisions
        );
        const writeScope = await this.#resolveWriteScope(transaction, owned);
        await this.#deleteTasks(
          transaction,
          (owned.deleteTasks ?? []).filter(storableText)
        );
        await this.#deleteDependencies(
          transaction,
          (owned.deleteDependencies ?? []).filter(
            (edge) =>
              storableText(edge.taskId) && storableText(edge.dependsOnId)
          ),
          writeScope
        );
        await this.#putTasks(transaction, owned.putTasks ?? [], writeScope);
        await this.#putDependencies(
          transaction,
          owned.putDependencies ?? [],
          writeScope
        );
        await this[EVENTS].record(transaction, owned.events, writeScope);
        await this.#onCommit?.(transaction, owned, writeScope);
      }, IMMEDIATE_TRANSACTION)
    );
  }

  get(id: TaskId): Promise<Task | null> {
    return this.#turns.run(() => getTask(this.#database, id));
  }

  list(query: TaskStoreListQuery = {}): Promise<readonly Task[]> {
    return this.#turns.run(() =>
      this.#database.transaction((transaction) =>
        query.ids === undefined
          ? listScopedRows(
              transaction,
              query.scope ?? this.scope,
              query,
              this.#maxParameters
            )
          : listRowsByIds(transaction, query, query.ids, this.#maxParameters)
      )
    );
  }

  children(parentId: TaskId): Promise<readonly Task[]> {
    return this.#turns.run(async () => {
      if (!storableText(parentId)) {
        return [];
      }
      const rows = await this.#database
        .select(taskColumns)
        .from(tasks)
        .where(eq(tasks.parentId, parentId))
        .orderBy(tasks.position);
      return rows.map(hydrateTask);
    });
  }

  dependenciesOf(ids: readonly TaskId[]): Promise<readonly TaskDependency[]> {
    return this.#turns.run(() =>
      this.#database.transaction(async (transaction) => {
        const valid = [...new Set(ids)].filter(storableText);
        if (valid.length === 0) {
          return [];
        }
        const candidates = await this.#loadDependencyCandidates(
          transaction,
          valid
        );
        if (candidates.length === 0) {
          return [];
        }
        const endpointIds = [
          ...new Set(
            candidates.flatMap((row) => [row.taskId, row.dependsOnId])
          ),
        ];
        const scopeById = await this.#loadTaskScopes(transaction, endpointIds);
        const seen = new Map<
          string,
          { readonly edge: TaskDependency; readonly position: number }
        >();
        for (const row of candidates) {
          if (
            !edgeBelongsToScope(
              row.scope,
              scopeById.get(row.taskId),
              scopeById.get(row.dependsOnId),
              this.scope
            )
          ) {
            continue;
          }
          const edge: TaskDependency = {
            dependsOnId: row.dependsOnId,
            taskId: row.taskId,
          };
          const key = edgeKey(edge);
          if (!seen.has(key)) {
            seen.set(key, { edge, position: row.position });
          }
        }
        return [...seen.values()]
          .sort((a, b) => a.position - b.position)
          .map((entry) => entry.edge);
      })
    );
  }

  listDependencies(
    scope: string = this.scope
  ): Promise<readonly TaskDependency[]> {
    return this.#turns.run(async () => {
      if (!storableText(scope)) {
        return [];
      }
      return await this.#database
        .select(dependencyColumns)
        .from(taskDependencies)
        .where(eq(taskDependencies.scope, scope))
        .orderBy(taskDependencies.position);
    });
  }

  transaction<T>(work: (view: TaskStore) => Promise<T>): Promise<T> {
    return this.#turns.run(() =>
      this.#database.transaction(
        (transaction) =>
          work(
            new SqliteTaskStore({
              [EVENTS]: this[EVENTS],
              database: transaction,
              maxParameters: this.#maxParameters,
              scope: this.scope,
              ...(this.#onCommit === undefined
                ? {}
                : { onCommit: this.#onCommit }),
            })
          ),
        IMMEDIATE_TRANSACTION
      )
    );
  }

  async #loadDependencyCandidates(
    transaction: TaskTransaction,
    valid: readonly TaskId[]
  ): Promise<
    readonly {
      readonly dependsOnId: TaskId;
      readonly position: number;
      readonly scope: string;
      readonly taskId: TaskId;
    }[]
  > {
    const candidates: {
      readonly dependsOnId: TaskId;
      readonly position: number;
      readonly scope: string;
      readonly taskId: TaskId;
    }[] = [];
    for (const batch of rowBatches(valid, 2, this.#maxParameters)) {
      const rows = await transaction
        .select({
          dependsOnId: taskDependencies.dependsOnId,
          position: taskDependencies.position,
          scope: taskDependencies.scope,
          taskId: taskDependencies.taskId,
        })
        .from(taskDependencies)
        .where(
          or(
            inArray(taskDependencies.taskId, batch),
            inArray(taskDependencies.dependsOnId, batch)
          )
        )
        .orderBy(taskDependencies.position);
      for (const row of rows) {
        candidates.push(row);
      }
    }
    return candidates;
  }

  async #loadTaskScopes(
    transaction: TaskTransaction,
    ids: readonly TaskId[]
  ): Promise<Map<TaskId, string>> {
    const scopeById = new Map<TaskId, string>();
    for (const batch of rowBatches(ids, 1, this.#maxParameters)) {
      const rows = await transaction
        .select({ id: tasks.id, scope: tasks.scope })
        .from(tasks)
        .where(inArray(tasks.id, batch));
      for (const row of rows) {
        scopeById.set(row.id, row.scope);
      }
    }
    return scopeById;
  }

  async #loadTaskPositions(
    transaction: TaskTransaction,
    ids: readonly TaskId[]
  ): Promise<Map<TaskId, number>> {
    const positions = new Map<TaskId, number>();
    for (const batch of rowBatches(ids, 1, this.#maxParameters)) {
      const rows = await transaction
        .select({ id: tasks.id, position: tasks.position })
        .from(tasks)
        .where(inArray(tasks.id, batch));
      for (const row of rows) {
        positions.set(row.id, row.position);
      }
    }
    return positions;
  }

  async #checkExpectedRevisions(
    transaction: TaskTransaction,
    expected: Readonly<Record<TaskId, Revision | null>> | undefined
  ): Promise<void> {
    if (expected === undefined) {
      return;
    }
    const entries = Object.entries(expected);
    if (entries.length === 0) {
      return;
    }
    const ids = entries.map(([id]) => id as TaskId).filter(storableText);
    const actualById = new Map<TaskId, Revision>();
    for (const batch of rowBatches(ids, 1, this.#maxParameters)) {
      const rows = await transaction
        .select({ id: tasks.id, revision: tasks.revision })
        .from(tasks)
        .where(inArray(tasks.id, batch));
      for (const row of rows) {
        actualById.set(row.id, row.revision);
      }
    }
    checkExpectedRevisions(
      expected,
      (id) => actualById.get(id),
      ({ actual, expected: expectedRev, id }) =>
        expectedRev === null
          ? new TaskConflictError(`Task ${id} already exists`, {
              conflict: "id",
              taskId: id,
            })
          : new TaskRevisionConflictError(id, expectedRev, actual)
    );
  }

  async #deleteTasks(
    transaction: TaskTransaction,
    ids: readonly TaskId[]
  ): Promise<void> {
    for (const batch of rowBatches(ids, 1, this.#maxParameters)) {
      await transaction
        .delete(taskMetadata)
        .where(inArray(taskMetadata.taskId, batch));
      await transaction.delete(tasks).where(inArray(tasks.id, batch));
    }
  }

  async #deleteDependencies(
    transaction: TaskTransaction,
    edges: readonly TaskDependency[],
    scope: string
  ): Promise<void> {
    const batchSize = Math.min(
      MAX_EXPRESSION_DEPTH / 2,
      maxBatchRows(2, this.#maxParameters, 1)
    );
    for (const batch of batches(edges, batchSize)) {
      await transaction
        .delete(taskDependencies)
        .where(
          and(
            eq(taskDependencies.scope, scope),
            or(
              ...batch.map((edge) =>
                and(
                  eq(taskDependencies.taskId, edge.taskId),
                  eq(taskDependencies.dependsOnId, edge.dependsOnId)
                )
              )
            )
          )
        );
    }
  }

  async #resolveWriteScope(
    transaction: TaskTransaction,
    write: TaskStoreWrite
  ): Promise<string> {
    const ids = referencedTaskIds(write).filter(storableText);
    const existingScopes = new Map<TaskId, string>();
    for (const batch of rowBatches(ids, 1, this.#maxParameters)) {
      const rows = await transaction
        .select({ id: tasks.id, scope: tasks.scope })
        .from(tasks)
        .where(inArray(tasks.id, batch));
      for (const row of rows) {
        existingScopes.set(row.id, row.scope);
      }
    }
    return resolveWriteScope(write, (id) => existingScopes.get(id), this.scope);
  }

  async #putTasks(
    transaction: TaskTransaction,
    records: readonly Task[],
    scope: string
  ): Promise<void> {
    if (records.length === 0) {
      return;
    }
    const latestById = new Map<TaskId, Task>();
    for (const record of records) {
      latestById.set(record.id, record);
    }
    const ids = [...latestById.keys()];
    const existingPositions = await this.#loadTaskPositions(transaction, ids);
    const first = await this.#nextPosition(transaction, tasks, scope);
    const existingIds = [...existingPositions.keys()];
    for (const batch of rowBatches(existingIds, 1, this.#maxParameters)) {
      await transaction.delete(tasks).where(inArray(tasks.id, batch));
    }
    const columns = Object.keys(getTableColumns(tasks)).length;
    let nextNew = 0;
    const rows = [...latestById.values()].map(({ depth: _depth, ...task }) => {
      const existingPosition = existingPositions.get(task.id);
      if (existingPosition !== undefined) {
        return { ...task, position: existingPosition };
      }
      const position = first + nextNew;
      nextNew += 1;
      return { ...task, position };
    });
    for (const batch of rowBatches(rows, columns, this.#maxParameters)) {
      try {
        await transaction.insert(tasks).values(batch);
      } catch (error) {
        throw sqliteConflictError(error) ?? error;
      }
    }
    await this.#putTaskMetadata(transaction, latestById);
  }

  async #putTaskMetadata(
    transaction: TaskTransaction,
    latestById: ReadonlyMap<TaskId, Task>
  ): Promise<void> {
    const taskIds = [...latestById.keys()];
    for (const batch of rowBatches(taskIds, 1, this.#maxParameters)) {
      await transaction
        .delete(taskMetadata)
        .where(inArray(taskMetadata.taskId, batch));
    }
    const metadataRows: (typeof taskMetadata.$inferInsert)[] = [];
    for (const record of latestById.values()) {
      for (const [key, value] of Object.entries(record.metadata)) {
        metadataRows.push({
          key: JSON.stringify(key),
          scope: record.scope,
          taskId: record.id,
          value: canonicalizeJson(value),
        });
      }
    }
    if (metadataRows.length === 0) {
      return;
    }
    const columns = Object.keys(getTableColumns(taskMetadata)).length;
    for (const batch of rowBatches(
      metadataRows,
      columns,
      this.#maxParameters
    )) {
      await transaction.insert(taskMetadata).values(batch);
    }
  }

  async #putDependencies(
    transaction: TaskTransaction,
    edges: readonly TaskDependency[],
    scope: string
  ): Promise<void> {
    if (edges.length === 0) {
      return;
    }
    const columns = Object.keys(getTableColumns(taskDependencies)).length;
    const first = await this.#nextPosition(
      transaction,
      taskDependencies,
      scope
    );
    const rows = edges.map((edge, index) => ({
      ...edge,
      position: first + index,
      scope,
    }));
    for (const batch of rowBatches(rows, columns, this.#maxParameters)) {
      await transaction
        .insert(taskDependencies)
        .values(batch)
        .onConflictDoNothing();
    }
  }

  async #nextPosition(
    transaction: TaskTransaction,
    table: typeof tasks | typeof taskDependencies,
    scope: string
  ): Promise<number> {
    const [last] = await transaction
      .select({ position: max(table.position) })
      .from(table)
      .where(eq(table.scope, scope));
    return (last?.position ?? 0) + 1;
  }
}

async function listScopedRows(
  database: Pick<TaskDatabase, "select">,
  scope: string | undefined,
  query: TaskStoreListQuery,
  maxParameters = SQLITE_MAX_PARAMETERS
): Promise<readonly Task[]> {
  if (
    (scope !== undefined && !storableText(scope)) ||
    !isStorableListQuery(query)
  ) {
    return [];
  }
  const metadataEntries = metadataQueryEntries(query.metadata);
  if (metadataEntries === null) {
    return [];
  }
  const pathFilter = pathPrefixConditionOf(query.pathPrefix);
  const maxInline = maxInlineMetadataEntries(
    scope,
    query,
    pathFilter.paramCount,
    maxParameters
  );
  if (metadataEntries.length > maxInline) {
    const matchedIds = await intersectMetadataTaskIds(
      database,
      metadataEntries,
      scope,
      maxParameters
    );
    if (matchedIds.length === 0) {
      return [];
    }
    const { metadata: _metadata, ...rest } = query;
    return listRowsByIds(
      database,
      scope === undefined ? rest : { ...rest, scope },
      matchedIds,
      maxParameters
    );
  }
  const rows = await database
    .select(taskColumns)
    .from(tasks)
    .where(
      and(
        scope === undefined ? undefined : eq(tasks.scope, scope),
        query.status === undefined ? undefined : eq(tasks.status, query.status),
        parentConditionOf(query.parentId),
        pathFilter.condition,
        metadataConditionOf(database, metadataEntries, scope)
      )
    )
    .orderBy(tasks.scope, tasks.position);
  return rows.map(hydrateTask);
}

async function listRowsByIds(
  database: Pick<TaskDatabase, "select">,
  query: TaskStoreListQuery,
  ids: readonly TaskId[],
  maxParameters: number
): Promise<readonly Task[]> {
  if (!isStorableListQuery(query)) {
    return [];
  }
  const metadataEntries = metadataQueryEntries(query.metadata);
  if (metadataEntries === null) {
    return [];
  }
  let validIds = [...new Set(ids)].filter(storableText);
  if (validIds.length === 0) {
    return [];
  }
  if (metadataEntries.length > 0) {
    validIds = await intersectMetadataTaskIds(
      database,
      metadataEntries,
      query.scope,
      maxParameters,
      validIds
    );
    if (validIds.length === 0) {
      return [];
    }
  }
  const statusCondition =
    query.status === undefined ? undefined : eq(tasks.status, query.status);
  const parentCondition = parentConditionOf(query.parentId);
  const pathFilter = pathPrefixConditionOf(query.pathPrefix);
  const scopeCondition =
    query.scope === undefined ? undefined : eq(tasks.scope, query.scope);
  const reservedParameters =
    (query.scope === undefined ? 0 : 1) +
    (query.status === undefined ? 0 : 1) +
    (query.parentId !== undefined && query.parentId !== null ? 1 : 0) +
    pathFilter.paramCount;
  const chunks = rowBatches(validIds, 1, maxParameters, reservedParameters);
  if (chunks.length === 1) {
    const [only] = chunks;
    if (only === undefined) {
      return [];
    }
    const rows = await database
      .select(taskColumns)
      .from(tasks)
      .where(
        and(
          scopeCondition,
          inArray(tasks.id, only),
          statusCondition,
          parentCondition,
          pathFilter.condition
        )
      )
      .orderBy(tasks.scope, tasks.position);
    return rows.map(hydrateTask);
  }
  const found: { readonly position: number; readonly task: Task }[] = [];
  for (const batch of chunks) {
    const rows = await database
      .select({ ...taskColumns, position: tasks.position })
      .from(tasks)
      .where(
        and(
          scopeCondition,
          inArray(tasks.id, batch),
          statusCondition,
          parentCondition,
          pathFilter.condition
        )
      )
      .orderBy(tasks.scope, tasks.position);
    for (const { position, ...row } of rows) {
      found.push({ position, task: hydrateTask(row) });
    }
  }
  return found
    .sort((a, b) => {
      if (a.task.scope !== b.task.scope) {
        return a.task.scope < b.task.scope ? -1 : 1;
      }
      return a.position - b.position;
    })
    .map((entry) => entry.task);
}

async function intersectMetadataTaskIds(
  database: Pick<TaskDatabase, "select">,
  entries: readonly (readonly [string, string])[],
  scope: string | undefined,
  maxParameters: number,
  initialIds?: readonly TaskId[]
): Promise<TaskId[]> {
  const scopeCondition =
    scope === undefined ? undefined : eq(taskMetadata.scope, scope);
  const paramsPerEntry = scope === undefined ? 2 : 3;
  let candidates: TaskId[] | undefined =
    initialIds === undefined ? undefined : [...initialIds];
  for (const [key, value] of entries) {
    const encodedKey = JSON.stringify(key);
    if (candidates === undefined) {
      const rows = await database
        .select({ taskId: taskMetadata.taskId })
        .from(taskMetadata)
        .where(
          and(
            scopeCondition,
            eq(taskMetadata.key, encodedKey),
            eq(taskMetadata.value, value)
          )
        );
      candidates = rows.map((row) => row.taskId);
    } else {
      if (candidates.length === 0) {
        return [];
      }
      const next: TaskId[] = [];
      for (const batch of rowBatches(
        candidates,
        1,
        maxParameters,
        paramsPerEntry
      )) {
        const rows = await database
          .select({ taskId: taskMetadata.taskId })
          .from(taskMetadata)
          .where(
            and(
              scopeCondition,
              eq(taskMetadata.key, encodedKey),
              eq(taskMetadata.value, value),
              inArray(taskMetadata.taskId, batch)
            )
          );
        for (const row of rows) {
          next.push(row.taskId);
        }
      }
      candidates = next;
    }
    if (candidates.length === 0) {
      return [];
    }
  }
  return candidates ?? [];
}

function textFields(columns: Record<string, SQLiteColumn>): string[] {
  return Object.entries(columns)
    .filter(([, column]) => column.columnType === "SQLiteText")
    .map(([field]) => field);
}

function metadataConditionOf(
  database: Pick<TaskDatabase, "select">,
  entries: readonly (readonly [string, string])[],
  scope: string | undefined
): SQL | undefined {
  if (entries.length === 0) {
    return undefined;
  }
  const predicates = entries.map(([key, value]) =>
    inArray(
      tasks.id,
      database
        .select({ taskId: taskMetadata.taskId })
        .from(taskMetadata)
        .where(
          and(
            scope === undefined ? undefined : eq(taskMetadata.scope, scope),
            eq(taskMetadata.key, JSON.stringify(key)),
            eq(taskMetadata.value, value)
          )
        )
    )
  );
  return and(...predicates);
}

function parentConditionOf(
  parentId: TaskStoreListQuery["parentId"]
): ReturnType<typeof eq> | ReturnType<typeof isNull> | undefined {
  if (parentId === null) {
    return isNull(tasks.parentId);
  }
  if (parentId !== undefined) {
    return eq(tasks.parentId, parentId);
  }
  return undefined;
}

function pathPrefixConditionOf(pathPrefix: string | undefined): {
  readonly condition: SQL | undefined;
  readonly paramCount: number;
} {
  if (pathPrefix === undefined || pathPrefix.length === 0) {
    return { condition: undefined, paramCount: 0 };
  }
  const upper = nextPathPrefix(pathPrefix);
  if (upper === undefined) {
    return { condition: gte(tasks.path, pathPrefix), paramCount: 1 };
  }
  return {
    condition: and(gte(tasks.path, pathPrefix), lt(tasks.path, upper)),
    paramCount: 2,
  };
}
