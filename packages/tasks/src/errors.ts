import { DomainError, type DomainErrorOptions } from "@foundry/core/errors";
import type { Revision } from "@foundry/lib/revision";

export const TASK_ERROR_CODES = [
  "not_found",
  "conflict",
  "revision_conflict",
  "cycle",
  "invalid_status",
  "not_ready",
  "invalid_placement",
  "invalid_operation",
  "task_in_use",
] as const;

export type TaskErrorCode = (typeof TASK_ERROR_CODES)[number];

export class TaskError extends DomainError<TaskErrorCode> {
  constructor(
    code: TaskErrorCode,
    message: string,
    options?: DomainErrorOptions
  ) {
    super(
      code,
      message.startsWith("[tasks] ") ? message : `[tasks] ${message}`,
      options
    );
  }
}

export class TaskNotFoundError extends TaskError {
  readonly taskId: string;

  constructor(taskId: string, options?: DomainErrorOptions) {
    super("not_found", `Task ${taskId} not found`, {
      ...options,
      details: { ...options?.details, taskId },
    });
    this.taskId = taskId;
  }
}

export type TaskConflictKind = "dependency" | "id" | "id_exhausted" | "path";

export interface TaskConflictErrorOptions extends DomainErrorOptions {
  readonly conflict?: TaskConflictKind;
  readonly taskId?: string;
}

export class TaskConflictError extends TaskError {
  readonly conflict: TaskConflictKind | undefined;
  readonly taskId: string | undefined;

  constructor(message: string, options?: TaskConflictErrorOptions) {
    const details =
      options?.conflict === undefined && options?.taskId === undefined
        ? options?.details
        : {
            ...options.details,
            ...(options.conflict === undefined
              ? {}
              : { conflict: options.conflict }),
            ...(options.taskId === undefined ? {} : { taskId: options.taskId }),
          };
    super("conflict", message, {
      ...options,
      ...(details === undefined ? {} : { details }),
    });
    this.conflict = options?.conflict;
    this.taskId = options?.taskId;
  }
}

export class TaskRevisionConflictError extends TaskError {
  readonly actualRevision: Revision | null;
  readonly expectedRevision: Revision | null;
  readonly taskId: string;

  constructor(
    taskId: string,
    expectedRevision: Revision | null,
    actualRevision: Revision | null,
    options?: DomainErrorOptions
  ) {
    super(
      "revision_conflict",
      `Task ${taskId} is at revision ${actualRevision ?? "missing"}, expected ${expectedRevision ?? "absent"}`,
      {
        ...options,
        details: {
          ...options?.details,
          actualRevision,
          expectedRevision,
          taskId,
        },
      }
    );
    this.taskId = taskId;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}
