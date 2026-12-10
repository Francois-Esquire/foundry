export class RunNotFoundError extends Error {
  override readonly name = "RunNotFoundError";
  readonly code = "not_found" as const;
}
