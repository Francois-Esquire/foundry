import type { TaskStore } from "@foundry/tasks/store";
import { MemoryTaskStore } from "@foundry/tasks/store/memory";
import { SqliteTaskStore } from "@foundry/tasks/store/sqlite";
import { describeTaskStore } from "@foundry/tasks/testing";
import { libsqlDatabases } from "./helpers/sqlite";

describeTaskStore("MemoryTaskStore", () => {
  const root = new MemoryTaskStore();
  const scoped = new Map<string, TaskStore>();
  return (scope) => {
    const store = scoped.get(scope) ?? root.forScope(scope);
    scoped.set(scope, store);
    return store;
  };
});

for (const location of ["memory", "file"] as const) {
  const databases = libsqlDatabases(location);
  describeTaskStore(`SqliteTaskStore on libSQL (${location})`, async () => {
    const database = await databases.open();
    return (scope) => new SqliteTaskStore({ database, scope });
  });
}
