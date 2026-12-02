import { type MonitorEvent, monitor, observe } from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ChangeRecorder } from "~/database/changes";
import { openWorkspaceDatabase } from "~/database/managed";
import { initializeDatabase } from "~/database/open";
import { DatabaseTriggerStore } from "~/database/triggers";
import { stateDatabase } from "~/layout";
import type { WorkspaceRecords } from "~/lib/events/records";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import { MONITORS_KEY } from "~/lib/events/source";
import { rollSchedule } from "~/lib/schedule";
import { MemoryTriggerStore } from "~/lib/schedule/store";
import { type TestEngineOptions, testEngine } from "./helpers/engine";
import { jsonResponse, withGlobalFetch } from "./helpers/fetch";
import { bootMonitorEngine, scheduleOf } from "./helpers/monitors";
import { temporaryDirectory } from "./helpers/temporary";

function customWorkspaceRecords(): WorkspaceRecords {
  const inner = new MemoryWorkspaceRecords();
  return {
    claimDelivery: () => inner.claimDelivery(),
    close: () => inner.close(),
    log: inner.log,
    record: (source, facts) => inner.record(source, facts),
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

  it("rejects SQLite triggers paired with custom records at engine setup", async () => {
    const state = temporaryDirectory("marbles-mon-mismatch-");
    const opened = await initializeDatabase(stateDatabase(state));
    const triggers = new DatabaseTriggerStore({
      changes: new ChangeRecorder("test"),
      database: opened.database,
      scope: "test",
    });
    const records = customWorkspaceRecords();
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

    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(seen).toHaveLength(1);
    expect(seen[0]?.type).toBe("monitor.failed");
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
