import {
  EVENTS,
  type EventRecorder,
  MemoryEvents,
} from "@foundry/events/binding";
import { ownedWrite } from "@foundry/lib/plain-json";
import { checkExpectedRevisions } from "@foundry/lib/revision";
import { Turns } from "@foundry/lib/turns";
import { TaskConflictError, TaskRevisionConflictError } from "../errors";
import { hasMetadata } from "../queries";
import type { Task, TaskDependency, TaskId, TaskStoreWrite } from "../schema";
import { DEFAULT_TASK_SCOPE, edgeKey } from "../schema";
import type { TaskStore, TaskStoreListQuery } from "./index";
import { edgeBelongsToScope, resolveWriteScope } from "./scope";

const REENTRY =
  "MemoryTaskStore was called from inside its own transaction; use the view passed to the transaction's work instead";

const CHANNEL_SCOPED = Symbol("channelScoped");
const COMMIT_SCOPED = Symbol("commitScoped");
const DEPENDENCIES_OF_SCOPED = Symbol("dependenciesOfScoped");

export interface ScopedTaskStoreOptions {
  readonly events?: EventRecorder;
  readonly onCommit?: (write: TaskStoreWrite, scope: string) => void;
}

function scopedEdgeKey(scope: string, edge: TaskDependency): string {
  return `${scope.length}:${scope}:${edgeKey(edge)}`;
}

function scopePathKey(scope: string, path: string): string {
  return `${scope.length}:${scope}:${path}`;
}

interface StoredEdge {
  readonly edge: TaskDependency;
  readonly scope: string;
}

export function scopedTaskStore(
  store: MemoryTaskStore,
  scope: string,
  options: ScopedTaskStoreOptions = {}
): TaskStore &
  Required<Pick<TaskStore, "transaction">> &
  Pick<MemoryTaskStore, typeof EVENTS> {
  if (scope.length === 0) {
    throw new RangeError("scope must not be empty");
  }
  if (options.events) {
    store[CHANNEL_SCOPED](scope).bind(options.events);
  }
  return {
    get [EVENTS]() {
      return store[CHANNEL_SCOPED](scope);
    },
    children: (parentId) => store.children(parentId),
    commit: (write) => store[COMMIT_SCOPED](write, scope, options.onCommit),
    dependenciesOf: (ids) => store[DEPENDENCIES_OF_SCOPED](ids, scope),
    get: (id) => store.get(id),
    list: (query = {}) =>
      store.list(
        query.ids === undefined && query.scope === undefined
          ? { ...query, scope }
          : query
      ),
    listDependencies: (targetScope = scope) =>
      store.listDependencies(targetScope),
    scope,
    transaction: (work) =>
      store.transaction((view) => work(scopedTaskStore(view, scope, options))),
  };
}

export class MemoryTaskStore implements TaskStore {
  readonly #events = new MemoryEvents("tasks");
  get [EVENTS]() {
    return this.#events.channel;
  }

  [CHANNEL_SCOPED](scope: string) {
    return this.#events.forScope(scope);
  }

  readonly scope = DEFAULT_TASK_SCOPE;
  private readonly tasks = new Map<TaskId, Task>();
  private readonly taskByScopePath = new Map<string, TaskId>();
  private readonly dependencies = new Map<string, StoredEdge>();
  private readonly turns = new Turns(REENTRY);

  commit(write: TaskStoreWrite): Promise<void> {
    return this[COMMIT_SCOPED](write, this.scope);
  }

  [COMMIT_SCOPED](
    write: TaskStoreWrite,
    defaultScope: string,
    onCommit?: (write: TaskStoreWrite, scope: string) => void
  ): Promise<void> {
    let owned: TaskStoreWrite;
    try {
      owned = ownedWrite(write);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.turns
      .run(() => this.apply(owned, defaultScope, onCommit))
      .then((commit) => commit());
  }

  transaction<T>(work: (view: MemoryTaskStore) => Promise<T>): Promise<T> {
    return this.turns
      .run(async () => {
        const draft = this.draft();
        const result = await work(draft);
        this.adopt(draft);
        return { draft, result };
      })
      .then(({ draft, result }) => {
        draft.#events.apply();
        return result;
      });
  }

  get(id: TaskId): Promise<Task | null> {
    return this.turns.run(() => {
      const task = this.tasks.get(id);
      return Promise.resolve(task ? structuredClone(task) : null);
    });
  }

  list(query: TaskStoreListQuery = {}): Promise<readonly Task[]> {
    return this.turns.run(() => {
      if (query.ids !== undefined && query.ids.length === 0) {
        return Promise.resolve([]);
      }
      const idSet = query.ids === undefined ? undefined : new Set(query.ids);
      const targetScope =
        query.ids === undefined ? (query.scope ?? this.scope) : query.scope;
      const filtered = [...this.tasks.values()].filter(
        (task) =>
          (targetScope === undefined || task.scope === targetScope) &&
          (idSet === undefined || idSet.has(task.id)) &&
          (query.status === undefined || task.status === query.status) &&
          (query.parentId === undefined || task.parentId === query.parentId) &&
          (query.pathPrefix === undefined ||
            task.path.startsWith(query.pathPrefix)) &&
          hasMetadata(task, query.metadata)
      );
      return Promise.resolve(filtered.map((task) => structuredClone(task)));
    });
  }

  children(parentId: TaskId): Promise<readonly Task[]> {
    return this.turns.run(() =>
      Promise.resolve(
        [...this.tasks.values()]
          .filter((task) => task.parentId === parentId)
          .map((task) => structuredClone(task))
      )
    );
  }

  dependenciesOf(ids: readonly TaskId[]): Promise<readonly TaskDependency[]> {
    return this[DEPENDENCIES_OF_SCOPED](ids, this.scope);
  }

  [DEPENDENCIES_OF_SCOPED](
    ids: readonly TaskId[],
    defaultScope: string
  ): Promise<readonly TaskDependency[]> {
    return this.turns.run(() => {
      if (ids.length === 0) {
        return Promise.resolve([]);
      }
      const wanted = new Set(ids);
      const seen = new Set<string>();
      const edges: TaskDependency[] = [];
      for (const { edge, scope } of this.dependencies.values()) {
        if (
          !(
            (wanted.has(edge.taskId) || wanted.has(edge.dependsOnId)) &&
            edgeBelongsToScope(
              scope,
              this.tasks.get(edge.taskId)?.scope,
              this.tasks.get(edge.dependsOnId)?.scope,
              defaultScope
            )
          )
        ) {
          continue;
        }
        const key = edgeKey(edge);
        if (!seen.has(key)) {
          seen.add(key);
          edges.push({ ...edge });
        }
      }
      return Promise.resolve(edges);
    });
  }

  listDependencies(
    scope: string = this.scope
  ): Promise<readonly TaskDependency[]> {
    return this.turns.run(() =>
      Promise.resolve(
        [...this.dependencies.values()]
          .filter((entry) => entry.scope === scope)
          .map(({ edge }) => ({ ...edge }))
      )
    );
  }

  private draft(): MemoryTaskStore {
    const draft = new MemoryTaskStore();
    draft.#events.inherit(this.#events);
    replaceEntries(draft.tasks, this.tasks);
    replaceEntries(draft.taskByScopePath, this.taskByScopePath);
    replaceEntries(draft.dependencies, this.dependencies);
    return draft;
  }

  private adopt(draft: MemoryTaskStore): void {
    replaceEntries(this.tasks, draft.tasks);
    replaceEntries(this.taskByScopePath, draft.taskByScopePath);
    replaceEntries(this.dependencies, draft.dependencies);
  }

  private apply(
    write: TaskStoreWrite,
    defaultScope: string,
    onCommit?: (write: TaskStoreWrite, scope: string) => void
  ): () => void {
    checkExpectedRevisions(
      write.expectedRevisions,
      (id) => this.tasks.get(id)?.revision,
      ({ actual, expected, id }) =>
        expected === null
          ? new TaskConflictError(`Task ${id} already exists`, {
              conflict: "id",
              taskId: id,
            })
          : new TaskRevisionConflictError(id, expected, actual)
    );
    const writeScope = resolveWriteScope(
      write,
      (id) => this.tasks.get(id)?.scope,
      defaultScope
    );
    const deleted = new Set(write.deleteTasks ?? []);
    const finalPuts = this.validateUniqueScopePaths(
      write.putTasks ?? [],
      deleted
    );
    const commit = this.#events.stage(write.events, writeScope);
    onCommit?.(write, writeScope);
    for (const id of deleted) {
      const existing = this.tasks.get(id);
      if (existing !== undefined) {
        this.taskByScopePath.delete(
          scopePathKey(existing.scope, existing.path)
        );
        this.tasks.delete(id);
      }
    }
    for (const edge of write.deleteDependencies ?? []) {
      this.dependencies.delete(scopedEdgeKey(writeScope, edge));
    }
    for (const id of finalPuts.keys()) {
      const previous = this.tasks.get(id);
      if (previous !== undefined) {
        this.taskByScopePath.delete(
          scopePathKey(previous.scope, previous.path)
        );
      }
    }
    for (const task of finalPuts.values()) {
      this.tasks.set(task.id, task);
      this.taskByScopePath.set(scopePathKey(task.scope, task.path), task.id);
    }
    for (const edge of write.putDependencies ?? []) {
      this.dependencies.set(scopedEdgeKey(writeScope, edge), {
        edge,
        scope: writeScope,
      });
    }
    return commit;
  }

  private validateUniqueScopePaths(
    puts: readonly Task[],
    deleted: ReadonlySet<TaskId>
  ): Map<TaskId, Task> {
    const finalPuts = new Map<TaskId, Task>();
    for (const task of puts) {
      finalPuts.set(task.id, task);
    }
    const seenInWrite = new Set<string>();
    for (const task of finalPuts.values()) {
      const key = scopePathKey(task.scope, task.path);
      if (seenInWrite.has(key)) {
        throw new TaskConflictError(
          `Task path ${task.path} already exists in scope ${task.scope}`,
          { conflict: "path", details: { path: task.path, scope: task.scope } }
        );
      }
      seenInWrite.add(key);
      const occupant = this.taskByScopePath.get(key);
      if (
        occupant !== undefined &&
        !deleted.has(occupant) &&
        !finalPuts.has(occupant)
      ) {
        throw new TaskConflictError(
          `Task path ${task.path} already exists in scope ${task.scope}`,
          { conflict: "path", details: { path: task.path, scope: task.scope } }
        );
      }
    }
    return finalPuts;
  }
}

function replaceEntries<K, V>(target: Map<K, V>, source: ReadonlyMap<K, V>) {
  const entries = [...source];
  target.clear();
  for (const [key, value] of entries) {
    target.set(key, value);
  }
}
