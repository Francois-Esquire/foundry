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

export class TaskConflictError extends TaskError {
  constructor(message: string, options?: DomainErrorOptions) {
    super("conflict", message, options);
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
