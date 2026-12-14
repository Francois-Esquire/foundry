import type { MetadataQuery } from "../queries";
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
  readonly metadata?: MetadataQuery;
  readonly parentId?: TaskId | null;
  readonly pathPrefix?: string;
  readonly scope?: string;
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
  listDependencies: (scope?: string) => Promise<readonly TaskDependency[]>;
  readonly scope?: string;
  transaction?: <T>(work: (view: TaskStore) => Promise<T>) => Promise<T>;
}
