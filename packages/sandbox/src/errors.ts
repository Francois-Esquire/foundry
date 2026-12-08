import { DomainError, type DomainErrorOptions } from "@foundry/core/errors";

export type SandboxErrorCode =
  | "cancelled"
  | "conflict"
  | "invalid_contract"
  | "invalid_transition"
  | "not_found"
  | "provider_failed"
  | "unsupported";

export type SandboxErrorOptions = DomainErrorOptions;

export class SandboxError extends DomainError<SandboxErrorCode> {}

export class SandboxNotFoundError extends SandboxError {
  constructor(message: string, options?: SandboxErrorOptions) {
    super("not_found", message, options);
  }
}

export class SandboxConflictError extends SandboxError {
  constructor(message: string, options?: SandboxErrorOptions) {
    super("conflict", message, options);
  }
}

export function isProviderFailure(error: unknown): error is SandboxError {
  return error instanceof SandboxError && error.code === "provider_failed";
}
