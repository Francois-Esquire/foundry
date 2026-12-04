import { ownedWrite } from "@foundry/lib/plain-json";
import { checkExpectedRevisions } from "@foundry/lib/revision";
import { Turns } from "@foundry/lib/turns";
import { TaskConflictError, TaskRevisionConflictError } from "../errors";
import type { Task, TaskDependency, TaskId, TaskStoreWrite } from "../schema";
import { DEFAULT_TASK_SCOPE, edgeKey } from "../schema";
import type { TaskStore, TaskStoreListQuery } from "./index";

const REENTRY =
  "MemoryTaskStore was called from inside its own transaction; use the view passed to the transaction's work instead";

const SHARED_STATE = Symbol("memory-task-store-state");

export interface MemoryTaskStoreOptions {
  readonly scope?: string;
}

interface StoredEdge {
  readonly edge: TaskDependency;
  readonly scope: string;
}

interface MemoryTaskState {
  readonly dependencies: Map<string, StoredEdge>;
  readonly tasks: Map<TaskId, Task>;
  readonly turns: Turns;
}

function validScope(scope: string | undefined): string {
  const resolved = scope ?? DEFAULT_TASK_SCOPE;
  if (resolved.length === 0) {
    throw new RangeError("scope must not be empty");
  }
  return resolved;
}

export class MemoryTaskStore implements TaskStore {
  readonly scope: string;
  private readonly tasks: Map<TaskId, Task>;
  private readonly dependencies: Map<string, StoredEdge>;
  private readonly turns: Turns;

  constructor(options: MemoryTaskStoreOptions = {}) {
    const shared = (
      options as MemoryTaskStoreOptions & {
        readonly [SHARED_STATE]?: MemoryTaskState;
      }
    )[SHARED_STATE];
    this.scope = validScope(options.scope);
    this.tasks = shared?.tasks ?? new Map<TaskId, Task>();
    this.dependencies = shared?.dependencies ?? new Map<string, StoredEdge>();
    this.turns = shared?.turns ?? new Turns(REENTRY);
  }

  forScope(scope: string): MemoryTaskStore {
    const shared: MemoryTaskState = {
      dependencies: this.dependencies,
      tasks: this.tasks,
      turns: this.turns,
    };
    return new MemoryTaskStore({
      [SHARED_STATE]: shared,
      scope: validScope(scope),
    } as MemoryTaskStoreOptions);
  }

  commit(write: TaskStoreWrite): Promise<void> {
    let owned: TaskStoreWrite;
    try {
      owned = ownedWrite(write);
    } catch (error) {
      return Promise.reject(error);
    }
    return this.turns.run(() => {
      this.apply(owned);
      return Promise.resolve();
    });
  }

  transaction<T>(work: (view: TaskStore) => Promise<T>): Promise<T> {
    return this.turns.run(async () => {
      const draft = this.draft();
      const result = await work(draft);
      this.adopt(draft);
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
            task.path.startsWith(query.pathPrefix))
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
    return this.turns.run(() => {
      if (ids.length === 0) {
        return Promise.resolve([]);
      }
      const wanted = new Set(ids);
      return Promise.resolve(
        [...this.dependencies.values()]
          .filter(
            ({ edge }) =>
              wanted.has(edge.taskId) || wanted.has(edge.dependsOnId)
          )
          .map(({ edge }) => ({ ...edge }))
      );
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
    const draft = new MemoryTaskStore({ scope: this.scope });
    replaceEntries(draft.tasks, this.tasks);
    replaceEntries(draft.dependencies, this.dependencies);
    return draft;
  }

  private adopt(draft: MemoryTaskStore): void {
    replaceEntries(this.tasks, draft.tasks);
    replaceEntries(this.dependencies, draft.dependencies);
  }

  private checkPutScopes(write: TaskStoreWrite): void {
    const deleted = new Set(write.deleteTasks ?? []);
    const incoming = new Map<TaskId, string>();
    for (const task of write.putTasks ?? []) {
      const taskScope = validScope(task.scope ?? this.scope);
      const conflict =
        incoming.get(task.id) ??
        (deleted.has(task.id) ? undefined : this.tasks.get(task.id)?.scope);
      if (conflict !== undefined && conflict !== taskScope) {
        throw new TaskConflictError(`Task ${task.id} already exists`);
      }
      incoming.set(task.id, taskScope);
    }
  }

  private apply(write: TaskStoreWrite): void {
    checkExpectedRevisions(
      write.expectedRevisions,
      (id) => this.tasks.get(id)?.revision,
      ({ actual, expected, id }) =>
        expected === null
          ? new TaskConflictError(`Task ${id} already exists`)
          : new TaskRevisionConflictError(id, expected, actual)
    );
    this.checkPutScopes(write);
    for (const id of write.deleteTasks ?? []) {
      this.tasks.delete(id);
    }
    for (const edge of write.deleteDependencies ?? []) {
      this.dependencies.delete(edgeKey(edge));
    }
    for (const task of write.putTasks ?? []) {
      const stored =
        task.scope === undefined ? { ...task, scope: this.scope } : task;
      this.tasks.set(stored.id, stored);
    }
    for (const edge of write.putDependencies ?? []) {
      const edgeScope = this.tasks.get(edge.taskId)?.scope ?? this.scope;
      this.dependencies.set(edgeKey(edge), { edge, scope: edgeScope });
    }
  }
}

function replaceEntries<K, V>(target: Map<K, V>, source: ReadonlyMap<K, V>) {
  const entries = [...source];
  target.clear();
  for (const [key, value] of entries) {
    target.set(key, value);
  }
}
