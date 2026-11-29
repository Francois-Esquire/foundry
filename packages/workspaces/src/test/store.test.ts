import type { WorkspaceEvent } from "@foundry/workspaces";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import {
  SqliteWorkspaceStore,
  type WorkspaceDatabase,
} from "@foundry/workspaces/store/sqlite";
import {
  describeWorkspaceStore,
  type RecordingWorkspaceStores,
} from "@foundry/workspaces/testing";
import { asc, sql } from "drizzle-orm";
import {
  integer,
  sqliteTable,
  text as textColumn,
} from "drizzle-orm/sqlite-core";
import { libsqlDatabases } from "./helpers/sqlite";

describeWorkspaceStore(
  "MemoryWorkspaceStore",
  () => {
    const scoped = new Map<string, MemoryWorkspaceStore>();
    return (scope) => {
      const store = scoped.get(scope) ?? new MemoryWorkspaceStore();
      scoped.set(scope, store);
      return store;
    };
  },
  { hooked: false }
);

const recordedEvents = sqliteTable("recorded_events", {
  payload: textColumn("payload", { mode: "json" })
    .$type<WorkspaceEvent>()
    .notNull(),
  seq: integer("seq").primaryKey({ autoIncrement: true }),
});

async function recordingStores(
  database: WorkspaceDatabase
): Promise<RecordingWorkspaceStores> {
  await database.run(
    sql`CREATE TABLE "recorded_events" ("seq" integer PRIMARY KEY AUTOINCREMENT, "payload" text NOT NULL)`
  );
  const failing: { next: boolean } = { next: false };
  return {
    failNextCommit: () => {
      failing.next = true;
    },
    recorded: async () =>
      (
        await database
          .select()
          .from(recordedEvents)
          .orderBy(asc(recordedEvents.seq))
      ).map((row) => row.payload),
    stores: (scope) =>
      new SqliteWorkspaceStore({
        database,
        onCommit: async (transaction, write) => {
          for (const payload of write.events ?? []) {
            await transaction.insert(recordedEvents).values({ payload });
          }
          if (failing.next) {
            failing.next = false;
            throw new Error("host refused the commit");
          }
        },
        scope,
      }),
  };
}

for (const location of ["memory", "file"] as const) {
  const databases = libsqlDatabases(location);
  describeWorkspaceStore(
    `SqliteWorkspaceStore on libSQL (${location})`,
    async () => {
      const database = await databases.open();
      return (scope) => new SqliteWorkspaceStore({ database, scope });
    },
    {
      hooked: true,
      recording: async () => recordingStores(await databases.open()),
    }
  );
}
