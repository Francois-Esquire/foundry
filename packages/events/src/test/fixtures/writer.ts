import { Events } from "@foundry/events";
import { SqliteEventStore } from "@foundry/events/store/sqlite";
import { createClient } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";

const client = createClient({ url: `file:${process.argv[2]}` });
try {
  const store = new SqliteEventStore({
    database: drizzle(client),
    scope: "default",
  });
  await new Events({ store }).emit("sync.started");
} finally {
  client.close();
}
