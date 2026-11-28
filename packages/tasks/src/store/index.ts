import type {
  Task,
  TaskDependency,
  TaskId,
  TaskStatus,
  TaskStoreWrite,
} from "../schema";

export type { TaskSnapshot, TaskStoreWrite } from "../schema";

export interface TaskStoreListQuery {
  readonly ids?: readonly TaskId[];
  readonly parentId?: TaskId | null;
  readonly pathPrefix?: string;
  readonly status?: TaskStatus;
}

export interface TaskStore {
  children: (parentId: TaskId) => Promise<readonly Task[]>;
  commit: (write: TaskStoreWrite) => Promise<void>;
  dependenciesOf: (
    ids: readonly TaskId[]
  ) => Promise<readonly TaskDependency[]>;
  get: (id: TaskId) => Promise<Task | null>;
  list: (query?: TaskStoreListQuery) => Promise<readonly Task[]>;
  listDependencies: () => Promise<readonly TaskDependency[]>;
  transaction?: <T>(work: (view: TaskStore) => Promise<T>) => Promise<T>;
}
