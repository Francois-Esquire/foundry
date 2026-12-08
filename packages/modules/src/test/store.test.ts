import type { ModuleStore } from "@foundry/modules/store";
import { MemoryModuleStore } from "@foundry/modules/store/memory";
import { SqliteModuleStore } from "@foundry/modules/store/sqlite";
import { describeModuleStore } from "@foundry/modules/testing";
import { libsqlDatabases } from "./helpers/sqlite";

describeModuleStore("MemoryModuleStore", () => {
  const stores = new Map<string, ModuleStore>();
  return (scope) => {
    const store = stores.get(scope) ?? new MemoryModuleStore();
    stores.set(scope, store);
    return store;
  };
});

for (const location of ["memory", "file"] as const) {
  const databases = libsqlDatabases(location);
  describeModuleStore(`SqliteModuleStore on libSQL (${location})`, async () => {
    const database = await databases.open();
    return (scope) => new SqliteModuleStore({ database, scope });
  });
}
