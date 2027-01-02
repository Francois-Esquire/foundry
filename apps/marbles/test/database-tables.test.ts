import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTables } from "@foundry/lib/testing";
import { createClient } from "@libsql/client";
import { is, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import type { StoreDatabase } from "~/database/open";
import { initializeDatabase } from "~/database/open";
// biome-ignore lint/performance/noNamespaceImport: the test reads every table the schema composes, whatever it is named.
import * as schema from "~/database/schema";

const PACKAGE_TABLES: readonly SQLiteTable[] = (
  Object.values(schema) as unknown[]
).filter((value): value is SQLiteTable => is(value, SQLiteTable));

const COMPOSED = [
  "agent_messages",
  "agent_sessions",
  "artifact_blob_chunks",
  "artifact_blobs",
  "artifact_content_blobs",
  "artifact_contents",
  "artifacts",
  "authorization_claims",
  "authorization_grants",
  "authorization_restrictions",
  "marbles_delivery_leases",
  "marbles_event_deliveries",
  "marbles_event_receivers",
  "marbles_events",
  "marbles_observer_scopes",
  "marbles_observers",
  "queue_jobs",
  "queue_pools",
  "queue_run_entries",
  "queue_runs",
  "queue_suspensions",
  "queue_watermarks",
  "sandbox_containers",
  "scheduling_cursors",
  "scheduling_occurrences",
  "scheduling_schedules",
  "task_dependencies",
  "task_metadata",
  "tasks",
  "workspace_entries",
  "workspaces",
];

async function shape(database: StoreDatabase, table: string) {
  const columns = await database.all(
    sql`select name, type, "notnull", dflt_value, pk, hidden from pragma_table_xinfo(${table}) order by name`
  );
  const indexes = await database.all<{ name: string; seq: number }>(
    sql.raw(`PRAGMA index_list(${JSON.stringify(table)})`)
  );
  const indexed = await Promise.all(
    indexes.map(async ({ seq: _order, ...index }) => ({
      columns: await database.all(
        sql`select seqno, name, "desc", coll, "key" from pragma_index_xinfo(${index.name}) order by seqno`
      ),
      index,
    }))
  );
  return {
    columns,
    indexes: indexed.sort((a, b) => a.index.name.localeCompare(b.index.name)),
  };
}

describe("the package tables in the Marbles database", () => {
  it("are every table of every package Marbles composes", () => {
    expect(
      PACKAGE_TABLES.map((table) => getTableConfig(table).name).sort()
    ).toEqual(COMPOSED);
  });

  it("preserve package columns and indexes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "marbles-tables-"));
    const migrated = await initializeDatabase(join(dir, "marbles.db"));
    const client = createClient({ url: `file:${join(dir, "defined.db")}` });
    try {
      const tables = await migrated.database.all<{ name: string }>(
        sql`select name from sqlite_master where type='table' and name not like 'sqlite_%' and name <> '__drizzle_migrations' order by name`
      );
      expect(tables.map((row) => row.name)).toEqual(COMPOSED);
      const defined = drizzle({ client });
      await createTables(defined, PACKAGE_TABLES);
      for (const table of PACKAGE_TABLES) {
        const { name } = getTableConfig(table);
        const expected = await shape(defined, name);
        expect(expected.columns.length, name).toBeGreaterThan(0);
        expect(expected.indexes.length, name).toBeGreaterThan(0);
        expect(await shape(migrated.database, name), name).toEqual(expected);
      }
    } finally {
      client.close();
      migrated.close();
    }
  });
});
