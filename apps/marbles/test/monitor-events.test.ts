import { type MonitorEvent, monitor, observe } from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ChangeRecorder, DatabaseChangeLog } from "~/database/changes";
import {
  defaultWorkspaceTriggers,
  openWorkspaceDatabase,
} from "~/database/managed";
import { initializeDatabase, readDatabase } from "~/database/open";
import { DatabaseTriggerStore } from "~/database/triggers";
import { stateDatabase } from "~/layout";
import type { WorkspaceRecords } from "~/lib/events/records";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import type { Fact } from "~/lib/events/source";
import { MONITORS_KEY } from "~/lib/events/source";
import { rollSchedule } from "~/lib/schedule";
import { MemoryTriggerStore } from "~/lib/schedule/store";
import { type TestEngineOptions, testEngine } from "./helpers/engine";
import { jsonResponse, withGlobalFetch } from "./helpers/fetch";
import { bootMonitorEngine, scheduleOf } from "./helpers/monitors";
import { temporaryDirectory } from "./helpers/temporary";

function customWorkspaceRecords(
  onRecord?: (
    source: string,
    facts: readonly Fact[],
    forward: () => Promise<void>
  ) => Promise<void>
): WorkspaceRecords {
  const inner = new MemoryWorkspaceRecords();
  return {
    claimDelivery: () => inner.claimDelivery(),
    close: () => inner.close(),
    log: inner.log,
    record: (source, facts) => {
      const forward = () => inner.record(source, facts);
      return onRecord === undefined
        ? forward()
        : onRecord(source, facts, forward);
    },
    releaseDelivery: () => inner.releaseDelivery(),
    taskStore: inner.taskStore,
    watch: (listener) => inner.watch(listener),
  };
}

describe("observing monitor failures", () => {
  it.each([
    ["default memory", "default"],
    ["injected memory store", "injected-memory"],
    ["injected custom records", "custom-records"],
    ["the database", "database"],
  ] as const)(
    "emits monitor.failed on each failed poll and monitor.recovered on recovery, with %s",
    async (_label, mode) => {
      const seen: MonitorEvent[] = [];
      const watched = monitor("https://observe.example.test/health")
        .name("health")
        .do(() => undefined);
      const alert = observe(
        monitor,
        (event) => {
          seen.push(event);
        },
        { name: "monitor-alerts" }
      );
      const collected = Catalog.collect([watched, alert]);
      const schedule = scheduleOf(collected, "health");
      withGlobalFetch([
        () => new Response("bad gateway", { status: 502 }),
        () => {
          throw new Error("socket closed");
        },
        jsonResponse({ ok: true }),
      ]);

      let extra: Partial<TestEngineOptions> = {};
      if (mode === "injected-memory") {
        extra = {
          records: new MemoryWorkspaceRecords(),
          triggers: new MemoryTriggerStore(),
        };
      } else if (mode === "custom-records") {
        extra = {
          records: customWorkspaceRecords(),
          triggers: new MemoryTriggerStore(),
        };
      } else if (mode === "database") {
        const state = temporaryDirectory("marbles-mon-observe-");
        const workspaceDb = openWorkspaceDatabase({
          state,
          workspaceId: "test",
        });
        onTestFinished(() => workspaceDb.close().catch(() => undefined));
        extra = {
          records: workspaceDb.records,
          state,
          triggers: workspaceDb.triggers,
        };
      }

      const engine = await bootMonitorEngine({
        catalog: collected,
        ...extra,
      });

      await expect(
        rollSchedule(engine, schedule, { print: () => undefined })
      ).rejects.toThrow("HTTP 502 from https://observe.example.test/health");
      await expect(
        rollSchedule(engine, schedule, { print: () => undefined })
      ).rejects.toThrow("socket closed");
      await expect(
        rollSchedule(engine, schedule, { print: () => undefined })
      ).resolves.toEqual({ value: { changed: true } });

      await vi.waitFor(() => expect(seen).toHaveLength(3), { timeout: 5000 });
      expect(seen[0]).toMatchObject({
        count: 1,
        error: "HTTP 502 from https://observe.example.test/health",
        monitorKey: "health",
        stage: "poll",
        type: "monitor.failed",
      });
      expect(seen[1]).toMatchObject({
        count: 2,
        error: "socket closed",
        monitorKey: "health",
        since: seen[0]?.type === "monitor.failed" ? seen[0].since : "",
        stage: "poll",
        type: "monitor.failed",
      });
      expect(seen[2]).toMatchObject({
        failures: 2,
        monitorKey: "health",
        since: seen[0]?.type === "monitor.failed" ? seen[0].since : "",
        type: "monitor.recovered",
      });
    }
  );

  it("starts with standalone defaultWorkspaceTriggers and default state-backed records and delivers monitor.failed to observers", async () => {
    const root = temporaryDirectory("marbles-mon-standalone-root-");
    const state = temporaryDirectory("marbles-mon-standalone-state-");
    const seen: MonitorEvent[] = [];
    const watched = monitor("https://standalone.example.test/health")
      .name("health")
      .do(() => undefined);
    const alert = observe(
      monitor,
      (event) => {
        seen.push(event);
      },
      { name: "standalone-alerts" }
    );
    const collected = Catalog.collect([watched, alert]);
    const schedule = scheduleOf(collected, "health");
    withGlobalFetch([() => new Response("bad gateway", { status: 502 })]);

    const triggers = defaultWorkspaceTriggers(state, root, "test");
    onTestFinished(() => triggers.close().catch(() => undefined));
    const engine = await bootMonitorEngine({
      catalog: collected,
      root,
      state,
      triggers,
    });

    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).rejects.toThrow("HTTP 502 from https://standalone.example.test/health");

    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5000 });
    expect(seen[0]).toMatchObject({
      count: 1,
      error: "HTTP 502 from https://standalone.example.test/health",
      monitorKey: "health",
      stage: "poll",
      type: "monitor.failed",
    });
  });

  it("persists monitor state across a restart and delivers monitor events when a state directory is paired with custom records", async () => {
    const root = temporaryDirectory("marbles-mon-custom-persist-root-");
    const state = temporaryDirectory("marbles-mon-custom-persist-state-");
    const watched = monitor("https://persist-custom.example.test/health")
      .name("health")
      .do(() => undefined);
    const seenFirst: MonitorEvent[] = [];
    const firstCatalog = Catalog.collect([
      watched,
      observe(
        monitor,
        (event) => {
          seenFirst.push(event);
        },
        { name: "first-alerts" }
      ),
    ]);
    const schedule = scheduleOf(firstCatalog, "health");
    withGlobalFetch([
      () => new Response("service unavailable", { status: 503 }),
      jsonResponse({ ok: true }),
    ]);

    const firstEngine = await bootMonitorEngine({
      catalog: firstCatalog,
      records: customWorkspaceRecords(),
      root,
      state,
    });
    await expect(
      rollSchedule(firstEngine, schedule, { print: () => undefined })
    ).rejects.toThrow(
      "HTTP 503 from https://persist-custom.example.test/health"
    );
    await vi.waitFor(() => expect(seenFirst).toHaveLength(1), {
      timeout: 5000,
    });
    expect(seenFirst[0]).toMatchObject({
      count: 1,
      monitorKey: "health",
      stage: "poll",
      type: "monitor.failed",
    });
    const beforeRestart = await firstEngine.triggers.monitorState("health");
    expect(beforeRestart?.failure?.count).toBe(1);
    await firstEngine.dispose();

    const dbMonitorEvents = await readDatabase(
      stateDatabase(state),
      (database) =>
        new DatabaseChangeLog(database, "test", "reader").read({
          after: 0,
          source: MONITORS_KEY,
        })
    );
    expect(dbMonitorEvents).toEqual([]);

    const seenSecond: MonitorEvent[] = [];
    const secondCatalog = Catalog.collect([
      watched,
      observe(
        monitor,
        (event) => {
          seenSecond.push(event);
        },
        { name: "second-alerts" }
      ),
    ]);
    const secondEngine = await bootMonitorEngine({
      catalog: secondCatalog,
      records: customWorkspaceRecords(),
      root,
      state,
    });
    expect(await secondEngine.triggers.monitorState("health")).toEqual(
      beforeRestart
    );

    await expect(
      rollSchedule(secondEngine, schedule, { print: () => undefined })
    ).resolves.toEqual({ value: { changed: true } });
    await vi.waitFor(() => expect(seenSecond).toHaveLength(1), {
      timeout: 5000,
    });
    expect(seenSecond[0]).toMatchObject({
      failures: 1,
      monitorKey: "health",
      since: beforeRestart?.failure?.since,
      type: "monitor.recovered",
    });
    expect(
      (await secondEngine.triggers.monitorState("health"))?.failure
    ).toBeUndefined();
  });

  it("rejects SQLite triggers paired with custom records at engine setup", async () => {
    const state = temporaryDirectory("marbles-mon-mismatch-");
    const opened = await initializeDatabase(stateDatabase(state));
    const triggers = new DatabaseTriggerStore({
      database: opened.database,
      events: { changes: new ChangeRecorder("test"), kind: "integrated" },
      scope: "test",
    });
    const inner = customWorkspaceRecords();
    let watching = 0;
    const records: WorkspaceRecords = {
      ...inner,
      watch: (listener) => {
        watching += 1;
        const unwatch = inner.watch(listener);
        return () => {
          watching -= 1;
          unwatch();
        };
      },
    };
    onTestFinished(async () => {
      await triggers.close().catch(() => undefined);
      await records.close().catch(() => undefined);
      opened.close();
    });

    expect(() =>
      testEngine({
        print: () => undefined,
        records,
        triggers,
      })
    ).toThrow("different change log than workspace records");
    expect(watching).toBe(0);
  });

  it("rejects standalone SQLite triggers opened on a different workspace database or scope", () => {
    const root = temporaryDirectory("marbles-mon-wrong-db-root-");
    const stateA = temporaryDirectory("marbles-mon-wrong-db-a-");
    const stateB = temporaryDirectory("marbles-mon-wrong-db-b-");
    const otherDatabaseTriggers = defaultWorkspaceTriggers(
      stateB,
      root,
      "test"
    );
    const otherScopeTriggers = defaultWorkspaceTriggers(
      stateA,
      root,
      "other-workspace"
    );
    onTestFinished(async () => {
      await otherDatabaseTriggers.close().catch(() => undefined);
      await otherScopeTriggers.close().catch(() => undefined);
    });

    expect(() =>
      testEngine({
        print: () => undefined,
        root,
        state: stateA,
        triggers: otherDatabaseTriggers,
        workspaceId: "test",
      })
    ).toThrow("different change log than workspace records");

    expect(() =>
      testEngine({
        print: () => undefined,
        root,
        state: stateA,
        triggers: otherScopeTriggers,
        workspaceId: "test",
      })
    ).toThrow("different change log than workspace records");
  });

  it("does not deadlock when custom records consult the trigger store and surfaces a rejecting sink without breaking later polls", async () => {
    const root = temporaryDirectory("marbles-mon-sink-engine-root-");
    const state = temporaryDirectory("marbles-mon-sink-engine-state-");
    const lines: string[] = [];
    const seen: MonitorEvent[] = [];
    const observedCountsInRecord: number[] = [];
    let rejectFirstRecord = true;
    let engineRef: Awaited<ReturnType<typeof bootMonitorEngine>> | undefined;
    const records = customWorkspaceRecords(async (_source, _facts, forward) => {
      const currentState = await engineRef?.triggers.monitorState("health");
      if (currentState?.failure !== undefined) {
        observedCountsInRecord.push(currentState.failure.count);
      }
      if (rejectFirstRecord) {
        rejectFirstRecord = false;
        throw new Error("records sink temporarily unavailable");
      }
      await forward();
    });
    const watched = monitor("https://sink-engine.example.test/health")
      .name("health")
      .do(() => undefined);
    const alert = observe(
      monitor,
      (event) => {
        seen.push(event);
      },
      { name: "sink-engine-alerts" }
    );
    const collected = Catalog.collect([watched, alert]);
    const schedule = scheduleOf(collected, "health");
    withGlobalFetch([
      () => new Response("bad gateway", { status: 502 }),
      () => new Response("service unavailable", { status: 503 }),
    ]);

    engineRef = await bootMonitorEngine({
      catalog: collected,
      print: (line) => lines.push(line),
      records,
      root,
      state,
    });

    await expect(
      rollSchedule(engineRef, schedule, { print: () => undefined })
    ).rejects.toThrow("HTTP 502 from https://sink-engine.example.test/health");
    expect(
      lines.some((line) =>
        line.includes(
          "[monitors] 1 monitor event(s) were not recorded: records sink temporarily unavailable"
        )
      )
    ).toBe(true);
    expect(
      (await engineRef.triggers.monitorState("health"))?.failure?.count
    ).toBe(1);

    await expect(
      rollSchedule(engineRef, schedule, { print: () => undefined })
    ).rejects.toThrow("HTTP 503 from https://sink-engine.example.test/health");
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5000 });
    expect(seen[0]).toMatchObject({
      count: 2,
      error: "HTTP 503 from https://sink-engine.example.test/health",
      monitorKey: "health",
      stage: "poll",
      type: "monitor.failed",
    });
    expect(observedCountsInRecord).toEqual([1, 2]);
  });

  it("emits no monitor events on repeated saveMonitorState writes", async () => {
    const seen: MonitorEvent[] = [];
    const alert = observe(
      monitor,
      (event) => {
        seen.push(event);
      },
      { name: "save-alerts" }
    );
    const engine = await bootMonitorEngine({
      catalog: Catalog.collect([alert]),
    });

    await engine.triggers.transitionMonitor("health", {
      error: new Error("HTTP 503"),
      kind: "fail",
      stage: "poll",
    });
    const saved = await engine.triggers.monitorState("health");
    if (saved === undefined) {
      throw new Error("expected monitor state");
    }
    await engine.triggers.saveMonitorState("health", saved);
    await engine.triggers.saveMonitorState("health", saved);
    await engine.triggers.saveMonitorState("health", { observed: {} });
    await engine.triggers.transitionMonitor("sentinel", {
      error: new Error("sentinel"),
      kind: "fail",
      stage: "poll",
    });

    await vi.waitFor(
      () =>
        expect(seen.some((event) => event.monitorKey === "sentinel")).toBe(
          true
        ),
      { timeout: 5000 }
    );
    expect(seen.map((event) => [event.monitorKey, event.type])).toEqual([
      ["health", "monitor.failed"],
      ["sentinel", "monitor.failed"],
    ]);
  });

  it("refuses MemoryWorkspaceRecords.record once closed", async () => {
    const records = new MemoryWorkspaceRecords();
    await records.close();
    await expect(
      records.record(MONITORS_KEY, [
        {
          at: new Date().toISOString(),
          id: "ev-1",
          type: "monitor.failed",
        },
      ])
    ).rejects.toThrow("workspace records are closed");
  });
});
