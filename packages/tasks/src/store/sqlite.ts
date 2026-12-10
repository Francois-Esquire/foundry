import type { Page } from "@foundry/core/pagination";
import { ownedWrite } from "@foundry/lib/plain-json";
import { checkExpectedRevisions, type Revision } from "@foundry/lib/revision";
import {
  assertScope,
  batches,
  maxBatchRows,
  replacing,
  resolveMaxParameters,
  rowBatches,
  type SqliteDatabase,
  type SqliteTransaction,
  storableText,
  UNSTORABLE_TEXT,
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
  requireDepth,
  type TaskNode,
  type TaskQuery,
} from "../queries";
import type { Task, TaskDependency, TaskId, TaskStoreWrite } from "../schema";
import { depthOfPath, edgeKey } from "../schema";
import type { TaskStore, TaskStoreListQuery } from "./index";
import {
  edgeBelongsToScope,
  referencedTaskIds,
  resolveWriteScope,
} from "./scope";
import { taskDependencies, tasks } from "./tables";

export type TaskDatabase = SqliteDatabase;

export type TaskTransaction = SqliteTransaction;

export interface SqliteTaskStoreOptions {
  readonly database: TaskDatabase;
  readonly maxParameters?: number;
  readonly onCommit?: (
    transaction: TaskTransaction,
    write: TaskStoreWrite,
    scope: string
  ) => Promise<void>;
  readonly scope: string;
}

const { position: _position, ...taskColumns } = getTableColumns(tasks);

type StoredTaskRow = Omit<typeof tasks.$inferSelect, "position">;

const dependencyColumns = {
  dependsOnId: taskDependencies.dependsOnId,
  taskId: taskDependencies.taskId,
};

const replaceTask = replacing(taskColumns);

const REENTRY =
  "SqliteTaskStore was called from inside its own transaction or onCommit hook; use the view passed to the transaction's work, or the transaction passed to onCommit, instead";

export async function getTask(
  database: TaskDatabase,
  id: TaskId,
  options: DepthOptions = {}
): Promise<TaskNode | null> {
  const depth = requireDepth(options.depth);
  if (!storableText(id)) {
    return null;
  }
  const read = async (source: Pick<TaskDatabase, "select">) => {
    const [row] = await source
      .select(taskColumns)
      .from(tasks)
      .where(eq(tasks.id, id));
    if (row === undefined) {
      return null;
    }
    const normalized = normalizeTask(hydrateTask(row));
    if (depth === 0) {
      return normalized;
    }
    const descendants = (
      await listScopedRows(source, eq(tasks.scope, normalized.scope), {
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

export function listTaskPage(
  database: TaskDatabase,
  query: TaskQuery,
  scope?: string
): Promise<Page<TaskNode, number>> {
  const condition = scope === undefined ? undefined : eq(tasks.scope, scope);
  return loadTaskPage(query, (filter) =>
    listScopedRows(database, condition, filter)
  );
}

async function listScopedRows(
  database: Pick<TaskDatabase, "select">,
  scope: SQL | undefined,
  query: TaskStoreListQuery
): Promise<readonly Task[]> {
  if (!isStorableListQuery(query)) {
    return [];
  }
  const rows = await database
    .select(taskColumns)
    .from(tasks)
    .where(
      and(
        scope,
        query.status === undefined ? undefined : eq(tasks.status, query.status),
        parentConditionOf(query.parentId),
        pathPrefixConditionOf(query.pathPrefix).condition
      )
    )
    .orderBy(tasks.scope, tasks.position);
  return rows.map(hydrateTask);
}

export class SqliteTaskStore implements TaskStore {
  readonly scope: string;
  readonly #database: TaskDatabase;
  readonly #maxParameters: number;
  readonly #onCommit: SqliteTaskStoreOptions["onCommit"];
  readonly #turns = new Turns(REENTRY);

  constructor(options: SqliteTaskStoreOptions) {
    assertScope(options.scope);
    this.#database = options.database;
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
    const field = unstorableField(owned);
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
        await this.#onCommit?.(transaction, owned, writeScope);
      })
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
              eq(tasks.scope, query.scope ?? this.scope),
              query
            )
          : this.#listByIds(transaction, query, query.ids)
      )
    );
  }

  async #listByIds(
    database: TaskTransaction,
    query: TaskStoreListQuery,
    ids: readonly TaskId[]
  ): Promise<readonly Task[]> {
    if (!isStorableListQuery(query)) {
      return [];
    }
    const statusCondition =
      query.status === undefined ? undefined : eq(tasks.status, query.status);
    const parentCondition = parentConditionOf(query.parentId);
    const pathFilter = pathPrefixConditionOf(query.pathPrefix);
    const validIds = [...new Set(ids)].filter(storableText);
    if (validIds.length === 0) {
      return [];
    }
    const scopeCondition =
      query.scope === undefined ? undefined : eq(tasks.scope, query.scope);
    const reservedParameters =
      (query.scope === undefined ? 0 : 1) +
      (query.status === undefined ? 0 : 1) +
      (query.parentId !== undefined && query.parentId !== null ? 1 : 0) +
      pathFilter.paramCount;
    const chunks = rowBatches(
      validIds,
      1,
      this.#maxParameters,
      reservedParameters
    );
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
        .orderBy(tasks.position);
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
        .orderBy(tasks.position);
      for (const { position, ...row } of rows) {
        found.push({ position, task: hydrateTask(row) });
      }
    }
    return found
      .sort((a, b) => a.position - b.position)
      .map((entry) => entry.task);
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
      this.#database.transaction((transaction) =>
        work(
          new SqliteTaskStore({
            database: transaction,
            maxParameters: this.#maxParameters,
            scope: this.scope,
            ...(this.#onCommit === undefined
              ? {}
              : { onCommit: this.#onCommit }),
          })
        )
      )
    );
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
          ? new TaskConflictError(`Task ${id} already exists`)
          : new TaskRevisionConflictError(id, expectedRev, actual)
    );
  }

  async #deleteTasks(
    transaction: TaskTransaction,
    ids: readonly TaskId[]
  ): Promise<void> {
    for (const batch of rowBatches(ids, 1, this.#maxParameters)) {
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
    const columns = Object.keys(getTableColumns(tasks)).length;
    const first = await this.#nextPosition(transaction, tasks, scope);
    const rows = records.map(({ depth: _depth, ...task }, index) => ({
      ...task,
      position: first + index,
    }));
    for (const batch of rowBatches(rows, columns, this.#maxParameters)) {
      await transaction.insert(tasks).values(batch).onConflictDoUpdate({
        set: replaceTask,
        target: tasks.id,
      });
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

function hydrateTask(row: StoredTaskRow): Task {
  return {
    ...row,
    depth: depthOfPath(row.path),
  };
}

const taskTextFields = textFields(taskColumns);
const dependencyTextFields = textFields(dependencyColumns);

function textFields(columns: Record<string, SQLiteColumn>): string[] {
  return Object.entries(columns)
    .filter(([, column]) => column.columnType === "SQLiteText")
    .map(([field]) => field);
}

function unstorableField(write: TaskStoreWrite): string | undefined {
  const puts = [
    ["putTasks", write.putTasks ?? [], taskTextFields],
    ["putDependencies", write.putDependencies ?? [], dependencyTextFields],
  ] as const;
  for (const [list, records, fields] of puts) {
    for (const [index, record] of records.entries()) {
      const values: Readonly<Record<string, unknown>> = record;
      const field = fields.find((name) => {
        const value = values[name];
        return typeof value === "string" && !storableText(value);
      });
      if (field !== undefined) {
        return `${list}[${index}].${field}`;
      }
    }
  }
}

function isStorableListQuery(query: TaskStoreListQuery): boolean {
  if (query.scope !== undefined && !storableText(query.scope)) {
    return false;
  }
  if (query.status !== undefined && !storableText(query.status)) {
    return false;
  }
  if (
    query.parentId !== undefined &&
    query.parentId !== null &&
    !storableText(query.parentId)
  ) {
    return false;
  }
  if (query.pathPrefix !== undefined && !storableText(query.pathPrefix)) {
    return false;
  }
  return true;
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

function nextPathPrefix(prefix: string): string | undefined {
  const last = prefix.charCodeAt(prefix.length - 1);
  if (last >= 0xff_ff) {
    return undefined;
  }
  return `${prefix.slice(0, -1)}${String.fromCharCode(last + 1)}`;
}

const MAX_EXPRESSION_DEPTH = 1000;
