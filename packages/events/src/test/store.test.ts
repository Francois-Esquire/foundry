import { MemoryDeliveryStore } from "@foundry/events/host";
import { DatabaseDeliveryStore } from "@foundry/events/store/sqlite";
import { eventTables } from "@foundry/events/store/tables";
import { describeDeliveryStore } from "@foundry/events/testing";
import { libsqlDatabases } from "@foundry/lib/testing";

describeDeliveryStore("memory", () => new MemoryDeliveryStore());
const files = libsqlDatabases("file", {
  name: "delivery",
  tables: eventTables,
});
describeDeliveryStore("sqlite", async () => {
  const database = await files.open();
  return {
    forScope: (scope, options) =>
      new DatabaseDeliveryStore({ database, scope, ...options }),
  };
});
