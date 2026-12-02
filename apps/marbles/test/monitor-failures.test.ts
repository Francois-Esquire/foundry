import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type MonitorEvent,
  monitor,
  observe,
  step,
  workflow,
} from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { openWorkspaceDatabase } from "~/database/managed";
import type { AutomationOwner } from "~/lib/automation";
import type { Engine } from "~/lib/engine";
import type { WorkspaceRecords } from "~/lib/events/records";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import { MONITORS_KEY } from "~/lib/events/source";
import { rollSchedule, startPending } from "~/lib/schedule";
import type { MonitorSpec } from "~/lib/schedule/monitor";
import { detector, handlerResponse } from "~/lib/schedule/monitor";
import { MemoryTriggerStore } from "~/lib/schedule/store";
import type { Schedule } from "~/lib/schedule/triggers";
import { hostWorkspace } from "~/workspace/host";
import {
  declared,
  startEngine,
  type TestEngineOptions,
} from "./helpers/engine";
import { jsonResponse, withGlobalFetch } from "./helpers/fetch";
import { occurrencesOf, startScheduler } from "./helpers/schedules";
import { temporaryDirectory } from "./helpers/temporary";

const AUTOMATION_OWNER: AutomationOwner = {
  agentId: "worker",
  sessionId: "session-1",
  source: { definition: "work", path: ["work"], runId: "rn-owner" },
};

function scheduleOf(collected: Catalog, key: string): Schedule {
  const schedule = declared(collected).schedules.get(key);
  if (schedule === undefined) {
    throw new Error(`expected schedule "${key}"`);
  }
  return schedule;
}

describe("monitor launch dispatch and failure lifecycle", () => {
  let root: string;
  const engines: Engine[] = [];
  const cleanups: (() => Promise<void>)[] = [];

  beforeEach(() => {
    root = temporaryDirectory("marbles-mon-lifecycle-");
  });

  afterEach(async () => {
    for (const engine of engines.splice(0)) {
      await engine.dispose().catch(() => undefined);
    }
    for (const cleanup of cleanups.splice(0)) {
      await cleanup().catch(() => undefined);
    }
  });

  async function boot(options: TestEngineOptions): Promise<Engine> {
    const engine = await startEngine({
      print: () => undefined,
      root,
      ...options,
    });
    engines.push(engine);
    return engine;
  }

  it("starts a launch once, and a target that fails is not started again", async () => {
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "guide.md"), "one\n");
    let attempts = 0;
    const ship = step("ship")
      .input(z.object({ task: z.string() }))
      .do((input) => {
        attempts += 1;
        throw new Error(`cannot ship ${input.task}`);
      });
    const watched = monitor("**/*.md").do(({ files }) =>
      ship({}, { task: files?.added[0]?.path ?? "" })
    );
    const collected = Catalog.collect([ship, watched]);
    const [key] = [...collected.monitors.keys()] as [string];
    const schedule = scheduleOf(collected, key);
    const engine = await boot({ catalog: collected, state });

    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).rejects.toThrow("cannot ship guide.md");
    expect(attempts).toBe(1);
    expect((await engine.triggers.monitorState(key))?.pending).toBeUndefined();
    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).resolves.toEqual({ value: { changed: false } });
    expect(attempts).toBe(1);
  });

  it.each([
    ["the database", true],
    ["memory", false],
  ])(
    "drops a launch a monitor left once a schedule is dispatched under its key, kept in %s",
    async (_where, persisted) => {
      const state = persisted
        ? temporaryDirectory("marbles-mon-state-")
        : undefined;
      writeFileSync(join(root, "guide.md"), "one\n");
      let shipped = 0;
      const ship = step("ship").do(() => {
        shipped += 1;
      });
      const tidy = step("tidy").do(() => "tidied");
      const watched = monitor("**/*.md").do(() => undefined);
      const collected = Catalog.collect([ship, tidy, watched]);
      const [key] = [...collected.monitors.keys()] as [string];
      const watching = scheduleOf(collected, key);
      const engine = await boot({
        catalog: collected,
        ...(state === undefined ? {} : { state }),
      });
      await engine.triggers.saveMonitorState(key, {
        observed: {},
        pending: { input: null, workflow: "ship" },
      });
      const scheduled = {
        ...watching,
        kind: "schedule" as const,
        workflow: "tidy",
      };

      await expect(
        rollSchedule(engine, scheduled, { print: () => undefined })
      ).resolves.toEqual({ value: "tidied" });
      expect(shipped).toBe(0);
      expect(await engine.triggers.monitorState(key)).toBeUndefined();
      await expect(
        rollSchedule(engine, watching, { print: () => undefined })
      ).resolves.toEqual({ value: { changed: true } });
      expect(shipped).toBe(0);
    }
  );

  it("fails the monitor's persisted run when a target launch is refused, keeps it pending, and recovers on retry", async () => {
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "guide.md"), "one\n");
    let setups = 0;
    const bodies: string[] = [];
    const ship = step("ship").do(() => {
      bodies.push("shipped");
      return "shipped";
    });
    const flaky = workflow("flaky").do(() => {
      setups += 1;
      if (setups === 1) {
        throw new Error("not yet");
      }
      return ship({});
    });
    let handled = 0;
    const watched = monitor("**/*.md")
      .name("docs")
      .do(() => {
        handled += 1;
        return flaky({});
      });
    const collected = Catalog.collect([ship, flaky, watched]);
    const schedule = scheduleOf(collected, "docs");
    const engine = await boot({ catalog: collected, state });

    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).rejects.toThrow("not yet");

    const monitorRuns = engine.executions
      .list()
      .filter((entry) => entry.name === "docs");
    expect(monitorRuns).toHaveLength(1);
    expect(monitorRuns[0]?.status).toBe("failed");
    expect(monitorRuns[0]?.error?.message).toContain("not yet");
    expect(await engine.triggers.monitorState("docs")).toMatchObject({
      failure: {
        count: 1,
        error: "not yet",
        stage: "launch",
      },
      pending: { workflow: "flaky" },
    });

    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).resolves.toEqual({ value: "shipped" });
    expect(
      (await engine.triggers.monitorState("docs"))?.failure
    ).toBeUndefined();
    expect(handled).toBe(1);
    expect(bodies).toEqual(["shipped"]);
  });

  it("fails one tick and drops a pending launch whose target is no longer registered", async () => {
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "guide.md"), "one\n");
    const watched = monitor("**/*.md")
      .name("docs")
      .do(() => undefined);
    const collected = Catalog.collect([watched]);
    const schedule = scheduleOf(collected, "docs");
    const engine = await boot({ catalog: collected, state });
    await engine.triggers.saveMonitorState("docs", {
      observed: {},
      pending: { input: null, workflow: "gone" },
    });

    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).rejects.toThrow('launch target "gone" is not registered');
    expect(
      engine.executions.list().find((entry) => entry.name === "docs")?.status
    ).toBe("failed");
    expect(await engine.triggers.monitorState("docs")).toMatchObject({
      failure: {
        count: 1,
        stage: "launch",
      },
    });
    expect(
      (await engine.triggers.monitorState("docs"))?.pending
    ).toBeUndefined();

    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).resolves.toEqual({ value: { changed: true } });
    expect(
      (await engine.triggers.monitorState("docs"))?.failure
    ).toBeUndefined();
  });

  it("keeps an unresolved poll failure across a refused and retried repair launch until a good poll", async () => {
    const seen: MonitorEvent[] = [];
    let repairSetups = 0;
    const repaired: number[] = [];
    const repairStep = step("repair-step")
      .input(z.object({ status: z.number() }))
      .do(({ status }) => {
        repaired.push(status);
        return `repaired-${String(status)}`;
      });
    const repair = workflow("repair")
      .input(z.object({ status: z.number() }))
      .do(({ status }) => {
        repairSetups += 1;
        if (repairSetups === 1) {
          throw new Error("repair temporarily unavailable");
        }
        return repairStep({}, { status });
      });
    const watched = monitor("https://repair.example.test/health")
      .name("health")
      .do(({ change }) => {
        if (change.kind === "http" && change.status >= 500) {
          return repair({}, { status: change.status });
        }
      });
    const alert = observe(
      monitor,
      (event) => {
        seen.push(event);
      },
      { name: "alerts" }
    );
    const collected = Catalog.collect([repairStep, repair, watched, alert]);
    const schedule = scheduleOf(collected, "health");
    const { calls } = withGlobalFetch([
      jsonResponse({ ok: false }, 503),
      jsonResponse({ ok: true }, 200),
    ]);
    const engine = await boot({ catalog: collected });

    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).rejects.toThrow("HTTP 503 from https://repair.example.test/health");
    expect(calls).toHaveLength(1);
    const afterFirstTick = await engine.triggers.monitorState("health");
    expect(afterFirstTick).toMatchObject({
      failure: {
        count: 2,
        error: "repair temporarily unavailable",
        stage: "launch",
      },
      pending: { input: { status: 503 }, workflow: "repair" },
      pollFailure: {
        error: "HTTP 503 from https://repair.example.test/health",
      },
    });

    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).resolves.toEqual({ value: "repaired-503" });
    expect(calls).toHaveLength(1);
    expect(repaired).toEqual([503]);
    expect(await engine.triggers.monitorState("health")).toEqual({
      failure: {
        count: 2,
        error: "HTTP 503 from https://repair.example.test/health",
        since: afterFirstTick?.failure?.since,
        stage: "poll",
      },
      observed: afterFirstTick?.observed,
    });

    await vi.waitFor(() => expect(seen).toHaveLength(2), { timeout: 5000 });
    expect(seen.map((event) => event.type)).toEqual([
      "monitor.failed",
      "monitor.failed",
    ]);

    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).resolves.toEqual({ value: { changed: true } });
    expect(calls).toHaveLength(2);
    expect(
      (await engine.triggers.monitorState("health"))?.failure
    ).toBeUndefined();
    await vi.waitFor(() => expect(seen).toHaveLength(3), { timeout: 5000 });
    expect(seen[2]).toMatchObject({
      failures: 2,
      monitorKey: "health",
      since: afterFirstTick?.failure?.since,
      type: "monitor.recovered",
    });
  });

  it("reports the original poll error from rollSchedule even when the repair workflow throws", async () => {
    let repairRuns = 0;
    const repair = step("repair")
      .input(z.object({ status: z.number() }))
      .do(() => {
        repairRuns += 1;
        throw new Error("repair body crashed");
      });
    const watched = monitor("https://poll-err.example.test/health")
      .name("health")
      .do(({ change }) => {
        if (change.kind === "http" && change.status >= 500) {
          return repair({}, { status: change.status });
        }
      });
    const collected = Catalog.collect([repair, watched]);
    const schedule = scheduleOf(collected, "health");
    withGlobalFetch([jsonResponse({ ok: false }, 503)]);
    const engine = await boot({ catalog: collected });

    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).rejects.toThrow("HTTP 503 from https://poll-err.example.test/health");
    expect(repairRuns).toBe(1);
    expect(await engine.triggers.monitorState("health")).toMatchObject({
      failure: {
        count: 1,
        error: "HTTP 503 from https://poll-err.example.test/health",
        stage: "poll",
      },
    });
  });

  it("records a launch refusal and fails the persisted run through the scheduled dispatcher", async () => {
    writeFileSync(join(root, "guide.md"), "one\n");
    const broken = workflow("broken").do(() => {
      throw new Error("dispatcher launch refused");
    });
    const watched = monitor("**/*.md")
      .name("docs")
      .every("1s")
      .do(() => broken({}));
    const collected = Catalog.collect([broken, watched]);
    const engine = await boot({ catalog: collected });
    const scheduler = startScheduler(engine);
    try {
      await vi.waitFor(
        async () => {
          const [first] = await occurrencesOf(engine, "docs");
          expect(first?.state).toMatchObject({
            kind: "settled",
            outcome: "failed",
          });
        },
        { interval: 50, timeout: 10_000 }
      );
    } finally {
      await scheduler.stop();
    }
    const monitorRun = engine.executions
      .list()
      .find((entry) => entry.name === "docs");
    expect(monitorRun?.status).toBe("failed");
    expect(await engine.triggers.monitorState("docs")).toMatchObject({
      failure: {
        error: "dispatcher launch refused",
        stage: "launch",
      },
      pending: { workflow: "broken" },
    });
  }, 15_000);

  it("does not record a launch failure when launch acceptance is cancelled", async () => {
    const controller = new AbortController();
    const ship = workflow("ship").do(() => {
      controller.abort(new Error("cancelled during launch"));
      throw new Error("cancelled during launch");
    });
    const collected = Catalog.collect([ship]);
    const engine = await boot({ catalog: collected });
    await engine.triggers.saveMonitorState("docs", {
      observed: { files: {} },
      pending: { input: {}, workflow: "ship" },
    });

    await expect(
      startPending(
        engine,
        "docs",
        { input: {}, workflow: "ship" },
        controller.signal
      )
    ).rejects.toThrow("cancelled during launch");
    expect(await engine.triggers.monitorState("docs")).toEqual({
      observed: { files: {} },
      pending: { input: {}, workflow: "ship" },
    });
  });

  it("reloads monitor state mid-outage with failure, pending, and pollFailure intact from the database", async () => {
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

    const secondEngine = await boot({ catalog: collected, state });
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
    });
  });

  it("prevents a slow concurrent detector from overwriting a newer observation or pending launch", async () => {
    const triggers = new MemoryTriggerStore();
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
        host: () => ({ root: "/nowhere", triggers }),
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
    await triggers.close();
  });

  it("records a launch failure when an agent-created monitor's target workflow is gone", async () => {
    const state = temporaryDirectory("marbles-mon-auto-");
    const target = step("target").do(() => "ok");
    const first = await startEngine({
      collect: [target],
      print: () => undefined,
      root,
      state,
    });
    const created = await first.automations.create(
      {
        at: "1m",
        key: "watch-docs",
        source: { glob: "**/*.md", kind: "files" },
        workflow: "target",
      },
      AUTOMATION_OWNER
    );
    await first.triggers.saveMonitorState(created.id, {
      observed: {},
      pending: { input: null, workflow: "target" },
    });
    await first.dispose();

    const second = await boot({ collect: [], state });
    const schedules = await second.schedules();
    const automationSchedule = schedules.find(
      (entry) => entry.key === created.id
    );
    if (automationSchedule === undefined) {
      throw new Error("expected agent-created monitor schedule");
    }
    await expect(
      rollSchedule(second, automationSchedule, { print: () => undefined })
    ).rejects.toThrow('Automation target "target" is not registered');
    expect(await second.triggers.monitorState(created.id)).toMatchObject({
      failure: {
        count: 1,
        error: 'Automation target "target" is not registered',
        stage: "launch",
      },
    });
    expect(
      (await second.triggers.monitorState(created.id))?.pending
    ).toBeUndefined();
  });

  it.each([
    ["memory", false],
    ["the database", true],
  ])(
    "runs agent-created HTTP monitors on bad statuses by default, skips target when strict is true, and persists strict in %s",
    async (_where, persisted) => {
      const state = persisted
        ? temporaryDirectory("marbles-mon-auto-strict-")
        : undefined;
      const runs: string[] = [];
      const target = step("handle-http")
        .input(z.object({ label: z.string() }))
        .do(({ label }) => {
          runs.push(label);
          return label;
        });
      let strictDeclaredHandled = 0;
      const anchor = monitor("https://agent-strict.example.test/health")
        .name("declared-strict")
        .strict()
        .do(() => {
          strictDeclaredHandled += 1;
        });
      const collected = Catalog.collect([target, anchor]);
      const firstEngine = await startEngine({
        catalog: collected,
        print: () => undefined,
        root,
        ...(state === undefined ? {} : { state }),
      });
      const tools = firstEngine.automations.tools(AUTOMATION_OWNER);
      expect(tools.create_automation?.description).toContain("strict");
      const defaultMonitor = await firstEngine.automations.create(
        {
          at: "5m",
          input: { label: "default" },
          key: "http-default",
          source: {
            kind: "http",
            url: "https://agent-strict.example.test/default",
          },
          workflow: "handle-http",
        },
        AUTOMATION_OWNER
      );
      const strictMonitor = await firstEngine.automations.create(
        {
          at: "5m",
          input: { label: "strict" },
          key: "http-strict",
          source: {
            kind: "http",
            strict: true,
            url: "https://agent-strict.example.test/strict",
          },
          workflow: "handle-http",
        },
        AUTOMATION_OWNER
      );
      await expect(
        firstEngine.automations.create(
          {
            at: "5m",
            input: { label: "strict" },
            key: "http-strict",
            source: {
              kind: "http",
              url: "https://agent-strict.example.test/strict",
            },
            workflow: "handle-http",
          },
          AUTOMATION_OWNER
        )
      ).rejects.toThrow("different settings");

      let activeEngine = firstEngine;
      if (state === undefined) {
        engines.push(firstEngine);
      } else {
        await firstEngine.dispose();
        activeEngine = await boot({ catalog: collected, state });
      }

      const listed = await activeEngine.automations.list(AUTOMATION_OWNER);
      expect(
        listed.find((entry) => entry.id === strictMonitor.id)?.source
      ).toEqual({
        kind: "http",
        strict: true,
        url: "https://agent-strict.example.test/strict",
      });
      expect(
        listed.find((entry) => entry.id === defaultMonitor.id)?.source
      ).toEqual({
        kind: "http",
        url: "https://agent-strict.example.test/default",
      });

      const schedules = await activeEngine.schedules();
      const declaredSchedule = schedules.find(
        (entry) => entry.key === "declared-strict"
      );
      const defaultSchedule = schedules.find(
        (entry) => entry.key === defaultMonitor.id
      );
      const strictSchedule = schedules.find(
        (entry) => entry.key === strictMonitor.id
      );
      if (!(declaredSchedule && defaultSchedule && strictSchedule)) {
        throw new Error("expected HTTP monitor schedules");
      }

      withGlobalFetch([
        jsonResponse("down", 503),
        jsonResponse("down", 503),
        jsonResponse("down", 503),
        jsonResponse("up", 200),
        jsonResponse("down", 503),
        jsonResponse("up", 200),
      ]);

      await expect(
        rollSchedule(activeEngine, declaredSchedule, {
          print: () => undefined,
        })
      ).rejects.toThrow(
        "HTTP 503 from https://agent-strict.example.test/health"
      );
      expect(strictDeclaredHandled).toBe(0);
      expect(
        (await activeEngine.triggers.monitorState("declared-strict"))?.failure
      ).toMatchObject({ count: 1, stage: "poll" });

      await expect(
        rollSchedule(activeEngine, defaultSchedule, {
          print: () => undefined,
        })
      ).rejects.toThrow(
        "HTTP 503 from https://agent-strict.example.test/default"
      );
      expect(runs).toEqual(["default"]);
      expect(
        (await activeEngine.triggers.monitorState(defaultMonitor.id))?.failure
      ).toMatchObject({ count: 1, stage: "poll" });

      await expect(
        rollSchedule(activeEngine, defaultSchedule, {
          print: () => undefined,
        })
      ).rejects.toThrow(
        "HTTP 503 from https://agent-strict.example.test/default"
      );
      expect(runs).toEqual(["default"]);
      expect(
        (await activeEngine.triggers.monitorState(defaultMonitor.id))?.failure
      ).toMatchObject({ count: 2, stage: "poll" });

      await expect(
        rollSchedule(activeEngine, defaultSchedule, {
          print: () => undefined,
        })
      ).resolves.toEqual({ value: "default" });
      expect(runs).toEqual(["default", "default"]);
      expect(
        (await activeEngine.triggers.monitorState(defaultMonitor.id))?.failure
      ).toBeUndefined();

      await expect(
        rollSchedule(activeEngine, strictSchedule, {
          print: () => undefined,
        })
      ).rejects.toThrow(
        "HTTP 503 from https://agent-strict.example.test/strict"
      );
      expect(runs).toEqual(["default", "default"]);
      expect(
        (await activeEngine.triggers.monitorState(strictMonitor.id))?.failure
      ).toMatchObject({ count: 1, stage: "poll" });

      await expect(
        rollSchedule(activeEngine, strictSchedule, {
          print: () => undefined,
        })
      ).resolves.toEqual({ value: "strict" });
      expect(runs).toEqual(["default", "default", "strict"]);
      expect(
        (await activeEngine.triggers.monitorState(strictMonitor.id))?.failure
      ).toBeUndefined();
    }
  );
});

describe("observing monitor failures", () => {
  const engines: Engine[] = [];
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const engine of engines.splice(0)) {
      await engine.dispose().catch(() => undefined);
    }
    for (const cleanup of cleanups.splice(0)) {
      await cleanup().catch(() => undefined);
    }
  });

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
        const inner = new MemoryWorkspaceRecords();
        const customRecords: WorkspaceRecords = {
          claimDelivery: () => inner.claimDelivery(),
          close: () => inner.close(),
          log: inner.log,
          record: (source, facts) => inner.record(source, facts),
          releaseDelivery: () => inner.releaseDelivery(),
          taskStore: inner.taskStore,
          watch: (listener) => inner.watch(listener),
        };
        extra = {
          records: customRecords,
          triggers: new MemoryTriggerStore(),
        };
      } else if (mode === "database") {
        const state = temporaryDirectory("marbles-mon-observe-");
        const workspaceDb = openWorkspaceDatabase({
          state,
          workspaceId: "test",
        });
        cleanups.push(() => workspaceDb.close());
        extra = {
          records: workspaceDb.records,
          state,
          triggers: workspaceDb.triggers,
        };
      }

      const engine = await startEngine({
        catalog: collected,
        print: () => undefined,
        ...extra,
      });
      engines.push(engine);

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

describe("host workspace monitor visibility", () => {
  it("surfaces failing declared and agent-created monitors on describe and snapshot, and makes read errors visible", async () => {
    const root = temporaryDirectory("marbles-mon-host-");
    const state = temporaryDirectory("marbles-mon-host-state-");
    const artifacts = temporaryDirectory("marbles-mon-host-artifacts-");
    const source = join(root, "marbles.ts");
    writeFileSync(
      source,
      `import { monitor, step } from "@foundry.sh/marbles";
export const handle = step("handle").do(() => "ok");
export const apiHealth = monitor("https://host.example.test/health")
  .name("api-health")
  .do(() => undefined);
`
    );
    withGlobalFetch(() =>
      Promise.resolve(new Response("down", { status: 503 }))
    );
    const host = await hostWorkspace({
      artifacts,
      print: () => undefined,
      source,
      state,
    });
    try {
      await expect(host.roll("api-health")).rejects.toThrow(
        "HTTP 503 from https://host.example.test/health"
      );
      const automation = await host.engine.automations.create(
        {
          at: "5m",
          key: "agent-health",
          source: {
            kind: "http",
            url: "https://host.example.test/health",
          },
          workflow: "handle",
        },
        AUTOMATION_OWNER
      );
      await expect(host.roll(automation.id)).rejects.toThrow(
        "HTTP 503 from https://host.example.test/health"
      );

      const described = await host.describe();
      expect(described.monitors).toContainEqual(
        expect.objectContaining({
          failure: {
            count: 1,
            error: "HTTP 503 from https://host.example.test/health",
            since: expect.any(String),
            stage: "poll",
          },
          key: "api-health",
        })
      );
      expect(described.monitors).toContainEqual(
        expect.objectContaining({
          failure: {
            count: 1,
            error: "HTTP 503 from https://host.example.test/health",
            since: expect.any(String),
            stage: "poll",
          },
          key: automation.id,
          label: "agent-health",
        })
      );

      const snapshot = await host.snapshot();
      expect(snapshot.triggers).toContainEqual(
        expect.objectContaining({
          failure: {
            count: 1,
            error: "HTTP 503 from https://host.example.test/health",
            since: expect.any(String),
            stage: "poll",
          },
          id: "api-health",
          status: "failed",
        })
      );
      expect(snapshot.triggers).toContainEqual(
        expect.objectContaining({
          failure: {
            count: 1,
            error: "HTTP 503 from https://host.example.test/health",
            since: expect.any(String),
            stage: "poll",
          },
          id: automation.id,
          status: "failed",
        })
      );

      const spy = vi
        .spyOn(host.engine.triggers, "monitorState")
        .mockRejectedValue(new Error("trigger table unreadable"));
      try {
        await expect(host.describe()).rejects.toThrow(
          "trigger table unreadable"
        );
        const degraded = await host.snapshot();
        expect(degraded.diagnostics).toContainEqual(
          expect.objectContaining({
            level: "error",
            message: expect.stringContaining(
              "[monitors] could not be read: Error: trigger table unreadable"
            ),
          })
        );
      } finally {
        spy.mockRestore();
      }
    } finally {
      await host.close();
    }
  });
});
