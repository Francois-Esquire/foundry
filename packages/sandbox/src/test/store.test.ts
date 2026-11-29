import type { ContainerStore } from "@foundry/sandbox/store";
import { MemoryContainerStore } from "@foundry/sandbox/store/memory";
import { SqliteContainerStore } from "@foundry/sandbox/store/sqlite";
import { describeContainerStore } from "@foundry/sandbox/testing";
import { sql } from "drizzle-orm";
import { libsqlDatabases } from "./helpers/sqlite";

describeContainerStore(
  "memory",
  () => {
    const stores = new Map<string, ContainerStore>();
    return (scope) => {
      const store = stores.get(scope) ?? new MemoryContainerStore();
      stores.set(scope, store);
      return store;
    };
  },
  { hooked: false }
);

for (const location of ["memory", "file"] as const) {
  const databases = libsqlDatabases(location);
  describeContainerStore(
    `SQLite on libSQL (${location})`,
    async () => {
      const database = await databases.open();
      return (scope) => new SqliteContainerStore({ database, scope });
    },
    {
      hooked: true,
      recording: async () => {
        const database = await databases.open();
        await database.run(
          sql`CREATE TABLE "recorded_events" ("seq" integer PRIMARY KEY AUTOINCREMENT, "payload" text NOT NULL)`
        );
        let failNext = false;
        const stores = new Map<string, ContainerStore>();
        return {
          failNextCommit: () => {
            failNext = true;
          },
          recorded: async () =>
            (
              await database.all<{ payload: string }>(
                sql`SELECT "payload" FROM "recorded_events" ORDER BY "seq"`
              )
            ).map((row) => JSON.parse(row.payload)),
          stores: (scope) => {
            const store =
              stores.get(scope) ??
              new SqliteContainerStore({
                database,
                onCommit: async (transaction, write) => {
                  for (const event of write.events ?? []) {
                    await transaction.run(
                      sql`INSERT INTO "recorded_events" ("payload") VALUES (${JSON.stringify(event)})`
                    );
                  }
                  if (failNext) {
                    failNext = false;
                    throw new Error("host refused the commit");
                  }
                },
                scope,
              });
            stores.set(scope, store);
            return store;
          },
        };
      },
    }
  );
}
