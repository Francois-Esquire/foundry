import { withAbort } from "@foundry/lib/abort";
import { InvalidWorkspaceInputError } from "./errors";

export function awaitWithSignal<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T> {
  return signal === undefined ? work : withAbort(work, signal);
}

export function isSignalAbort(
  error: unknown,
  signal: AbortSignal | undefined
): boolean {
  return signal?.aborted === true && error === signal.reason;
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error ||
      (typeof DOMException === "function" && error instanceof DOMException)) &&
    error.name === "AbortError"
  );
}

export function assertPositiveLimit(
  name: string,
  value: number | undefined
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new InvalidWorkspaceInputError(
      `${name} must be a positive safe integer`
    );
  }
  return value;
}
