export type Revision = number;

export const INITIAL_REVISION: Revision = 1;

export interface RevisionConflictInfo {
  readonly actual: Revision | null;
  readonly expected: Revision | null;
}

export interface KeyedRevisionConflictInfo<Id extends string = string>
  extends RevisionConflictInfo {
  readonly id: Id;
}

export interface ExpectedRevisionEntry<Id extends string = string> {
  readonly id: Id;
  readonly revision: Revision | null;
}

export function isRevision(value: unknown): value is Revision {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    !Object.is(value, -0)
  );
}

export function assertRevision(value: unknown, label = "revision"): Revision {
  if (!isRevision(value)) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

export function nextRevision(current?: Revision | null): Revision {
  if (current === undefined || current === null) {
    return INITIAL_REVISION;
  }
  return assertRevision(current) + 1;
}

export function assertExpectedRevision<E = Error>(
  actual: Revision | null | undefined,
  expected: Revision | null | undefined,
  onConflict: (info: RevisionConflictInfo) => E
): void {
  if (expected === undefined) {
    return;
  }
  if (expected !== null) {
    assertRevision(expected, "expectedRevision");
  }
  const normalizedActual = actual ?? null;
  if (normalizedActual !== expected) {
    throw onConflict({ actual: normalizedActual, expected });
  }
}

export function checkExpectedRevisions<Id extends string, E = Error>(
  expected:
    | Readonly<Record<Id, Revision | null>>
    | readonly ExpectedRevisionEntry<Id>[]
    | undefined,
  readActual: (id: NoInfer<Id>) => Revision | null | undefined,
  onConflict: (info: KeyedRevisionConflictInfo<NoInfer<Id>>) => E
): void {
  if (expected === undefined) {
    return;
  }
  if (Array.isArray(expected)) {
    for (const entry of expected) {
      assertExpectedRevision(readActual(entry.id), entry.revision, (info) =>
        onConflict({ ...info, id: entry.id })
      );
    }
    return;
  }
  for (const [id, expectedRevision] of Object.entries(expected) as [
    Id,
    Revision | null | undefined,
  ][]) {
    if (expectedRevision === undefined) {
      continue;
    }
    assertExpectedRevision(readActual(id), expectedRevision, (info) =>
      onConflict({ ...info, id })
    );
  }
}
