import {
  type Client,
  createClient,
  type InArgs,
  type InStatement,
  type Transaction,
  type TransactionMode,
} from "@libsql/client";

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

function serializeClient(raw: Client): Client {
  let tail: Promise<void> = Promise.resolve();

  function acquire(): Promise<() => void> {
    const previous = tail;
    const { promise: done, resolve } = Promise.withResolvers<void>();
    tail = previous.then(() => done);
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        resolve();
      }
    };
    return previous.then(() => release);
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
      raw.close();
    },
    get closed() {
      return raw.closed;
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
  busyTimeoutMs = DEFAULT_BUSY_TIMEOUT_MS
): Promise<Client> {
  const raw = createClient({
    concurrency: 1,
    timeout: busyTimeoutMs,
    url,
  });
  const client = serializeClient(raw);
  try {
    await client.execute(`PRAGMA busy_timeout = ${String(busyTimeoutMs)}`);
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}
