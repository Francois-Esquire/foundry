import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { initializeDatabase } from "~/database/open";
import { marblesMonitorStates } from "~/database/tables";
import { DatabaseTriggerStore, storedSchedules } from "~/database/triggers";
import { stateDatabase } from "~/layout";
import { MemoryTriggerStore } from "~/lib/schedule/store";
import { describeTriggerStore } from "./helpers/trigger-store";

describeTriggerStore(
  "MemoryTriggerStore",
  () =>
    Promise.resolve({
      close: () => Promise.resolve(),
      store: () => new MemoryTriggerStore(),
    }),
  { shared: false }
);

async function database() {
  const root = mkdtempSync(join(tmpdir(), "marbles-trigger-store-"));
  const opened = await initializeDatabase(stateDatabase(root));
  return {
    close() {
      opened.close();
      rmSync(root, { force: true, recursive: true });
      return Promise.resolve();
    },
    store: () =>
      new DatabaseTriggerStore({ database: opened.database, scope: "ws" }),
  };
}

describeTriggerStore("DatabaseTriggerStore", database, { shared: true });

describe("DatabaseTriggerStore corrupt failure degradation", () => {
  it("ignores malformed failure payloads when reading state, failures, and stored schedules", async () => {
    const root = mkdtempSync(join(tmpdir(), "marbles-trigger-corrupt-"));
    const opened = await initializeDatabase(stateDatabase(root));
    const triggers = new DatabaseTriggerStore({
      database: opened.database,
      scope: "ws",
    });
    try {
      await opened.database.run(
        sql`insert into ${marblesMonitorStates} (scope, key, observed, pending, failure) values ('ws', 'm', '{"hash":"h1"}', null, '{"stage":"unknown","count":0}')`
      );
      expect(await triggers.monitorState("m")).toEqual({
        observed: { hash: "h1" },
      });
      expect(await triggers.monitorFailures()).toEqual(new Map());
      expect(await storedSchedules(opened.database, "ws")).toEqual([]);
      await triggers.clearMonitorFailure("m", "poll");
      await triggers.clearMonitorFailure("m");
      expect(await triggers.monitorState("m")).toEqual({
        observed: { hash: "h1" },
      });
    } finally {
      await triggers.close();
      opened.close();
      rmSync(root, { force: true, recursive: true });
    }
  });
});
