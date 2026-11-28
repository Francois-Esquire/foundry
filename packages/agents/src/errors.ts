export class SessionRevisionError extends Error {
  readonly actualRevision: number | null;
  readonly expectedRevision: number | null;
  readonly sessionId: string;

  constructor(
    sessionId: string,
    expectedRevision: number | null,
    actualRevision: number | null
  ) {
    super(
      `Session "${sessionId}" revision conflict: expected ${String(expectedRevision)}, got ${String(actualRevision)}`
    );
    this.name = "SessionRevisionError";
    this.sessionId = sessionId;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}
