import path from "node:path";
import {
  type SessionDatabase,
  SqliteSessionStore,
} from "@foundry/agents/store/sqlite";
import type { SqliteDatabase } from "@foundry/lib/sqlite";
import type { QueueStoreService } from "@foundry/queue/store";
import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import type {
  EngineOptions,
  RunStore,
  StoredScope,
} from "@foundry.sh/marbles/lib";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import { openSerializedSqliteClient } from "~/main/platform/sqlite-client";

const ENGINE_SCOPE = "foundry-works";

const ENGINE_DDL = [
  `CREATE TABLE IF NOT EXISTS "agent_sessions" (
    "created_at" integer NOT NULL,
    "id" text NOT NULL,
    "parent_message_id" text,
    "parent_session_id" text,
    "recursion_depth" integer,
    "revision" integer,
    "scope" text NOT NULL,
    "status" text NOT NULL,
    "title" text,
    "updated_at" integer NOT NULL,
    PRIMARY KEY ("scope", "id")
  )`,
  `CREATE TABLE IF NOT EXISTS "agent_messages" (
    "created_at" integer NOT NULL,
    "id" text NOT NULL,
    "metadata" text,
    "parts" text NOT NULL,
    "position" integer NOT NULL,
    "role" text NOT NULL,
    "scope" text NOT NULL,
    "session_id" text NOT NULL,
    "status" text NOT NULL,
    "summarized" integer,
    "updated_at" integer NOT NULL,
    PRIMARY KEY ("scope", "id")
  )`,
  `CREATE INDEX IF NOT EXISTS "agent_messages_scope_session_position" ON "agent_messages" ("scope", "session_id", "position")`,
  `CREATE INDEX IF NOT EXISTS "agent_messages_scope_session_summarized_position" ON "agent_messages" ("scope", "session_id", "summarized", "position")`,
  `CREATE TABLE IF NOT EXISTS "queue_jobs" (
    "body" text NOT NULL,
    "id" text NOT NULL,
    "idempotency_key" text,
    "scope" text NOT NULL,
    "state" text NOT NULL,
    PRIMARY KEY ("scope", "id")
  )`,
  `CREATE INDEX IF NOT EXISTS "queue_jobs_scope_state" ON "queue_jobs" ("scope", "state")`,
  `CREATE UNIQUE INDEX IF NOT EXISTS "queue_jobs_scope_idempotency_key" ON "queue_jobs" ("scope", "idempotency_key")`,
  `CREATE TABLE IF NOT EXISTS "queue_runs" (
    "available_at" integer,
    "body" text NOT NULL,
    "id" text NOT NULL,
    "job_id" text NOT NULL,
    "lease_expires_at" integer,
    "pool" text,
    "scope" text NOT NULL,
    "state" text NOT NULL,
    PRIMARY KEY ("scope", "id")
  )`,
  `CREATE INDEX IF NOT EXISTS "queue_runs_scope_state" ON "queue_runs" ("scope", "state")`,
  `CREATE INDEX IF NOT EXISTS "queue_runs_scope_job" ON "queue_runs" ("scope", "job_id")`,
  `CREATE INDEX IF NOT EXISTS "queue_runs_scope_state_available" ON "queue_runs" ("scope", "state", "available_at")`,
  `CREATE INDEX IF NOT EXISTS "queue_runs_scope_state_lease_expires" ON "queue_runs" ("scope", "state", "lease_expires_at")`,
  `CREATE INDEX IF NOT EXISTS "queue_runs_scope_pool_state" ON "queue_runs" ("scope", "pool", "state")`,
  `CREATE TABLE IF NOT EXISTS "queue_run_entries" (
    "body" text NOT NULL,
    "entry_id" text NOT NULL,
    "position" integer NOT NULL,
    "run_id" text NOT NULL,
    "scope" text NOT NULL,
    PRIMARY KEY ("scope", "run_id", "entry_id")
  )`,
  `CREATE INDEX IF NOT EXISTS "queue_run_entries_scope_run_position" ON "queue_run_entries" ("scope", "run_id", "position")`,
  `CREATE TABLE IF NOT EXISTS "queue_suspensions" (
    "body" text NOT NULL,
    "id" text NOT NULL,
    "run_id" text NOT NULL,
    "scope" text NOT NULL,
    "state" text NOT NULL,
    PRIMARY KEY ("scope", "id")
  )`,
  `CREATE INDEX IF NOT EXISTS "queue_suspensions_scope_run" ON "queue_suspensions" ("scope", "run_id")`,
  `CREATE TABLE IF NOT EXISTS "queue_pools" (
    "limit" integer,
    "name" text NOT NULL,
    "scope" text NOT NULL,
    "state" text NOT NULL,
    PRIMARY KEY ("scope", "name")
  )`,
  `CREATE TABLE IF NOT EXISTS "queue_watermarks" (
    "scope" text NOT NULL,
    "value" integer NOT NULL,
    PRIMARY KEY ("scope")
  )`,
] as const;

class SqliteRunStore implements RunStore {
  readonly durable = true;
  readonly #database: SqliteDatabase;
  readonly #scope: string;

  constructor(database: SqliteDatabase, scope: string) {
    this.#database = database;
    this.#scope = scope;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  open(): Promise<QueueStoreService> {
    return Promise.resolve(
      makeSqliteQueueStore({
        database: this.#database,
        scope: this.#scope,
      })
    );
  }

  recorded(): Promise<StoredScope> {
    return Promise.resolve({ ledger: {} });
  }
}

export interface OpenedEngineStores {
  close(): void;
  readonly runs: RunStore;
  readonly sessions: EngineOptions["sessions"];
}

export async function openEngineStores(
  directory: string
): Promise<OpenedEngineStores> {
  const client = await openSerializedSqliteClient(
    `file:${path.join(directory, "engine.sqlite")}`
  );
  const database: SqliteDatabase = drizzle(client);
  try {
    for (const statement of ENGINE_DDL) {
      await database.run(sql.raw(statement));
    }
  } catch (error) {
    client.close();
    throw error;
  }
  const sessions = new SqliteSessionStore({
    database: database as SessionDatabase,
    scope: ENGINE_SCOPE,
  }) as unknown as EngineOptions["sessions"];
  return {
    close() {
      client.close();
    },
    runs: new SqliteRunStore(database, ENGINE_SCOPE),
    sessions,
  };
}
