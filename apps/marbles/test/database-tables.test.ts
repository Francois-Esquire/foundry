import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTables } from "@foundry/lib/testing";
import type { Client, InArgs, InStatement } from "@libsql/client";
import { createClient } from "@libsql/client";
import { is, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { describe, expect, it, vi } from "vitest";
import { DatabaseActivityStore } from "~/database/activities";
import type { StoreDatabase } from "~/database/open";
import { initializeDatabase } from "~/database/open";
// biome-ignore lint/performance/noNamespaceImport: the test reads every table the schema composes, whatever it is named.
import * as schema from "~/database/schema";
// biome-ignore lint/performance/noNamespaceImport: as above, for Marbles' own tables.
import * as own from "~/database/tables";

const OWN_TABLES: readonly unknown[] = Object.values(own);
const PACKAGE_TABLES: readonly SQLiteTable[] = (
  Object.values(schema) as unknown[]
).filter(
  (value): value is SQLiteTable =>
    is(value, SQLiteTable) && !OWN_TABLES.includes(value)
);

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
    sql.raw(`PRAGMA table_xinfo(${JSON.stringify(table)})`)
  );
  const indexes = await database.all<{ name: string; seq: number }>(
    sql.raw(`PRAGMA index_list(${JSON.stringify(table)})`)
  );
  const indexed = await Promise.all(
    indexes.map(async ({ seq: _order, ...index }) => ({
      columns: await database.all(
        sql.raw(`PRAGMA index_xinfo(${JSON.stringify(index.name)})`)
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
describe("harness activity query plans", () => {
  it("queries harness activities by scope+status and scope+run_id through their indexes without scanning", async () => {
    const dir = mkdtempSync(join(tmpdir(), "marbles-activity-plan-"));
    const opened = await initializeDatabase(join(dir, "marbles.db"));
    try {
      const { $client: client } = opened.database as unknown as {
        readonly $client: Client;
      };
      const store = new DatabaseActivityStore({
        database: opened.database,
        scope: "ws",
      });
      const capturePlans = async (run: () => Promise<unknown>) => {
        const statements: { readonly args?: InArgs; readonly sql: string }[] =
          [];
        const original = client.execute.bind(client);
        const spy = vi
          .spyOn(client, "execute")
          .mockImplementation((stmt: InStatement) => {
            if (typeof stmt === "string") {
              statements.push({ sql: stmt });
            } else {
              statements.push({ args: stmt.args, sql: stmt.sql });
            }
            return original(stmt);
          });
        try {
          await run();
        } finally {
          spy.mockRestore();
        }
        const plans: { readonly details: string[]; readonly sql: string }[] =
          [];
        for (const statement of statements) {
          const plan = await client.execute({
            ...(statement.args === undefined ? {} : { args: statement.args }),
            sql: `EXPLAIN QUERY PLAN ${statement.sql}`,
          });
          plans.push({
            details: plan.rows.map((row) => String(row.detail)),
            sql: statement.sql,
          });
        }
        return plans;
      };

      const activePlans = await capturePlans(() =>
        store.load({ includeActive: true })
      );
      expect(activePlans, "active load executes one query").toHaveLength(1);
      expect(
        activePlans[0]?.details.some(
          (detail) =>
            detail.includes("SEARCH marbles_harness_activities USING INDEX") &&
            detail.includes("marbles_harness_activities_scope_status")
        ),
        "active load searches scope+status index"
      ).toBe(true);
      expect(
        activePlans[0]?.details.some((detail) =>
          detail.includes("SCAN marbles_harness_activities")
        ),
        "active load does not table-scan"
      ).toBe(false);

      const runPlans = await capturePlans(() =>
        store.load({ runIds: ["run-1", "run-2"] })
      );
      expect(runPlans, "run load executes one query").toHaveLength(1);
      expect(
        runPlans[0]?.details.some(
          (detail) =>
            detail.includes("SEARCH marbles_harness_activities USING INDEX") &&
            detail.includes("marbles_harness_activities_scope_run")
        ),
        "run load searches scope+run_id index"
      ).toBe(true);
      expect(
        runPlans[0]?.details.some((detail) =>
          detail.includes("SCAN marbles_harness_activities")
        ),
        "run load does not table-scan"
      ).toBe(false);
    } finally {
      opened.close();
      rmSync(dir, { force: true, recursive: true });
    }
  });
});
