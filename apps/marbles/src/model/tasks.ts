import type { Page } from "@foundry/core/pagination";
import type { Revision } from "@foundry/lib/revision";
import type {
  CreateTaskInput,
  ReadyQuery,
  Task,
  TaskErrorCode,
  TaskNode,
  TaskQuery,
  TaskRelations,
  TaskUpdateEntry,
} from "@foundry/tasks";

interface TaskCommandInputs {
  readonly create: { readonly tasks: readonly CreateTaskInput[] };
  readonly dependencies: { readonly id: string };
  readonly get: { readonly depth?: number; readonly id: string };
  readonly inspect: { readonly depth?: number; readonly id: string };
  readonly list: { readonly query: TaskQuery };
  readonly ready: { readonly query: ReadyQuery };
  readonly remove: {
    readonly expectedRevision?: Revision;
    readonly id: string;
  };
  readonly update: { readonly updates: readonly TaskUpdateEntry[] };
}

interface TaskCommandResults {
  readonly create: readonly Task[];
  readonly dependencies: TaskRelations;
  readonly get: TaskNode;
  readonly inspect: TaskNode & TaskRelations;
  readonly list: Page<TaskNode, number>;
  readonly ready: Page<Task, number>;
  readonly remove: { readonly id: string };
  readonly update: readonly Task[];
}

export type TaskCommandKind = keyof TaskCommandInputs;

export type TaskCommand<K extends TaskCommandKind = TaskCommandKind> = {
  readonly [P in K]: { readonly kind: P } & TaskCommandInputs[P];
}[K];

export type TaskCommandResult<K extends TaskCommandKind = TaskCommandKind> =
  TaskCommandResults[K];

export interface TaskRefusal {
  readonly code: TaskErrorCode;
  readonly message: string;
}

export type TaskOutcome<K extends TaskCommandKind = TaskCommandKind> =
  | { readonly result: TaskCommandResult<K> }
  | { readonly refusal: TaskRefusal };
