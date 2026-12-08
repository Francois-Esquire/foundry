const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export function throwFailures(
  failures: readonly unknown[],
  message?: string
): void {
  if (failures.length === 1) {
    throw failures[0];
  }
  if (failures.length > 1) {
    const details = [...new Set(failures.map(messageOf))].join("; ");
    throw new AggregateError(
      failures,
      message === undefined ? details : `${message}: ${details}`
    );
  }
}

export function rejectionsOf(
  outcomes: readonly PromiseSettledResult<unknown>[]
): unknown[] {
  return outcomes.flatMap((outcome) =>
    outcome.status === "rejected" ? [outcome.reason] : []
  );
}
