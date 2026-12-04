import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { openSerializedSqliteClient } from "~/main/platform/sqlite-client";
import { tempDir } from "../helpers/artifact-capabilities";

describe("openSerializedSqliteClient", () => {
  it("serializes concurrent transactions and releases the lock on commit, rollback, error, and close", async () => {
    const dir = await tempDir("works-sqlite-client-");
    const client = await openSerializedSqliteClient(
      `file:${path.join(dir, "test.sqlite")}`
    );
    onTestFinished(() => client.close());

    await client.execute(
      "CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, value TEXT NOT NULL)"
    );

    const order: string[] = [];
    const tx1Ready = Promise.withResolvers<void>();
    const releaseTx1 = Promise.withResolvers<void>();
    const tx2Issued = Promise.withResolvers<void>();

    const tx1Promise = (async () => {
      const tx = await client.transaction("write");
      order.push("tx1:start");
      await tx.execute({
        args: ["one"],
        sql: "INSERT INTO items (value) VALUES (?)",
      });
      tx1Ready.resolve();
      await releaseTx1.promise;
      order.push("tx1:commit");
      await tx.commit();
    })();

    await tx1Ready.promise;

    const tx2Promise = (async () => {
      const pendingTx = client.transaction("write");
      tx2Issued.resolve();
      const tx = await pendingTx;
      order.push("tx2:start");
      await tx.execute({
        args: ["two"],
        sql: "INSERT INTO items (value) VALUES (?)",
      });
      order.push("tx2:rollback");
      await tx.rollback();
    })();

    await tx2Issued.promise;

    const execPromise = (async () => {
      await client.execute({
        args: ["three"],
        sql: "INSERT INTO items (value) VALUES (?)",
      });
      order.push("exec:done");
    })();

    releaseTx1.resolve();
    await Promise.all([tx1Promise, tx2Promise, execPromise]);

    expect(order, "transactions ran strictly serialized").toEqual([
      "tx1:start",
      "tx1:commit",
      "tx2:start",
      "tx2:rollback",
      "exec:done",
    ]);

    const txClosed = await client.transaction("write");
    txClosed.close();

    await expect(
      client.execute("SELECT * FROM missing_table"),
      "SQL error surfaces cleanly"
    ).rejects.toThrow();

    const rows = await client.execute(
      "SELECT value FROM items ORDER BY id ASC"
    );
    expect(
      rows.rows.map((row) => row.value),
      "lock remained usable after rollback, close, and SQL error"
    ).toEqual(["one", "three"]);
  });

  it("rejects with a lock timeout instead of hanging on a reentrant call inside a transaction", async () => {
    const dir = await tempDir("works-sqlite-timeout-");
    const client = await openSerializedSqliteClient(
      `file:${path.join(dir, "timeout.sqlite")}`,
      { busyTimeoutMs: 500, lockTimeoutMs: 75 }
    );
    onTestFinished(() => client.close());

    const tx = await client.transaction("write");
    try {
      await expect(
        client.execute("SELECT 1"),
        "reentrant execute times out instead of deadlocking silently"
      ).rejects.toThrow("Timed out");
    } finally {
      await tx.rollback();
    }

    const ok = await client.execute("SELECT 42 AS answer");
    expect(ok.rows[0]?.answer, "client stays healthy after timeout").toBe(42);
  });

  it("rejects queued waiters immediately when closed", async () => {
    const dir = await tempDir("works-sqlite-close-");
    const client = await openSerializedSqliteClient(
      `file:${path.join(dir, "close.sqlite")}`,
      { busyTimeoutMs: 500, lockTimeoutMs: 5000 }
    );

    const tx = await client.transaction("write");
    const queued = client.execute("SELECT 1");
    client.close();
    tx.close();

    await expect(
      queued,
      "queued call rejects immediately on close"
    ).rejects.toThrow("closed");
    await expect(
      client.execute("SELECT 1"),
      "subsequent call after close rejects immediately"
    ).rejects.toThrow("closed");
  });
});
