import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChangeRecorder, DatabaseChangeLog } from "~/database/changes";
import { initializeDatabase } from "~/database/open";
import { DatabaseTriggerStore } from "~/database/triggers";
import { stateDatabase } from "~/layout";
import { MONITORS_KEY } from "~/lib/events/source";
import type { MonitorEvent } from "~/lib/schedule/store";
import { MemoryTriggerStore } from "~/lib/schedule/store";
import { describeTriggerStore } from "./helpers/trigger-store";

describeTriggerStore(
  "MemoryTriggerStore",
  () => {
    const recorded: MonitorEvent[] = [];
    return Promise.resolve({
      close: () => Promise.resolve(),
      events: () => Promise.resolve([...recorded]),
      store: (now) =>
        new MemoryTriggerStore({
          ...(now === undefined ? {} : { now }),
          onEvents: (events) => {
            recorded.push(...events);
          },
        }),
    });
  },
  { shared: false }
);

async function database() {
  const root = mkdtempSync(join(tmpdir(), "marbles-trigger-store-"));
  const opened = await initializeDatabase(stateDatabase(root));
  const changes = new ChangeRecorder("ws");
  const log = new DatabaseChangeLog(opened.database, "ws", "test");
  return {
    close() {
      opened.close();
      rmSync(root, { force: true, recursive: true });
      return Promise.resolve();
    },
    events: async () =>
      (await log.read({ after: 0, source: MONITORS_KEY })).map(
        (entry) => entry.fact as MonitorEvent
      ),
    store: (now?: () => number) =>
      new DatabaseTriggerStore({
        changes,
        database: opened.database,
        ...(now === undefined ? {} : { now }),
        scope: "ws",
      }),
  };
}

describeTriggerStore("DatabaseTriggerStore", database, { shared: true });
