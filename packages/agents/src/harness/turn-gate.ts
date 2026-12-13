export interface TurnLeaseHandle {
  readonly expiresAt?: number;
  release(): Promise<void>;
  renew?(): Promise<void>;
}

export interface TurnLease {
  acquire(options: {
    readonly sessionId: string;
    readonly signal?: AbortSignal;
  }): Promise<TurnLeaseHandle>;
}

export interface TurnLeaseScope {
  acquire(sessionId: string, signal: AbortSignal): Promise<void>;
  assertActive(): void;
  release(): Promise<void>;
}

const DEFAULT_LEASE_RENEWAL_MS = 15_000;

export function createTurnLeaseScope(
  turnLease: TurnLease | undefined,
  clock: () => number,
  onLost?: (error: Error) => void
): TurnLeaseScope {
  let handle: TurnLeaseHandle | undefined;
  let released = false;
  let lostError: Error | undefined;
  let stopRenewal: (() => void) | undefined;

  const markLost = (error: Error) => {
    if (released || lostError !== undefined) {
      return;
    }
    lostError = error;
    stopRenewal?.();
    stopRenewal = undefined;
    onLost?.(error);
  };

  return {
    async acquire(sessionId, signal) {
      if (turnLease === undefined) {
        return;
      }
      signal.throwIfAborted();
      if (released) {
        throw new Error("Turn lease scope was released before acquisition.");
      }
      const acquired = await turnLease.acquire({ sessionId, signal });
      if (released || signal.aborted) {
        await acquired.release().catch(() => undefined);
        signal.throwIfAborted();
        throw new Error("Turn lease scope was released during acquisition.");
      }
      handle = acquired;
      stopRenewal = startLeaseMonitor(acquired, clock, markLost);
    },
    assertActive() {
      if (lostError !== undefined) {
        throw lostError;
      }
      if (handle?.expiresAt !== undefined && clock() >= handle.expiresAt) {
        const error = new Error("Turn lease expired before commit.");
        markLost(error);
        throw error;
      }
    },
    async release() {
      released = true;
      stopRenewal?.();
      stopRenewal = undefined;
      const held = handle;
      handle = undefined;
      if (held !== undefined) {
        await held.release().catch(() => undefined);
      }
    },
  };
}

function startLeaseMonitor(
  handle: TurnLeaseHandle,
  clock: () => number,
  onLost: (error: Error) => void
): (() => void) | undefined {
  const { renew } = handle;
  if (renew === undefined && handle.expiresAt === undefined) {
    return undefined;
  }
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const schedule = () => {
    if (stopped) {
      return;
    }
    if (handle.expiresAt !== undefined) {
      const remaining = handle.expiresAt - clock();
      if (remaining <= 0) {
        onLost(new Error("Turn lease expired."));
        return;
      }
      const delay = renew === undefined ? remaining : Math.floor(remaining / 2);
      timer = setTimeout(() => {
        timer = undefined;
        if (stopped) {
          return;
        }
        if (renew === undefined) {
          onLost(new Error("Turn lease expired."));
          return;
        }
        runRenew();
      }, delay);
      return;
    }
    if (renew === undefined) {
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) {
        return;
      }
      runRenew();
    }, DEFAULT_LEASE_RENEWAL_MS);
  };
  const runRenew = () => {
    Promise.resolve()
      .then(() => renew?.call(handle))
      .then(
        () => {
          schedule();
        },
        (error: unknown) => {
          if (stopped) {
            return;
          }
          onLost(
            error instanceof Error
              ? error
              : new Error(`Turn lease renewal failed: ${String(error)}`)
          );
        }
      );
  };
  schedule();
  return () => {
    stopped = true;
    clear();
  };
}

interface ActiveTurn {
  controller: AbortController;
  message?: Promise<unknown>;
}

export interface GatedTurn {
  isActive(): boolean;
  readonly signal: AbortSignal;
}

export function createTurnGate(label: string) {
  let active: ActiveTurn | undefined;
  let closed = false;
  return {
    get active() {
      return active !== undefined;
    },
    captureInterrupt(): (() => void) | undefined {
      const current = active;
      if (!current) {
        return undefined;
      }
      return () => {
        if (active === current) {
          current.controller.abort(new Error(`${label} turn interrupted.`));
        }
      };
    },
    close(): Promise<unknown> {
      closed = true;
      const terminal = active?.message ?? Promise.resolve();
      active?.controller.abort(new Error(`${label} session closed.`));
      return terminal;
    },
    get closed() {
      return closed;
    },
    interrupt() {
      active?.controller.abort(new Error(`${label} turn interrupted.`));
    },
    run<Result extends { message: Promise<unknown> }>(
      signal: AbortSignal | undefined,
      body: (turn: GatedTurn) => Result
    ): Result {
      if (closed) {
        throw new Error(`${label} session is closed.`);
      }
      if (active) {
        throw new Error(
          `A ${label.toLowerCase()} session can run only one turn at a time.`
        );
      }
      const turn: ActiveTurn = { controller: new AbortController() };
      active = turn;
      const release = () => {
        if (active === turn) {
          active = undefined;
        }
      };
      let result: Result;
      try {
        result = body({
          isActive: () => active === turn,
          signal: signal
            ? AbortSignal.any([turn.controller.signal, signal])
            : turn.controller.signal,
        });
      } catch (error) {
        release();
        throw error;
      }
      turn.message = result.message;
      result.message.then(release, release);
      return result;
    },
  };
}
