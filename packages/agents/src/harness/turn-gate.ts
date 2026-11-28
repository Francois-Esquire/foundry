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
  release(): Promise<void>;
}

const DEFAULT_LEASE_RENEWAL_MS = 15_000;
const MIN_LEASE_RENEWAL_MS = 50;

export function createTurnLeaseScope(
  turnLease: TurnLease | undefined,
  clock: () => number
): TurnLeaseScope {
  let handle: TurnLeaseHandle | undefined;
  let released = false;
  let stopRenewal: (() => void) | undefined;

  return {
    async acquire(sessionId, signal) {
      if (turnLease === undefined) {
        return;
      }
      const acquired = await turnLease.acquire({ sessionId, signal });
      if (released) {
        await acquired.release().catch(() => undefined);
        return;
      }
      handle = acquired;
      stopRenewal = startLeaseRenewal(acquired, clock);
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

function startLeaseRenewal(
  handle: TurnLeaseHandle,
  clock: () => number
): (() => void) | undefined {
  const { renew } = handle;
  if (renew === undefined) {
    return undefined;
  }
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const delayMs = () =>
    handle.expiresAt === undefined
      ? DEFAULT_LEASE_RENEWAL_MS
      : Math.max(
          MIN_LEASE_RENEWAL_MS,
          Math.floor((handle.expiresAt - clock()) / 2)
        );
  const schedule = () => {
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) {
        return;
      }
      Promise.resolve()
        .then(() => renew.call(handle))
        .catch(() => undefined)
        .finally(() => {
          schedule();
        });
    }, delayMs());
  };
  schedule();
  return () => {
    stopped = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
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
    close(): Promise<unknown> {
      closed = true;
      const terminal = active?.message ?? Promise.resolve();
      active?.controller.abort(new Error(`${label} session closed.`));
      return terminal;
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
