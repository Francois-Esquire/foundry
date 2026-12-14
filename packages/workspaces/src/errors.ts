import { DomainError, type DomainErrorOptions } from "@foundry/core/errors";
import type { WorkspaceSourceIssue } from "./source-adapter";

export const WORKSPACE_ERROR_CODES = [
  "not_found",
  "conflict",
  "revision_conflict",
  "validation",
  "invalid_state",
  "source_unavailable",
  "persistence",
  "unsupported",
] as const;

export type WorkspaceErrorCode = (typeof WORKSPACE_ERROR_CODES)[number];

export function errorCode(error: unknown): string {
  const code: unknown = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string") {
    return code;
  }
  return error instanceof Error ? error.name : "unknown";
}

export class WorkspaceError extends DomainError<WorkspaceErrorCode> {}

export class InvalidWorkspaceInputError extends WorkspaceError {
  constructor(message: string, options?: DomainErrorOptions) {
    super("validation", message, options);
  }
}

export class WorkspaceNotFoundError extends WorkspaceError {
  readonly workspaceId: string;

  constructor(workspaceId: string, options?: DomainErrorOptions) {
    super("not_found", `Workspace not found: ${workspaceId}`, {
      ...options,
      details: {
        ...(options?.details ?? {}),
        workspaceId,
      },
    });
    this.workspaceId = workspaceId;
  }
}

export class WorkspaceFileNotFoundError extends WorkspaceError {
  readonly fileId: string;
  readonly workspaceId: string;

  constructor(
    workspaceId: string,
    fileId: string,
    options?: DomainErrorOptions
  ) {
    super(
      "not_found",
      `File ${fileId} does not belong to Workspace ${workspaceId}`,
      {
        ...options,
        details: {
          ...(options?.details ?? {}),
          fileId,
          workspaceId,
        },
      }
    );
    this.workspaceId = workspaceId;
    this.fileId = fileId;
  }
}

export class WorkspaceSourceUnavailableError extends WorkspaceError {
  readonly issue: WorkspaceSourceIssue;

  constructor(
    message: string,
    options?: DomainErrorOptions & { readonly issue?: WorkspaceSourceIssue }
  ) {
    const issue = options?.issue ?? "scan-failed";
    super("source_unavailable", message, {
      ...options,
      details: {
        ...(options?.details ?? {}),
        issue,
      },
    });
    this.issue = issue;
  }
}

export function isPermissionError(cause: unknown): boolean {
  const code = errorCode(cause);
  return code === "EACCES" || code === "EPERM";
}

export function sourceIssueFor(cause: unknown): WorkspaceSourceIssue {
  return isPermissionError(cause) ? "unreadable" : "scan-failed";
}

export function rootIssueFor(cause: unknown): WorkspaceSourceIssue {
  const code = errorCode(cause);
  return code === "ENOENT" || code === "ENOTDIR"
    ? "unavailable"
    : sourceIssueFor(cause);
}

export class WorkspacePersistenceError extends WorkspaceError {
  constructor(message: string, options?: DomainErrorOptions) {
    super("persistence", message, options);
  }
}

export class WorkspaceConflictError extends WorkspaceError {
  readonly workspaceId: string;

  constructor(
    workspaceId: string,
    reason = "Workspace changed before commit",
    options?: DomainErrorOptions
  ) {
    super("conflict", `${reason}: ${workspaceId}`, {
      ...options,
      details: {
        ...(options?.details ?? {}),
        workspaceId,
      },
    });
    this.workspaceId = workspaceId;
  }
}

export class WorkspaceSourceUnsupportedError extends WorkspaceError {
  constructor(
    source: string,
    operation?: string,
    options?: DomainErrorOptions
  ) {
    super(
      "unsupported",
      operation
        ? `Workspace source "${source}" does not support ${operation}`
        : `No registered Workspace extension claims the source "${source}"`,
      {
        ...options,
        details: {
          ...(options?.details ?? {}),
          ...(operation === undefined ? {} : { operation }),
          source,
        },
      }
    );
  }
}
