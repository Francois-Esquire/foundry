import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { ChangeRecorder, DatabaseChangeLog } from "~/database/changes";
import { initializeDatabase } from "~/database/open";
import { DatabaseTriggerStore } from "~/database/triggers";
import { stateDatabase } from "~/layout";
import { MONITORS_KEY } from "~/lib/events/source";
import type { MonitorEvent, TriggerStore } from "~/lib/schedule/store";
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

async function integratedDatabase() {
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
        database: opened.database,
        events: { changes, kind: "integrated" },
        ...(now === undefined ? {} : { now }),
        scope: "ws",
      }),
  };
}

async function externalDatabase() {
  const root = mkdtempSync(join(tmpdir(), "marbles-trigger-store-ext-"));
  const opened = await initializeDatabase(stateDatabase(root));
  const log = new DatabaseChangeLog(opened.database, "ws", "test");
  const recorded: MonitorEvent[] = [];
  return {
    changeLogEvents: () => log.read({ after: 0, source: MONITORS_KEY }),
    async close() {
      opened.close();
      rmSync(root, { force: true, recursive: true });
    },
    events: () => Promise.resolve([...recorded]),
    store: (now?: () => number) =>
      new DatabaseTriggerStore({
        database: opened.database,
        events: {
          kind: "external",
          onEvents: (events) => {
            recorded.push(...events);
          },
        },
        ...(now === undefined ? {} : { now }),
        scope: "ws",
      }),
  };
}

describeTriggerStore("DatabaseTriggerStore (integrated)", integratedDatabase, {
  shared: true,
});

describeTriggerStore("DatabaseTriggerStore (external)", externalDatabase, {
  shared: true,
});

describe("DatabaseTriggerStore (external) change log", () => {
  it("hands monitor events to its sinks and writes none of them to the change log", async () => {
    const fixture = await externalDatabase();
    onTestFinished(() => fixture.close());
    const store = fixture.store();
    onTestFinished(() => store.close().catch(() => undefined));

    await store.transitionMonitor("m", {
      error: new Error("unreachable"),
      kind: "fail",
      stage: "poll",
    });

    expect(await fixture.events()).toMatchObject([
      { count: 1, monitorKey: "m", stage: "poll", type: "monitor.failed" },
    ]);
    expect(await fixture.changeLogEvents()).toEqual([]);
  });
});

describe.each([
  [
    "MemoryTriggerStore",
    async (): Promise<TriggerStore> => {
      const store = new MemoryTriggerStore();
      onTestFinished(() => store.close().catch(() => undefined));
      return store;
    },
  ],
  [
    "DatabaseTriggerStore (external)",
    async (): Promise<TriggerStore> => {
      const root = mkdtempSync(join(tmpdir(), "marbles-trigger-sinks-"));
      const opened = await initializeDatabase(stateDatabase(root));
      const store = new DatabaseTriggerStore({
        database: opened.database,
        events: { kind: "external" },
        scope: "ws",
      });
      onTestFinished(async () => {
        await store.close().catch(() => undefined);
        opened.close();
        rmSync(root, { force: true, recursive: true });
      });
      return store;
    },
  ],
] as const)("external monitor event sinks (%s)", (_label, openStore) => {
  it("runs sinks outside the write queue so reentrant reads/writes never deadlock and slow sinks do not block other calls", async () => {
    const store = await openStore();
    if (store.monitorEvents.kind !== "external") {
      throw new Error("expected external monitor events");
    }
    const observedCounts: number[] = [];
    const releaseFirst = Promise.withResolvers<void>();
    const firstEntered = Promise.withResolvers<void>();
    const delivered: number[] = [];
    let calls = 0;
    store.monitorEvents.observe(async (events) => {
      calls += 1;
      const call = calls;
      const state = await store.monitorState("m");
      const failures = await store.monitorFailures();
      await store.saveMonitorState("audit", {
        observed: { count: state?.failure?.count ?? 0, total: failures.size },
      });
      if (state?.failure !== undefined) {
        observedCounts.push(state.failure.count);
      }
      if (call === 1) {
        firstEntered.resolve();
        await releaseFirst.promise;
      }
      for (const event of events) {
        if (event.type === "monitor.failed") {
          delivered.push(event.count);
        }
      }
    });

    const first = store.transitionMonitor("m", {
      error: new Error("err-1"),
      kind: "fail",
      stage: "poll",
    });
    await firstEntered.promise;

    expect((await store.monitorState("m"))?.failure?.count).toBe(1);
    await store.saveMonitorState("other", { observed: { ok: true } });
    expect(await store.monitorState("other")).toEqual({
      observed: { ok: true },
    });

    const second = store.transitionMonitor("m", {
      error: new Error("err-2"),
      kind: "fail",
      stage: "poll",
    });
    expect((await store.monitorState("m"))?.failure?.count).toBe(2);

    releaseFirst.resolve();
    await Promise.all([first, second]);

    expect(delivered).toEqual([1, 2]);
    expect(observedCounts).toEqual([1, 2]);
    expect(await store.monitorState("audit")).toEqual({
      observed: { count: 2, total: 1 },
    });
  });

  it("surfaces a rejecting sink without starving other sinks or breaking later transitions", async () => {
    const store = await openStore();
    if (store.monitorEvents.kind !== "external") {
      throw new Error("expected external monitor events");
    }
    let failNext = true;
    const healthySeen: number[] = [];
    const flakySeen: number[] = [];
    store.monitorEvents.observe((events) => {
      if (failNext) {
        failNext = false;
        throw new Error("sink exploded");
      }
      for (const event of events) {
        if (event.type === "monitor.failed") {
          flakySeen.push(event.count);
        }
      }
    });
    store.monitorEvents.observe((events) => {
      for (const event of events) {
        if (event.type === "monitor.failed") {
          healthySeen.push(event.count);
        }
      }
    });

    await expect(
      store.transitionMonitor("m", {
        error: new Error("err-1"),
        kind: "fail",
        stage: "poll",
      })
    ).rejects.toThrow("sink exploded");
    expect((await store.monitorState("m"))?.failure?.count).toBe(1);
    expect(healthySeen).toEqual([1]);

    await expect(
      store.transitionMonitor("m", {
        error: new Error("err-2"),
        kind: "fail",
        stage: "poll",
      })
    ).resolves.toMatchObject({
      applied: true,
      state: { failure: { count: 2 } },
    });
    expect(healthySeen).toEqual([1, 2]);
    expect(flakySeen).toEqual([2]);
  });
});
