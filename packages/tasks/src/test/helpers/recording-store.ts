import type { TaskEvent } from "@foundry/tasks";
import type { TaskStore, TaskStoreWrite } from "@foundry/tasks/store";
import { MemoryTaskStore } from "@foundry/tasks/store/memory";

export class RecordingStore implements TaskStore {
  readonly writes: TaskStoreWrite[] = [];
  readonly #inner = new MemoryTaskStore();

  get scope(): string {
    return this.#inner.scope;
  }

  children(parentId: Parameters<TaskStore["children"]>[0]) {
    return this.#inner.children(parentId);
  }

  commit(write: TaskStoreWrite): Promise<void> {
    return this.#recorded(this.#inner, write);
  }

  dependenciesOf(ids: Parameters<TaskStore["dependenciesOf"]>[0]) {
    return this.#inner.dependenciesOf(ids);
  }

  get(id: Parameters<TaskStore["get"]>[0]) {
    return this.#inner.get(id);
  }

  list(query?: Parameters<TaskStore["list"]>[0]) {
    return this.#inner.list(query);
  }

  listDependencies(scope?: string) {
    return this.#inner.listDependencies(scope);
  }

  transaction<T>(work: (view: TaskStore) => Promise<T>): Promise<T> {
    return this.#inner.transaction((view) =>
      work({
        children: (parentId) => view.children(parentId),
        commit: (write) => this.#recorded(view, write),
        dependenciesOf: (ids) => view.dependenciesOf(ids),
        get: (id) => view.get(id),
        list: (query) => view.list(query),
        listDependencies: (scope) => view.listDependencies(scope),
        scope: view.scope,
      })
    );
  }

  events(): TaskEvent[] {
    return this.writes.flatMap((write) => write.events ?? []);
  }

  #recorded(store: TaskStore, write: TaskStoreWrite): Promise<void> {
    this.writes.push(structuredClone(write));
    return store.commit(write);
  }
}
