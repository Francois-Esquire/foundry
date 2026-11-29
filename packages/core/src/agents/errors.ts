const SESSION_EXPIRED_ERROR = Symbol.for("@foundry/session-expired-error");

export class SessionExpiredError extends Error {
  readonly code = "SESSION_EXPIRED" as const;
  readonly nativeSessionId?: string;
  readonly [SESSION_EXPIRED_ERROR] = true;

  constructor(
    nativeSessionId?: string,
    message?: string,
    options?: ErrorOptions
  ) {
    super(
      message ??
        (nativeSessionId
          ? `Remote session "${nativeSessionId}" expired.`
          : "Remote session expired."),
      options
    );
    this.name = "SessionExpiredError";
    if (nativeSessionId !== undefined) {
      this.nativeSessionId = nativeSessionId;
    }
  }

  static is(error: unknown): error is SessionExpiredError {
    return (
      error instanceof SessionExpiredError ||
      (error instanceof Error &&
        (error as unknown as Record<PropertyKey, unknown>)[
          SESSION_EXPIRED_ERROR
        ] === true)
    );
  }
}
