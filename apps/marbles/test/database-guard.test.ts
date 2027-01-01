import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Tasks } from "@foundry/tasks";
import { tasks as taskRows } from "@foundry/tasks/store/tables";
import type { Client, ResultSet, Transaction } from "@libsql/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guardedClient } from "~/database/guard";
import { IncompatibleDatabaseError } from "~/database/migrate";
import {
  initializeDatabase,
  openHostDatabase,
  readDatabase,
} from "~/database/open";
import { isReadOnlySql } from "~/database/read-only-sql";
import { DatabaseWorkspaceRecords } from "~/database/tasks";
import { WorkspaceRegistry } from "~/database/workspaces";
import { databasePath, defaultWorkspacesDir } from "~/paths";
import { isInsideDir, workspaceStorage } from "~/storage/workspace";
import { withProbeMigrationFolder } from "./helpers/migrations";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { force: true, recursive: true });
  }
});

function newerMigrations(dir: string): string {
  return withProbeMigrationFolder(dir, {
    sql: "CREATE TABLE `probe` (`id` text PRIMARY KEY NOT NULL);\n",
  });
}

function incompatible(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof IncompatibleDatabaseError) {
      return true;
    }
  }
  return false;
}

describe("a writer's handle kept open while a newer Marbles migrates", () => {
  it("refuses every write and transaction through it, before it changes anything", async () => {
    const root = mkdtempSync(join(tmpdir(), "marbles-guard-"));
    roots.push(root);
    const state = join(root, "state");
    const workspace = workspaceStorage(defaultWorkspacesDir(state), root);
    const host = await openHostDatabase(state);
    try {
      const records = new DatabaseWorkspaceRecords({
        database: host.database,
        scope: workspace.id,
      });
      const tasks = new Tasks({ store: records.taskStore });
      const before = await tasks.create({ title: "Before" });
      await records.claimDelivery();
      await records.deliveries.syncObservers(
        [{ name: "h", source: "tasks", types: null }],
        Date.now()
      );

      const newer = newerMigrations(root);
      (
        await initializeDatabase(databasePath(state), { migrations: newer })
      ).close();

      for (const attempt of [
        () => tasks.create({ title: "After" }),
        () => tasks.update(before.id, { title: "Renamed" }),
        () => tasks.list(),
        () =>
          records.deliveries.claimNext(
            { name: "h", source: "tasks" },
            Date.now()
          ),
        () =>
          new WorkspaceRegistry({
            acceptWorkspace: (workspaceId) =>
              isInsideDir(defaultWorkspacesDir(state), workspaceId),
            database: host.database,
          }).touch(workspace, null),
      ]) {
        await expect(attempt()).rejects.toSatisfy(incompatible);
      }

      const stored = await readDatabase(
        databasePath(state),
        (database) => database.select({ title: taskRows.title }).from(taskRows),
        { migrations: newer }
      );
      expect(stored).toEqual([{ title: "Before" }]);
      await expect(records.close()).rejects.toSatisfy(incompatible);
    } finally {
      host.close();
    }
  });

  it("routes read-only CTEs and leading-comment SELECTs directly while sending write CTEs and multi-statements through guarded write transactions", async () => {
    expect(isReadOnlySql("SELECT 1")).toBe(true);
    expect(isReadOnlySql("-- leading comment\n/* block */ SELECT 1;")).toBe(
      true
    );
    expect(
      isReadOnlySql(
        "/* c */ WITH RECURSIVE t(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM t WHERE x < 2) SELECT * FROM t"
      )
    ).toBe(true);
    expect(
      isReadOnlySql(
        'WITH "a" AS MATERIALIZED (SELECT 1), [b](x) AS NOT MATERIALIZED (SELECT \';\') SELECT * FROM "a", [b]'
      )
    ).toBe(true);
    expect(isReadOnlySql("EXPLAIN QUERY PLAN SELECT 1")).toBe(true);

    expect(isReadOnlySql("WITH a AS (SELECT 1) INSERT INTO t VALUES (1)")).toBe(
      false
    );
    expect(isReadOnlySql("WITH a AS (SELECT 1) UPDATE t SET x = 1")).toBe(
      false
    );
    expect(isReadOnlySql("WITH a AS (SELECT 1) DELETE FROM t")).toBe(false);
    expect(
      isReadOnlySql("WITH a AS (SELECT 1) REPLACE INTO t VALUES (1)")
    ).toBe(false);
    expect(isReadOnlySql("SELECT 1; DELETE FROM t")).toBe(false);
    expect(
      isReadOnlySql("WITH a AS (SELECT 1) SELECT * FROM a; DROP TABLE t")
    ).toBe(false);
    expect(isReadOnlySql("/* unterminated SELECT 1")).toBe(false);
    expect(isReadOnlySql("PRAGMA user_version = 1")).toBe(false);

    const directReads: string[] = [];
    const txWrites: string[] = [];
    const emptyResult = {
      columns: [],
      columnTypes: [],
      lastInsertRowid: undefined,
      rows: [],
      rowsAffected: 0,
      toJSON: () => ({}),
    } as unknown as ResultSet;
    const mockClient = {
      batch: vi.fn(),
      close: vi.fn(),
      closed: false,
      execute: vi.fn(async (stmt: string | { readonly sql: string }) => {
        directReads.push(typeof stmt === "string" ? stmt : stmt.sql);
        return emptyResult;
      }),
      executeMultiple: vi.fn(),
      migrate: vi.fn(),
      protocol: "file",
      reconnect: vi.fn(),
      sync: vi.fn(),
      transaction: vi.fn(async () => {
        const tx = {
          batch: vi.fn(),
          close: vi.fn(),
          closed: false,
          commit: vi.fn(async () => undefined),
          execute: vi.fn(async (stmt: string | { readonly sql: string }) => {
            const text = typeof stmt === "string" ? stmt : stmt.sql;
            if (text.includes("__drizzle_migrations")) {
              return { ...emptyResult, rows: [[1, "h1", 0]] };
            }
            txWrites.push(text);
            return emptyResult;
          }),
          executeMultiple: vi.fn(),
          rollback: vi.fn(async () => undefined),
        };
        return tx as unknown as Transaction;
      }),
    } as unknown as Client;

    const guarded = guardedClient(mockClient, "test.db", [
      { hash: "h1", sql: [], tag: "0000_init", when: 0 },
    ]);

    await guarded.execute("-- note\nSELECT 1");
    await guarded.execute("WITH cte AS (SELECT 1) SELECT * FROM cte");
    await guarded.execute("WITH cte AS (SELECT 1) DELETE FROM tasks");
    await guarded.execute("SELECT 1; DELETE FROM tasks");

    expect(directReads).toEqual([
      "-- note\nSELECT 1",
      "WITH cte AS (SELECT 1) SELECT * FROM cte",
    ]);
    expect(txWrites).toEqual([
      "WITH cte AS (SELECT 1) DELETE FROM tasks",
      "SELECT 1; DELETE FROM tasks",
    ]);
  });
});
