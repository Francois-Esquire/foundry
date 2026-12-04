import path from "node:path";
import {
  type SessionDatabase,
  SqliteSessionStore,
} from "@foundry/agents/store/sqlite";
import type { JsonValue } from "@foundry/lib/json";
import type { SqliteDatabase } from "@foundry/lib/sqlite";
import type { QueueStoreService } from "@foundry/queue/store";
import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import type {
  EngineOptions,
  ExecutionObservation,
  ExecutionStore,
  RetentionGap,
  RunStore,
  StoredScope,
} from "@foundry.sh/marbles/lib";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/libsql";
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import { openSerializedSqliteClient } from "~/main/platform/sqlite-client";

const ENGINE_SCOPE = "foundry-works";

const worksExecutions = sqliteTable(
  "works_executions",
  {
    id: text("id").notNull(),
    progress: text("progress"),
    revision: integer("revision").notNull(),
    scope: text("scope").notNull(),
    updatedAt: text("updated_at"),
  },
  (table) => [primaryKey({ columns: [table.scope, table.id] })]
);

const worksExecutionObservations = sqliteTable(
  "works_execution_observations",
  {
    observation: text("observation", { mode: "json" }).notNull(),
    observationId: text("observation_id").notNull(),
    position: integer("position").notNull(),
    runId: text("run_id").notNull(),
    scope: text("scope").notNull(),
  },
  (table) => [
    primaryKey({
      columns: [table.scope, table.runId, table.observationId],
    }),
    index("works_execution_observations_scope_run_position").on(
      table.scope,
      table.runId,
      table.position
    ),
  ]
);

const worksExecutionGaps = sqliteTable(
  "works_execution_gaps",
  {
    gapScope: text("gap_scope").notNull(),
    removed: integer("removed").notNull(),
    scope: text("scope").notNull(),
    through: text("through").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.scope, table.gapScope] })]
);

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
  `CREATE TABLE IF NOT EXISTS "works_executions" (
    "id" text NOT NULL,
    "progress" text,
    "revision" integer NOT NULL,
    "scope" text NOT NULL,
    "updated_at" text,
    PRIMARY KEY ("scope", "id")
  )`,
  `CREATE TABLE IF NOT EXISTS "works_execution_observations" (
    "observation" text NOT NULL,
    "observation_id" text NOT NULL,
    "position" integer NOT NULL,
    "run_id" text NOT NULL,
    "scope" text NOT NULL,
    PRIMARY KEY ("scope", "run_id", "observation_id")
  )`,
  `CREATE INDEX IF NOT EXISTS "works_execution_observations_scope_run_position" ON "works_execution_observations" ("scope", "run_id", "position")`,
  `CREATE TABLE IF NOT EXISTS "works_execution_gaps" (
    "gap_scope" text NOT NULL,
    "removed" integer NOT NULL,
    "scope" text NOT NULL,
    "through" text NOT NULL,
    "updated_at" text NOT NULL,
    PRIMARY KEY ("scope", "gap_scope")
  )`,
] as const;

type StoredAnnex = NonNullable<Awaited<ReturnType<ExecutionStore["get"]>>>;
type Removal = Parameters<ExecutionStore["remove"]>[1][number];

class SqliteExecutionStore implements ExecutionStore {
  readonly #database: SqliteDatabase;
  readonly #scope: string;

  constructor(database: SqliteDatabase, scope: string) {
    this.#database = database;
    this.#scope = scope;
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  async gaps(): Promise<readonly RetentionGap[]> {
    const rows = await this.#database
      .select()
      .from(worksExecutionGaps)
      .where(eq(worksExecutionGaps.scope, this.#scope));
    return rows.map((row) => ({
      removed: row.removed,
      scope: row.gapScope,
      through: row.through,
      updatedAt: row.updatedAt,
    }));
  }

  async get(id: string): Promise<StoredAnnex | undefined> {
    const [annex] = await this.#read([id]);
    return annex;
  }

  list(): Promise<readonly StoredAnnex[]> {
    return this.#read();
  }

  async observe(
    id: string,
    observation: ExecutionObservation,
    updatedAt: string
  ): Promise<void> {
    const kept = structuredClone(observation);
    await this.#database.transaction(async (transaction) => {
      const [last] = await transaction
        .select({
          position: sql<number>`coalesce(max(${worksExecutionObservations.position}), 0)`,
        })
        .from(worksExecutionObservations)
        .where(
          and(
            eq(worksExecutionObservations.scope, this.#scope),
            eq(worksExecutionObservations.runId, id)
          )
        );
      const position = (last?.position ?? 0) + 1;
      await transaction
        .insert(worksExecutionObservations)
        .values({
          observation: kept as unknown,
          observationId: kept.id,
          position,
          runId: id,
          scope: this.#scope,
        })
        .onConflictDoUpdate({
          set: { observation: kept as unknown, position },
          target: [
            worksExecutionObservations.scope,
            worksExecutionObservations.runId,
            worksExecutionObservations.observationId,
          ],
        });
      await this.#touch(transaction, id, { updatedAt });
    });
  }

  async progress(
    id: string,
    progress: JsonValue,
    updatedAt: string
  ): Promise<void> {
    const encoded = JSON.stringify(progress);
    await this.#touch(this.#database, id, { progress: encoded, updatedAt });
  }

  async remove(
    ids: readonly string[],
    removals: readonly Removal[],
    updatedAt: string
  ): Promise<readonly RetentionGap[]> {
    return await this.#database.transaction(async (transaction) => {
      if (ids.length > 0) {
        await transaction
          .delete(worksExecutionObservations)
          .where(
            and(
              eq(worksExecutionObservations.scope, this.#scope),
              inArray(worksExecutionObservations.runId, [...ids])
            )
          );
        await transaction
          .delete(worksExecutions)
          .where(
            and(
              eq(worksExecutions.scope, this.#scope),
              inArray(worksExecutions.id, [...ids])
            )
          );
      }
      const existingRows = await transaction
        .select()
        .from(worksExecutionGaps)
        .where(eq(worksExecutionGaps.scope, this.#scope));
      const next = new Map<string, RetentionGap>(
        existingRows.map((row) => [
          row.gapScope,
          {
            removed: row.removed,
            scope: row.gapScope,
            through: row.through,
            updatedAt: row.updatedAt,
          },
        ])
      );
      for (const { scope, through } of removals) {
        const previous = next.get(scope);
        next.set(scope, {
          removed: (previous?.removed ?? 0) + 1,
          scope,
          through:
            previous && previous.through > through ? previous.through : through,
          updatedAt,
        });
      }
      for (const gap of next.values()) {
        await transaction
          .insert(worksExecutionGaps)
          .values({
            gapScope: gap.scope,
            removed: gap.removed,
            scope: this.#scope,
            through: gap.through,
            updatedAt: gap.updatedAt,
          })
          .onConflictDoUpdate({
            set: {
              removed: gap.removed,
              through: gap.through,
              updatedAt: gap.updatedAt,
            },
            target: [worksExecutionGaps.scope, worksExecutionGaps.gapScope],
          });
      }
      return [...next.values()];
    });
  }

  async #touch(
    executor: Pick<SqliteDatabase, "insert">,
    id: string,
    patch: { readonly progress?: string; readonly updatedAt: string }
  ): Promise<void> {
    await executor
      .insert(worksExecutions)
      .values({
        id,
        ...(patch.progress === undefined ? {} : { progress: patch.progress }),
        revision: 1,
        scope: this.#scope,
        updatedAt: patch.updatedAt,
      })
      .onConflictDoUpdate({
        set: {
          ...(patch.progress === undefined ? {} : { progress: patch.progress }),
          revision: sql`${worksExecutions.revision} + 1`,
          updatedAt: patch.updatedAt,
        },
        target: [worksExecutions.scope, worksExecutions.id],
      });
  }

  async #read(ids?: readonly string[]): Promise<StoredAnnex[]> {
    const executionRows = await this.#database
      .select()
      .from(worksExecutions)
      .where(
        ids === undefined
          ? eq(worksExecutions.scope, this.#scope)
          : and(
              eq(worksExecutions.scope, this.#scope),
              inArray(worksExecutions.id, [...ids])
            )
      );
    if (executionRows.length === 0) {
      return [];
    }
    const observationRows = await this.#database
      .select()
      .from(worksExecutionObservations)
      .where(
        ids === undefined
          ? eq(worksExecutionObservations.scope, this.#scope)
          : and(
              eq(worksExecutionObservations.scope, this.#scope),
              inArray(worksExecutionObservations.runId, [...ids])
            )
      )
      .orderBy(asc(worksExecutionObservations.position));
    const byRun = new Map<string, unknown[]>();
    for (const row of observationRows) {
      const list = byRun.get(row.runId) ?? [];
      list.push(row.observation);
      byRun.set(row.runId, list);
    }
    return executionRows.map((row) => ({
      id: row.id,
      observations: byRun.get(row.id) ?? [],
      ...(row.progress === null
        ? {}
        : { progress: JSON.parse(row.progress) as JsonValue }),
      revision: row.revision,
      ...(row.updatedAt === null ? {} : { updatedAt: row.updatedAt }),
    }));
  }
}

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
  readonly executionStore: ExecutionStore;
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
    executionStore: new SqliteExecutionStore(database, ENGINE_SCOPE),
    runs: new SqliteRunStore(database, ENGINE_SCOPE),
    sessions,
  };
}
