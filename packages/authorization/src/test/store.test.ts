import type { AuthorizationStore } from "@foundry/authorization/store";
import { MemoryAuthorizationStore } from "@foundry/authorization/store/memory";
import { SqliteAuthorizationStore } from "@foundry/authorization/store/sqlite";
import { describeAuthorizationStore } from "@foundry/authorization/testing";
import { libsqlDatabases } from "./helpers/sqlite";

describeAuthorizationStore("MemoryAuthorizationStore", () => {
  const scoped = new Map<string, AuthorizationStore>();
  return (scope) => {
    const store = scoped.get(scope) ?? new MemoryAuthorizationStore();
    scoped.set(scope, store);
    return store;
  };
});

for (const location of ["memory", "file"] as const) {
  const databases = libsqlDatabases(location);
  describeAuthorizationStore(
    `SqliteAuthorizationStore on libSQL (${location})`,
    async () => {
      const database = await databases.open();
      return (scope) => new SqliteAuthorizationStore({ database, scope });
    }
  );
}
