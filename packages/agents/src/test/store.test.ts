import type { SessionStore } from "@foundry/agents";
import type { SessionChangeEvent } from "@foundry/agents/session";
import { MemorySessionStore } from "@foundry/agents/store/memory";
import {
  type SessionDatabase,
  SqliteSessionStore,
  type SqliteSessionStoreOptions,
} from "@foundry/agents/store/sqlite";
import { describeSessionStore } from "@foundry/agents/testing";
import { asc, sql } from "drizzle-orm";
import { integer, sqliteTable, text as text_ } from "drizzle-orm/sqlite-core";
import { libsqlDatabases } from "./helpers/sqlite";

describeSessionStore(
  "MemorySessionStore",
  () => {
    const scopes = new Map<string, SessionStore>();
    return (scope) => {
      const store = scopes.get(scope) ?? new MemorySessionStore();
      scopes.set(scope, store);
      return store;
    };
  },
  { hooked: false }
);

const recordedEvents = sqliteTable("recorded_events", {
  payload: text_("payload", { mode: "json" })
    .$type<SessionChangeEvent>()
    .notNull(),
  seq: integer("seq").primaryKey({ autoIncrement: true }),
});

for (const location of ["memory", "file"] as const) {
  const databases = libsqlDatabases(location);
  const scoped = (
    database: SessionDatabase,
    onCommit?: SqliteSessionStoreOptions["onCommit"]
  ) => {
    const scopes = new Map<string, SessionStore>();
    return (scope: string) => {
      const store =
        scopes.get(scope) ??
        new SqliteSessionStore({
          database,
          scope,
          ...(onCommit ? { onCommit } : {}),
        });
      scopes.set(scope, store);
      return store;
    };
  };
  describeSessionStore(
    `SqliteSessionStore on libSQL (${location})`,
    async () => scoped(await databases.open()),
    {
      hooked: true,
      recording: async () => {
        const database = await databases.open();
        await database.run(
          sql`CREATE TABLE "recorded_events" ("seq" integer PRIMARY KEY AUTOINCREMENT, "payload" text NOT NULL)`
        );
        let failNext = false;
        return {
          failNextCommit: () => {
            failNext = true;
          },
          recorded: async () =>
            (
              await database
                .select()
                .from(recordedEvents)
                .orderBy(asc(recordedEvents.seq))
            ).map((row) => row.payload),
          storage: scoped(database, async (transaction, write) => {
            for (const payload of write.events ?? []) {
              await transaction.insert(recordedEvents).values({ payload });
            }
            if (failNext) {
              failNext = false;
              throw new Error("host refused the commit");
            }
          }),
        };
      },
    }
  );
}
