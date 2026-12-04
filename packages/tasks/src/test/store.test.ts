import { MemoryTaskStore, scopedTaskStore } from "@foundry/tasks/store/memory";
import { SqliteTaskStore } from "@foundry/tasks/store/sqlite";
import { describeTaskStore } from "@foundry/tasks/testing";
import { libsqlDatabases } from "./helpers/sqlite";

describeTaskStore("MemoryTaskStore", () => {
  const store = new MemoryTaskStore();
  return (scope) => scopedTaskStore(store, scope);
});

for (const location of ["memory", "file"] as const) {
  const databases = libsqlDatabases(location);
  describeTaskStore(`SqliteTaskStore on libSQL (${location})`, async () => {
    const database = await databases.open();
    return (scope) => new SqliteTaskStore({ database, scope });
  });
}
