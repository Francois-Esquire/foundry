import type {
  Client,
  InArgs,
  InStatement,
  Transaction,
  TransactionMode,
} from "@libsql/client";

import type { ShippedMigration } from "~/database/migrate-core";
import { APPLIED, IncompatibleDatabaseError } from "~/database/migrate-core";
import { isReadOnlySql } from "~/database/read-only-sql";

export function guardedClient(
  client: Client,
  file: string,
  shipped: readonly ShippedMigration[]
): Client {
  const last = shipped.at(-1);
  const expected = {
    applied: shipped.length,
    hash: last?.hash ?? null,
    when: last?.when ?? null,
  };
  async function check(transaction: Transaction): Promise<void> {
    const { rows } = await transaction.execute(
      `SELECT count(*), (SELECT hash FROM "${APPLIED}" ORDER BY rowid DESC LIMIT 1), (SELECT created_at FROM "${APPLIED}" ORDER BY rowid DESC LIMIT 1) FROM "${APPLIED}"`
    );
    const [row] = rows;
    const applied = Number(row?.[0] ?? 0);
    const rawHash = row?.[1];
    const rawWhen = row?.[2];
    const hash =
      rawHash === null || rawHash === undefined ? null : String(rawHash);
    const when =
      rawWhen === null || rawWhen === undefined ? null : Number(rawWhen);
    if (
      applied !== expected.applied ||
      hash !== expected.hash ||
      when !== expected.when
    ) {
      throw new IncompatibleDatabaseError(
        `the Marbles database at ${file} was migrated by another Marbles while this process had it open (it has ${String(applied)} migration(s), this Marbles ships ${String(expected.applied)}); restart this process with the Marbles that migrated it`
      );
    }
  }
  async function begin(mode?: TransactionMode): Promise<Transaction> {
    const transaction = await client.transaction(mode);
    try {
      await check(transaction);
    } catch (error) {
      await transaction.rollback().catch(() => undefined);
      transaction.close();
      throw error;
    }
    return transaction;
  }
  async function alone<T>(
    work: (transaction: Transaction) => Promise<T>
  ): Promise<T> {
    const transaction = await begin("write");
    try {
      const value = await work(transaction);
      await transaction.commit();
      return value;
    } catch (error) {
      if (!transaction.closed) {
        await transaction.rollback().catch(() => undefined);
      }
      throw error;
    } finally {
      transaction.close();
    }
  }
  return {
    batch: (stmts: Array<InStatement | [string, InArgs?]>) =>
      alone((transaction) =>
        transaction.batch(
          stmts.map((stmt) =>
            Array.isArray(stmt) ? { args: stmt[1] ?? [], sql: stmt[0] } : stmt
          )
        )
      ),
    close: () => client.close(),
    get closed() {
      return client.closed;
    },
    execute: ((stmtOrSql: InStatement | string, args?: InArgs) => {
      const stmt =
        typeof stmtOrSql === "string"
          ? { args: args ?? [], sql: stmtOrSql }
          : stmtOrSql;
      return isReadOnlySql(typeof stmt === "string" ? stmt : stmt.sql)
        ? client.execute(stmt)
        : alone((transaction) => transaction.execute(stmt));
    }) as Client["execute"],
    executeMultiple: (sql: string) =>
      alone((transaction) => transaction.executeMultiple(sql)),
    migrate: (stmts: InStatement[]) =>
      alone((transaction) => transaction.batch(stmts)),
    get protocol() {
      return client.protocol;
    },
    reconnect: () => client.reconnect(),
    sync: () => client.sync(),
    transaction: (mode?: TransactionMode) => begin(mode),
  };
}
