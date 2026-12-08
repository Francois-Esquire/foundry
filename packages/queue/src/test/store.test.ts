import { makeSqliteQueueStore } from "@foundry/queue/store/sqlite";
import { describeQueueStore } from "@foundry/queue/testing";
import { memoryStore } from "./helpers/queue";
import { libsqlDatabases } from "./helpers/sqlite";

const sqlite = libsqlDatabases("memory");

describeQueueStore("MemoryQueueStore", memoryStore);

describeQueueStore("SqliteQueueStore", async () =>
  makeSqliteQueueStore({ database: await sqlite.open(), scope: "contract" })
);

describeQueueStore(
  "SqliteQueueStore without a watermark",
  async () =>
    makeSqliteQueueStore({
      database: await sqlite.open(),
      scope: "contract",
      watermark: false,
    }),
  { watermark: false }
);
