import {
  type Client,
  createClient,
  type InArgs,
  type InStatement,
  type Transaction,
  type TransactionMode,
} from "@libsql/client";

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const MIN_LOCK_TIMEOUT_MS = 10_000;

export interface SerializedSqliteOptions {
  readonly busyTimeoutMs?: number;
  readonly lockTimeoutMs?: number;
}

interface LockWaiter {
  readonly reject: (error: Error) => void;
  readonly resolve: (release: () => void) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function serializeClient(raw: Client, lockTimeoutMs: number): Client {
  let held = false;
  let closed = false;
  const waiters: LockWaiter[] = [];

  function releaseLock(): void {
    if (closed) {
      held = false;
      return;
    }
    const next = waiters.shift();
    if (next === undefined) {
      held = false;
      return;
    }
    clearTimeout(next.timer);
    next.resolve(createReleaser());
  }

  function createReleaser(): () => void {
    let released = false;
    return () => {
      if (!released) {
        released = true;
        releaseLock();
      }
    };
  }

  function acquire(): Promise<() => void> {
    if (closed || raw.closed) {
      return Promise.reject(new Error("SQLite client is closed"));
    }
    if (!held) {
      held = true;
      return Promise.resolve(createReleaser());
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: LockWaiter = {
        reject,
        resolve,
        timer: setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index !== -1) {
            waiters.splice(index, 1);
          }
          reject(
            new Error(
              `Timed out after ${String(lockTimeoutMs)}ms waiting for serialized SQLite client lock`
            )
          );
        }, lockTimeoutMs),
      };
      waiter.timer.unref?.();
      waiters.push(waiter);
    });
  }

  async function run<T>(operation: () => Promise<T>): Promise<T> {
    const release = await acquire();
    try {
      return await operation();
    } finally {
      release();
    }
  }

  function wrapTransaction(tx: Transaction, release: () => void): Transaction {
    const settle = async (end: () => Promise<void>) => {
      try {
        await end();
      } finally {
        release();
      }
    };
    return {
      batch: (stmts: InStatement[]) => tx.batch(stmts),
      close() {
        try {
          tx.close();
        } finally {
          release();
        }
      },
      get closed() {
        return tx.closed;
      },
      commit: () => settle(() => tx.commit()),
      execute: (stmt: InStatement) => tx.execute(stmt),
      executeMultiple: (sql: string) => tx.executeMultiple(sql),
      rollback: () => settle(() => tx.rollback()),
    };
  }

  return {
    batch: (stmts: Array<InStatement | [string, InArgs?]>, mode) =>
      run(() => raw.batch(stmts, mode)),
    close() {
      closed = true;
      held = false;
      const pending = waiters.splice(0);
      const closedError = new Error("SQLite client is closed");
      for (const waiter of pending) {
        clearTimeout(waiter.timer);
        waiter.reject(closedError);
      }
      raw.close();
    },
    get closed() {
      return closed || raw.closed;
    },
    execute: ((stmtOrSql: InStatement | string, args?: InArgs) =>
      run(() =>
        typeof stmtOrSql === "string"
          ? raw.execute(stmtOrSql, args)
          : raw.execute(stmtOrSql)
      )) as Client["execute"],
    executeMultiple: (sql: string) => run(() => raw.executeMultiple(sql)),
    migrate: (stmts: InStatement[]) => run(() => raw.migrate(stmts)),
    get protocol() {
      return raw.protocol;
    },
    reconnect() {
      closed = false;
      raw.reconnect();
    },
    sync: () => run(() => raw.sync()),
    async transaction(mode?: TransactionMode): Promise<Transaction> {
      const release = await acquire();
      try {
        return wrapTransaction(await raw.transaction(mode), release);
      } catch (error) {
        release();
        throw error;
      }
    },
  };
}

export async function openSerializedSqliteClient(
  url: string,
  options: number | SerializedSqliteOptions = DEFAULT_BUSY_TIMEOUT_MS
): Promise<Client> {
  const busyTimeoutMs =
    typeof options === "number"
      ? options
      : (options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS);
  const lockTimeoutMs =
    typeof options === "number"
      ? Math.max(busyTimeoutMs * 2, MIN_LOCK_TIMEOUT_MS)
      : (options.lockTimeoutMs ??
        Math.max(busyTimeoutMs * 2, MIN_LOCK_TIMEOUT_MS));
  const raw = createClient({
    concurrency: 1,
    timeout: busyTimeoutMs,
    url,
  });
  const client = serializeClient(raw, lockTimeoutMs);
  try {
    await client.execute(`PRAGMA busy_timeout = ${String(busyTimeoutMs)}`);
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}
