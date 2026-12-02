import type { Occurrence, Schedule, ScheduleCursor } from "@foundry/scheduling";
import { afterEach, describe, expect, it } from "vitest";
import { runStoreEffect as run } from "~/lib/runs/records";
import type {
  MonitorEvent,
  MonitorState,
  TriggerStore,
} from "~/lib/schedule/store";
import { NotStorableError } from "~/state/json";

export interface TriggerStoreFixture {
  close(): Promise<void>;
  events?(): Promise<readonly MonitorEvent[]>;
  store(now?: () => number): TriggerStore;
}

const SCHEDULE: Schedule = {
  cadence: { afterSettleMs: 60_000, kind: "delay" },
  createdAt: 1000,
  id: "s",
  misfire: "run-once",
  overlap: "skip",
  state: "active",
  target: {
    handler: { name: "tidy" },
    input: { input: null, kind: "schedule", label: "tidy" },
  },
};

const CURSOR: ScheduleCursor = { nextDueAt: 61_000, scheduleId: "s" };

const OCCURRENCE: Occurrence = {
  id: "s:61000",
  scheduledFor: 61_000,
  scheduleId: "s",
  state: {
    jobId: "rn-1",
    kind: "settled",
    outcome: "complete",
    settledAt: 62_000,
  },
};

export function describeTriggerStore(
  name: string,
  open: () => Promise<TriggerStoreFixture>,
  { shared }: { readonly shared: boolean }
): void {
  describe(name, () => {
    let fixture: TriggerStoreFixture | undefined;
    const made: TriggerStore[] = [];
    const store = async (now?: () => number) => {
      fixture ??= await open();
      const triggers = fixture.store(now);
      made.push(triggers);
      return triggers;
    };

    afterEach(async () => {
      for (const triggers of made.splice(0)) {
        await triggers.close().catch(() => undefined);
      }
      await fixture?.close();
      fixture = undefined;
    });

    it("keeps each schedule, its cursor and its occurrences in its schedule store", async () => {
      const schedules = await (await store()).schedules();
      await run(
        schedules.commit({
          cursors: [CURSOR],
          occurrences: [OCCURRENCE],
          schedules: [SCHEDULE],
        })
      );
      expect(await run(schedules.getSchedule("s"))).toEqual(SCHEDULE);
      expect(await run(schedules.getCursor("s"))).toEqual(CURSOR);
      expect(await run(schedules.latestOccurrence("s"))).toEqual(OCCURRENCE);
      expect(await run(schedules.getSchedule("t"))).toBeUndefined();
    });

    it.runIf(shared)(
      "shares one workspace's schedule store between engines",
      async () => {
        const first = await (await store()).schedules();
        await run(first.commit({ cursors: [CURSOR], schedules: [SCHEDULE] }));
        const second = await (await store()).schedules();
        expect(await run(second.listSchedules)).toEqual([SCHEDULE]);
        expect(await run(second.getCursor("s"))).toEqual(CURSOR);
      }
    );

    it("keeps a monitor's state whole, clears pending launch without losing failure, and emits no events on plain saves", async () => {
      const triggers = await store();
      const failure = {
        count: 2,
        error: "HTTP 503 from https://example.test",
        since: "2026-11-15T12:00:00.000Z",
        stage: "poll" as const,
      };
      const pollFailure = {
        error: "HTTP 503 from https://example.test",
        since: "2026-11-15T12:00:00.000Z",
      };
      expect(await triggers.monitorState("m")).toBeUndefined();
      await triggers.saveMonitorState("m", {
        failure,
        observed: { files: { "a.md": "hash" } },
        pending: { input: { task: "a" }, workflow: "ship" },
        pollFailure,
      });
      await triggers.saveMonitorState("m", {
        failure,
        observed: { files: { "a.md": "hash" } },
        pending: { input: { task: "a" }, workflow: "ship" },
        pollFailure,
      });
      expect(await triggers.monitorState("m")).toEqual({
        failure,
        observed: { files: { "a.md": "hash" } },
        pending: { input: { task: "a" }, workflow: "ship" },
        pollFailure,
      });
      await triggers.clearPendingLaunch("m");
      await triggers.clearPendingLaunch("never-seen");
      expect(await triggers.monitorState("m")).toEqual({
        failure,
        observed: { files: { "a.md": "hash" } },
        pollFailure,
      });
      expect(await triggers.monitorState("never-seen")).toBeUndefined();
      await triggers.saveMonitorState("m", { observed: { files: {} } });
      expect(await triggers.monitorState("m")).toEqual({
        observed: { files: {} },
      });
      if (fixture?.events !== undefined) {
        expect(await fixture.events()).toEqual([]);
      }
    });

    it("lists only failing monitors in one bulk read", async () => {
      const triggers = await store();
      await triggers.saveMonitorState("healthy", { observed: { v: 1 } });
      await triggers.transitionMonitor("broken", {
        error: new Error("HTTP 502"),
        kind: "fail",
        stage: "poll",
      });
      const failures = await triggers.monitorFailures();
      expect([...failures.keys()]).toEqual(["broken"]);
      expect(failures.get("broken")).toMatchObject({
        count: 1,
        error: "HTTP 502",
        stage: "poll",
      });
    });

    it("applies concurrent failure transitions atomically without losing counts or replacing since", async () => {
      let tick = Date.parse("2026-11-15T12:00:00.000Z");
      const triggers = await store(() => {
        tick += 1000;
        return tick;
      });
      await Promise.all([
        triggers.transitionMonitor("m-race", {
          error: new Error("err-1"),
          kind: "fail",
          stage: "poll",
        }),
        triggers.transitionMonitor("m-race", {
          error: new Error("err-2"),
          kind: "fail",
          stage: "poll",
        }),
        triggers.transitionMonitor("m-race", {
          error: new Error("err-3"),
          kind: "fail",
          stage: "poll",
        }),
      ]);
      const state = await triggers.monitorState("m-race");
      expect(state?.failure?.count).toBe(3);
      expect(state?.failure?.since).toBe("2026-11-15T12:00:01.000Z");
      if (fixture?.events !== undefined) {
        const events = await fixture.events();
        expect(events).toHaveLength(3);
        expect(
          events.map((event) =>
            event.type === "monitor.failed" ? event.count : 0
          )
        ).toEqual([1, 2, 3]);
        expect(
          events.every((event) => event.since === "2026-11-15T12:00:01.000Z")
        ).toBe(true);
      }
    });

    it("preserves an unresolved poll failure across launch failure and retry until a good poll", async () => {
      let now = Date.parse("2026-11-15T12:00:00.000Z");
      const triggers = await store(() => now);
      await triggers.transitionMonitor("m-mix", {
        error: new Error("HTTP 503"),
        expectedObserved: {},
        kind: "fail",
        observed: { hash: "h-503" },
        pending: { input: null, workflow: "repair" },
        stage: "poll",
      });
      now = Date.parse("2026-11-15T12:01:00.000Z");
      await triggers.transitionMonitor("m-mix", {
        error: new Error("launch refused"),
        kind: "fail",
        stage: "launch",
      });
      expect(await triggers.monitorState("m-mix")).toEqual({
        failure: {
          count: 2,
          error: "launch refused",
          since: "2026-11-15T12:00:00.000Z",
          stage: "launch",
        },
        observed: { hash: "h-503" },
        pending: { input: null, workflow: "repair" },
        pollFailure: {
          error: "HTTP 503",
          since: "2026-11-15T12:00:00.000Z",
        },
      });
      now = Date.parse("2026-11-15T12:02:00.000Z");
      await triggers.transitionMonitor("m-mix", {
        kind: "launch-succeeded",
      });
      expect(await triggers.monitorState("m-mix")).toEqual({
        failure: {
          count: 2,
          error: "HTTP 503",
          since: "2026-11-15T12:00:00.000Z",
          stage: "poll",
        },
        observed: { hash: "h-503" },
        pollFailure: {
          error: "HTTP 503",
          since: "2026-11-15T12:00:00.000Z",
        },
      });
      now = Date.parse("2026-11-15T12:03:00.000Z");
      await triggers.transitionMonitor("m-mix", {
        expectedObserved: { hash: "h-503" },
        kind: "poll-succeeded",
        observed: { hash: "h-200" },
      });
      expect(await triggers.monitorState("m-mix")).toEqual({
        observed: { hash: "h-200" },
      });
      if (fixture?.events !== undefined) {
        const events = await fixture.events();
        expect(events.map((event) => event.type)).toEqual([
          "monitor.failed",
          "monitor.failed",
          "monitor.recovered",
        ]);
        expect(events[2]).toMatchObject({
          failures: 2,
          since: "2026-11-15T12:00:00.000Z",
          type: "monitor.recovered",
        });
      }
    });

    it("clears a standalone launch failure quietly without emitting recovery", async () => {
      const triggers = await store();
      await triggers.transitionMonitor("m-standalone", {
        error: new Error("launch refused"),
        kind: "fail",
        pending: { input: null, workflow: "ship" },
        stage: "launch",
      });
      await triggers.transitionMonitor("m-standalone", {
        kind: "launch-succeeded",
      });
      expect(await triggers.monitorState("m-standalone")).toEqual({
        observed: {},
      });
      if (fixture?.events !== undefined) {
        const events = await fixture.events();
        expect(events.map((event) => event.type)).toEqual(["monitor.failed"]);
      }
    });

    it("refuses to overwrite a newer observation or pending launch from a stale snapshot", async () => {
      const triggers = await store();
      await triggers.saveMonitorState("m-stale", {
        observed: { hash: "v2" },
        pending: { input: null, workflow: "ship" },
      });
      const result = await triggers.transitionMonitor("m-stale", {
        expectedObserved: { hash: "v1" },
        kind: "poll-succeeded",
        observed: { hash: "v1-old" },
      });
      expect(result.applied).toBe(false);
      expect(await triggers.monitorState("m-stale")).toEqual({
        observed: { hash: "v2" },
        pending: { input: null, workflow: "ship" },
      });
    });

    it("forgets what a monitor kept under a key", async () => {
      const triggers = await store();
      await triggers.saveMonitorState("m", {
        observed: { files: {} },
        pending: { input: null, workflow: "ship" },
      });
      await triggers.saveMonitorState("kept", { observed: {} });
      await triggers.forgetMonitor("m");
      await triggers.forgetMonitor("never-seen");
      expect(await triggers.monitorState("m")).toBeUndefined();
      expect(await triggers.monitorState("kept")).toEqual({ observed: {} });
    });

    it("refuses, keeping what it had, a monitor state JSON would not give back as it is", async () => {
      const triggers = await store();
      const kept = { observed: { hash: "first" } };
      await triggers.saveMonitorState("m", kept);
      for (const state of [
        {
          observed: { hash: "x" },
          pending: { input: { amount: Number.NaN }, workflow: "flow" },
        },
        { observed: { big: Number.POSITIVE_INFINITY } },
        { observed: { seen: new Date(0) } },
        { observed: { list: [1, undefined] } },
        { observed: {}, pending: { input: 1n, workflow: "flow" } },
      ]) {
        await expect(
          triggers.saveMonitorState("m", state as unknown as MonitorState)
        ).rejects.toThrow(NotStorableError);
      }
      expect(await triggers.monitorState("m")).toEqual(kept);
    });

    it("keeps a monitor state in the form JSON gives back: -0 as 0, a property holding undefined left out", async () => {
      const triggers = await store();
      await triggers.saveMonitorState("m", {
        observed: { gone: undefined, zero: -0 },
        pending: { input: { n: -0, optional: undefined }, workflow: "ship" },
      });
      const kept = await triggers.monitorState("m");
      expect(kept).toEqual({
        observed: { zero: 0 },
        pending: { input: { n: 0 }, workflow: "ship" },
      });
      expect(Object.is(kept?.observed.zero, 0)).toBe(true);
      expect(Object.hasOwn(kept?.observed ?? {}, "gone")).toBe(false);
    });

    it("refuses every call once closed", async () => {
      const triggers = await store();
      await triggers.close();
      await expect(triggers.monitorState("m")).rejects.toThrow();
      await expect(triggers.monitorFailures()).rejects.toThrow();
      await expect(triggers.forgetMonitor("m")).rejects.toThrow();
      await expect(triggers.schedules()).rejects.toThrow();
      await expect(
        triggers.transitionMonitor("m", {
          error: new Error("late"),
          kind: "fail",
          stage: "poll",
        })
      ).rejects.toThrow();
    });
  });
}
