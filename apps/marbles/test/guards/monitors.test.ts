import { monitor, step, workflow } from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { describe, expect, it, onTestFinished } from "vitest";
import { rollSchedule } from "~/lib/schedule";
import type { MonitorSpec } from "~/lib/schedule/monitor";
import { detector, handlerResponse } from "~/lib/schedule/monitor";
import type { TriggerStore } from "~/lib/schedule/store";
import { MemoryTriggerStore } from "~/lib/schedule/store";
import type { Log } from "~/lib/shared/log";
import { startEngine } from "../helpers/engine";
import { jsonResponse, stubFetch, withGlobalFetch } from "../helpers/fetch";
import {
  bootMonitorEngine,
  openMonitorHost,
  recordingAcceptLaunch,
  scheduleOf,
} from "../helpers/monitors";
import { temporaryDirectory } from "../helpers/temporary";

describe("monitor race, restart, and fault guards", () => {
  it("stops instead of returning a pending launch when aborted while reading monitor state", async () => {
    const env = openMonitorHost("/nowhere");
    const controller = new AbortController();
    const baseTriggers = env.host.triggers;
    await baseTriggers.saveMonitorState("r-pending-abort", {
      observed: { hash: "h1" },
      pending: { input: null, workflow: "ship" },
    });
    const triggers: TriggerStore = {
      clearPendingLaunch: (key) => baseTriggers.clearPendingLaunch(key),
      close: () => baseTriggers.close(),
      forgetMonitor: (key) => baseTriggers.forgetMonitor(key),
      monitorEvents: baseTriggers.monitorEvents,
      monitorFailures: () => baseTriggers.monitorFailures(),
      monitorState: async (key) => {
        const kept = await baseTriggers.monitorState(key);
        controller.abort(new Error("poll cancelled during state read"));
        return kept;
      },
      saveMonitorState: (key, state) =>
        baseTriggers.saveMonitorState(key, state),
      schedules: () => baseTriggers.schedules(),
      transitionMonitor: (key, transition) =>
        baseTriggers.transitionMonitor(key, transition),
    };
    const detect = detector(
      "r-pending-abort",
      { kind: "http", url: "https://example.test" },
      () => undefined,
      {
        host: () => ({ ...env.host, triggers }),
        log: env.log as Log,
        signal: controller.signal,
      }
    );

    await expect(detect({})).rejects.toThrow(
      "poll cancelled during state read"
    );
  });

  it("reloads monitor state mid-outage with failure, pending, and pollFailure intact from the database", async () => {
    const root = temporaryDirectory("marbles-mon-reload-root-");
    const state = temporaryDirectory("marbles-mon-reload-");
    let repairSetups = 0;
    const repairStep = step("repair-step").do(() => "fixed");
    const repair = workflow("repair").do(() => {
      repairSetups += 1;
      if (repairSetups === 1) {
        throw new Error("launch blocked before restart");
      }
      return repairStep({});
    });
    const watched = monitor("https://reload.example.test/health")
      .name("health")
      .do(({ change }) => {
        if (change.kind === "http" && change.status >= 500) {
          return repair({});
        }
      });
    const collected = Catalog.collect([repairStep, repair, watched]);
    const schedule = scheduleOf(collected, "health");
    withGlobalFetch([
      jsonResponse({ ok: false }, 503),
      jsonResponse({ ok: true }, 200),
    ]);

    const firstEngine = await startEngine({
      catalog: collected,
      print: () => undefined,
      root,
      state,
    });
    await expect(
      rollSchedule(firstEngine, schedule, { print: () => undefined })
    ).rejects.toThrow("HTTP 503 from https://reload.example.test/health");
    const beforeRestart = await firstEngine.triggers.monitorState("health");
    await firstEngine.dispose();

    const secondEngine = await bootMonitorEngine({
      catalog: collected,
      root,
      state,
    });
    const reloaded = await secondEngine.triggers.monitorState("health");
    expect(reloaded).toEqual(beforeRestart);
    expect(reloaded).toMatchObject({
      failure: {
        count: 2,
        error: "launch blocked before restart",
        stage: "launch",
      },
      pending: { workflow: "repair" },
      pollFailure: {
        error: "HTTP 503 from https://reload.example.test/health",
      },
    });

    await expect(
      rollSchedule(secondEngine, schedule, { print: () => undefined })
    ).resolves.toEqual({ value: "fixed" });
    expect(await secondEngine.triggers.monitorState("health")).toMatchObject({
      failure: {
        count: 2,
        error: "HTTP 503 from https://reload.example.test/health",
        since: beforeRestart?.failure?.since,
        stage: "poll",
      },
      pollFailure: {
        error: "HTTP 503 from https://reload.example.test/health",
      },
    });
  });

  it("prevents a slow concurrent detector from overwriting a newer observation or pending launch", async () => {
    const triggers = new MemoryTriggerStore();
    onTestFinished(() => triggers.close().catch(() => undefined));
    const { acceptLaunch } = recordingAcceptLaunch();
    const spec: MonitorSpec = {
      kind: "http",
      url: "https://race.example.test",
    };
    const releaseFirst = Promise.withResolvers<Response>();
    let fetchCount = 0;
    const detect = detector(
      "race",
      spec,
      handlerResponse("race", ({ change }) => {
        if (change.kind === "http" && change.current === "v2") {
          return step("ship").do(() => "ok")({});
        }
      }),
      {
        fetch: () => {
          fetchCount += 1;
          if (fetchCount === 1) {
            return releaseFirst.promise;
          }
          return Promise.resolve(jsonResponse("v2")());
        },
        host: () => ({ acceptLaunch, root: "/nowhere", triggers }),
      }
    );

    const slowPoll = detect({});
    await expect(detect({})).resolves.toEqual({
      changed: true,
      launch: { input: null, workflow: "ship" },
    });
    const afterFast = await triggers.monitorState("race");
    expect(afterFast).toMatchObject({
      observed: { current: "v2" },
      pending: { workflow: "ship" },
    });

    releaseFirst.resolve(jsonResponse("v1")());
    await expect(slowPoll).resolves.toEqual({ changed: false });
    expect(await triggers.monitorState("race")).toEqual(afterFast);
  });

  it("fails the run with the original HTTP error and logs a warning when recording the failure throws", async () => {
    const env = openMonitorHost("/nowhere");
    const baseTriggers = env.host.triggers;
    const brokenTriggers: TriggerStore = {
      clearPendingLaunch: (key) => baseTriggers.clearPendingLaunch(key),
      close: () => baseTriggers.close(),
      forgetMonitor: (key) => baseTriggers.forgetMonitor(key),
      monitorEvents: baseTriggers.monitorEvents,
      monitorFailures: () => baseTriggers.monitorFailures(),
      monitorState: (key) => baseTriggers.monitorState(key),
      saveMonitorState: (key, state) =>
        baseTriggers.saveMonitorState(key, state),
      schedules: () => baseTriggers.schedules(),
      transitionMonitor: () => Promise.reject(new Error("disk full")),
    };
    const { fetch } = stubFetch([jsonResponse("error", 500)]);
    const detect = env.detect(
      "r-storage-err",
      { kind: "http", url: "https://example.test" },
      () => undefined,
      {
        fetch,
        host: () => ({ ...env.host, triggers: brokenTriggers }),
      }
    );

    await expect(detect({})).rejects.toThrow(
      "HTTP 500 from https://example.test"
    );
    expect(
      env.lines.some((line) =>
        line.includes(
          "[monitor] r-storage-err failure was not kept: Error: disk full"
        )
      )
    ).toBe(true);
  });
});
