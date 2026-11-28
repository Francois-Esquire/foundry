import { DomainError, type DomainErrorOptions } from "@foundry/core/errors";
import type { Grant, GrantId, RestrictionId } from "./schema";

const AUTHORIZATION_ERROR_CODES = [
  "denied",
  "pending",
  "not_found",
  "invalid_state",
  "revision_conflict",
  "validation",
] as const;

export type AuthorizationErrorCode = (typeof AUTHORIZATION_ERROR_CODES)[number];

export class AuthorizationError extends DomainError<AuthorizationErrorCode> {}

export class AuthorizationDeniedError extends AuthorizationError {
  readonly reason: string;
  readonly restrictionId?: RestrictionId;

  constructor(
    reason: string,
    restrictionId?: RestrictionId,
    options?: DomainErrorOptions
  ) {
    super("denied", reason, {
      ...options,
      details: {
        ...(options?.details ?? {}),
        reason,
        ...(restrictionId === undefined ? {} : { restrictionId }),
      },
    });
    this.reason = reason;
    if (restrictionId !== undefined) {
      this.restrictionId = restrictionId;
    }
  }
}

export class AuthorizationPendingError extends AuthorizationError {
  readonly grant: Grant;

  constructor(grant: Grant, options?: DomainErrorOptions) {
    super("pending", `Authorization pending approval for grant ${grant.id}`, {
      ...options,
      details: {
        ...(options?.details ?? {}),
        grantId: grant.id,
      },
    });
    this.grant = grant;
  }
}

export class AuthorizationNotFoundError extends AuthorizationError {
  readonly resourceId: string;

  constructor(
    resourceKind: "grant" | "restriction",
    resourceId: string,
    options?: DomainErrorOptions
  ) {
    super("not_found", `${resourceKind} ${resourceId} was not found`, {
      ...options,
      details: {
        ...(options?.details ?? {}),
        resourceId,
        resourceKind,
      },
    });
    this.resourceId = resourceId;
  }
}

export class AuthorizationStateError extends AuthorizationError {
  constructor(message: string, options?: DomainErrorOptions) {
    super("invalid_state", message, options);
  }
}

export class AuthorizationRevisionError extends AuthorizationError {
  readonly grantId: GrantId;
  readonly expectedRevision: number;
  readonly actualRevision: number | null;

  constructor(
    grantId: GrantId,
    expectedRevision: number,
    actualRevision: number | null,
    options?: DomainErrorOptions
  ) {
    super(
      "revision_conflict",
      actualRevision === null
        ? `Grant ${grantId} revision conflict: expected ${expectedRevision}, grant not found`
        : `Grant ${grantId} revision conflict: expected ${expectedRevision}, got ${actualRevision}`,
      {
        ...options,
        details: {
          ...(options?.details ?? {}),
          actualRevision,
          expectedRevision,
          grantId,
        },
      }
    );
    this.grantId = grantId;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

export class AuthorizationValidationError extends AuthorizationError {
  constructor(message: string, options?: DomainErrorOptions) {
    super("validation", message, options);
  }
}
