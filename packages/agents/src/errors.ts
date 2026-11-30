import { DomainError, type DomainErrorOptions } from "@foundry/core/errors";

export const SESSION_ERROR_CODES = [
  "not_found",
  "conflict",
  "revision_conflict",
  "validation",
  "invalid_state",
] as const;

export type SessionErrorCode = (typeof SESSION_ERROR_CODES)[number];

export class SessionError extends DomainError<SessionErrorCode> {}

export class SessionNotFoundError extends SessionError {
  readonly sessionId: string;

  constructor(sessionId: string, options?: DomainErrorOptions) {
    super("not_found", `[sessions] unknown session: ${sessionId}`, {
      ...options,
      details: {
        ...(options?.details ?? {}),
        sessionId,
      },
    });
    this.sessionId = sessionId;
  }
}

export class MessageNotFoundError extends SessionError {
  readonly messageId: string;

  constructor(messageId: string, options?: DomainErrorOptions) {
    super("not_found", `[sessions] unknown message: ${messageId}`, {
      ...options,
      details: {
        ...(options?.details ?? {}),
        messageId,
      },
    });
    this.messageId = messageId;
  }
}

export class SessionConflictError extends SessionError {
  constructor(message: string, options?: DomainErrorOptions) {
    super("conflict", message, options);
  }
}

export class SessionRevisionError extends SessionError {
  readonly actualRevision: number | null;
  readonly expectedRevision: number | null;
  readonly sessionId: string;

  constructor(
    sessionId: string,
    expectedRevision: number | null,
    actualRevision: number | null,
    options?: DomainErrorOptions
  ) {
    super(
      "revision_conflict",
      `Session "${sessionId}" revision conflict: expected ${String(expectedRevision)}, got ${String(actualRevision)}`,
      {
        ...options,
        details: {
          ...(options?.details ?? {}),
          actualRevision,
          expectedRevision,
          sessionId,
        },
      }
    );
    this.sessionId = sessionId;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

export class SessionValidationError extends SessionError {
  constructor(message: string, options?: DomainErrorOptions) {
    super("validation", message, options);
  }
}
