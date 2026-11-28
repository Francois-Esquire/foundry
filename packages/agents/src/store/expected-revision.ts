interface ExpectedRevisionFault {
  readonly path: string;
  readonly reason: string;
}

interface ValidateExpectedRevisionOptions {
  readonly checkKey?: (key: string) => string | undefined;
  readonly onFault?: (fault: ExpectedRevisionFault) => never;
}

function defaultOnFault(fault: ExpectedRevisionFault): never {
  const prefix =
    fault.path.length === 0
      ? "expectedRevision"
      : `expectedRevision[${JSON.stringify(fault.path)}]`;
  throw new RangeError(`${prefix} ${fault.reason}`);
}

export function validateExpectedRevision(
  value: unknown,
  options: ValidateExpectedRevisionOptions = {}
): Readonly<Record<string, number | null>> {
  const onFault: (fault: ExpectedRevisionFault) => never =
    options.onFault ?? defaultOnFault;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return onFault({
      path: "",
      reason: "must be a record of session revisions",
    });
  }
  const out: Record<string, number | null> = Object.create(null) as Record<
    string,
    number | null
  >;
  for (const [sessionId, revision] of Object.entries(value)) {
    const keyReason = options.checkKey?.(sessionId);
    if (keyReason !== undefined) {
      return onFault({ path: sessionId, reason: keyReason });
    }
    if (
      revision !== null &&
      (typeof revision !== "number" ||
        !Number.isSafeInteger(revision) ||
        revision < 0 ||
        Object.is(revision, -0))
    ) {
      return onFault({
        path: sessionId,
        reason: "must be null or a non-negative safe integer",
      });
    }
    out[sessionId] = revision;
  }
  return out;
}
