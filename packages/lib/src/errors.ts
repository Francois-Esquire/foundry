import {
  DomainError,
  type DomainErrorOptions,
  type StandardErrorCode,
} from "@foundry/core/errors";

export function trySync<T>(operation: () => T): T | undefined {
  try {
    return operation();
  } catch {
    return undefined;
  }
}

export async function tryAsync<T>(
  operation: () => Promise<T>
): Promise<T | undefined> {
  try {
    return await operation();
  } catch {
    return undefined;
  }
}

export interface RevisionConflictErrorOptions extends DomainErrorOptions {
  readonly actualRevision?: number | null;
  readonly expectedRevision?: number | null;
}

export type DomainErrorConstructor<Code extends string> = new (
  code: Code,
  message: string,
  options?: DomainErrorOptions
) => DomainError<Code>;

export type CodedDomainErrorConstructor<Code extends string> = new (
  message: string,
  options?: DomainErrorOptions
) => DomainError<Code>;

export interface RevisionConflictErrorInstance<
  Code extends string = "revision_conflict",
> extends DomainError<Code> {
  readonly actualRevision?: number | null;
  readonly expectedRevision?: number | null;
}

export type RevisionConflictErrorConstructor<
  Code extends string = "revision_conflict",
> = new (
  message: string,
  options?: RevisionConflictErrorOptions
) => RevisionConflictErrorInstance<Code>;

export interface DomainErrors<Code extends string = StandardErrorCode> {
  readonly BaseError: DomainErrorConstructor<Code>;
  readonly ConflictError: CodedDomainErrorConstructor<Code & "conflict">;
  readonly NotFoundError: CodedDomainErrorConstructor<Code & "not_found">;
  readonly RevisionConflictError: RevisionConflictErrorConstructor<
    Code & "revision_conflict"
  >;
  readonly StateError: CodedDomainErrorConstructor<Code & "invalid_state">;
  readonly ValidationError: CodedDomainErrorConstructor<Code & "validation">;
}

function namedClass<T extends abstract new (...args: never[]) => unknown>(
  ctor: T,
  name: string
): T {
  Object.defineProperty(ctor, "name", {
    configurable: true,
    value: name,
  });
  return ctor;
}

export function defineDomainErrors<Code extends string = StandardErrorCode>(
  domain: string
): DomainErrors<Code> {
  const BaseError = namedClass(
    class extends DomainError<Code> {},
    `${domain}Error`
  );

  const NotFoundError = namedClass(
    class extends BaseError {
      constructor(message: string, options?: DomainErrorOptions) {
        super("not_found" as Code, message, options);
      }
    },
    `${domain}NotFoundError`
  ) as CodedDomainErrorConstructor<Code & "not_found">;

  const ConflictError = namedClass(
    class extends BaseError {
      constructor(message: string, options?: DomainErrorOptions) {
        super("conflict" as Code, message, options);
      }
    },
    `${domain}ConflictError`
  ) as CodedDomainErrorConstructor<Code & "conflict">;

  const RevisionConflictError = namedClass(
    class extends BaseError {
      readonly actualRevision?: number | null;
      readonly expectedRevision?: number | null;

      constructor(message: string, options?: RevisionConflictErrorOptions) {
        const details: Record<string, unknown> = {
          ...(options?.details ?? {}),
          ...(options?.expectedRevision === undefined
            ? {}
            : { expectedRevision: options.expectedRevision }),
          ...(options?.actualRevision === undefined
            ? {}
            : { actualRevision: options.actualRevision }),
        };
        super("revision_conflict" as Code, message, {
          ...(options?.cause === undefined ? {} : { cause: options.cause }),
          ...(Object.keys(details).length === 0 ? {} : { details }),
        });
        if (options?.expectedRevision !== undefined) {
          this.expectedRevision = options.expectedRevision;
        }
        if (options?.actualRevision !== undefined) {
          this.actualRevision = options.actualRevision;
        }
      }
    },
    `${domain}RevisionConflictError`
  ) as RevisionConflictErrorConstructor<Code & "revision_conflict">;

  const ValidationError = namedClass(
    class extends BaseError {
      constructor(message: string, options?: DomainErrorOptions) {
        super("validation" as Code, message, options);
      }
    },
    `${domain}ValidationError`
  ) as CodedDomainErrorConstructor<Code & "validation">;

  const StateError = namedClass(
    class extends BaseError {
      constructor(message: string, options?: DomainErrorOptions) {
        super("invalid_state" as Code, message, options);
      }
    },
    `${domain}StateError`
  ) as CodedDomainErrorConstructor<Code & "invalid_state">;

  return {
    BaseError,
    ConflictError,
    NotFoundError,
    RevisionConflictError,
    StateError,
    ValidationError,
  };
}
