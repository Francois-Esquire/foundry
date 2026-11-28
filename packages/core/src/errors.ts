export const STANDARD_ERROR_CODES = [
  "not_found",
  "conflict",
  "revision_conflict",
  "validation",
  "invalid_state",
] as const;

export type StandardErrorCode = (typeof STANDARD_ERROR_CODES)[number];

export type ErrorDetails = Readonly<Record<string, unknown>>;

export interface DomainErrorOptions {
  readonly cause?: unknown;
  readonly details?: ErrorDetails;
}

export interface SerializedDomainError<Code extends string = string> {
  readonly code: Code;
  readonly details?: ErrorDetails;
  readonly message: string;
  readonly name: string;
}

export class DomainError<Code extends string = string> extends Error {
  readonly code: Code;
  readonly details?: ErrorDetails;

  constructor(code: Code, message: string, options?: DomainErrorOptions) {
    super(
      message,
      options?.cause === undefined ? undefined : { cause: options.cause }
    );
    this.name = new.target.name;
    this.code = code;
    if (options?.details !== undefined) {
      this.details = options.details;
    }
  }

  toJSON(): SerializedDomainError<Code> {
    return {
      code: this.code,
      message: this.message,
      name: this.name,
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}

export function isDomainError(error: unknown): error is DomainError {
  return error instanceof DomainError;
}

export function hasErrorCode<Code extends string>(
  error: unknown,
  code: Code
): error is DomainError<Code> {
  return isDomainError(error) && error.code === code;
}
