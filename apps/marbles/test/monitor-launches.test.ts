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
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { rollSchedule, startPending } from "~/lib/schedule";
import { testEngine } from "./helpers/engine";
import { jsonResponse, withGlobalFetch } from "./helpers/fetch";
import {
  AUTOMATION_OWNER,
  bootMonitorEngine,
  scheduleOf,
} from "./helpers/monitors";
import { occurrencesOf, startScheduler } from "./helpers/schedules";
import { temporaryDirectory } from "./helpers/temporary";

describe("monitor launch dispatch and failure lifecycle", () => {
  let root: string;

  beforeEach(() => {
    root = temporaryDirectory("marbles-mon-lifecycle-");
  });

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
    const engine = await bootMonitorEngine({ catalog: collected, root, state });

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
      const engine = await bootMonitorEngine({
        catalog: collected,
        root,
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

  it("fails the monitor's persisted run when a target launch is refused, keeps it pending, and clears quietly on retry without emitting recovery", async () => {
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "guide.md"), "one\n");
    const seen: MonitorEvent[] = [];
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
    const alert = observe(
      monitor,
      (event) => {
        seen.push(event);
      },
      { name: "alerts" }
    );
    const collected = Catalog.collect([ship, flaky, watched, alert]);
    const schedule = scheduleOf(collected, "docs");
    const engine = await bootMonitorEngine({ catalog: collected, root, state });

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

    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 5000 });
    expect(seen[0]).toMatchObject({
      count: 1,
      error: "not yet",
      monitorKey: "docs",
      stage: "launch",
      type: "monitor.failed",
    });

    await expect(
      rollSchedule(engine, schedule, { print: () => undefined })
    ).resolves.toEqual({ value: { changed: false } });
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
      ["docs", "monitor.failed"],
      ["sentinel", "monitor.failed"],
    ]);
  });

  it("fails one tick and drops a pending launch whose target is no longer registered", async () => {
    const state = temporaryDirectory("marbles-mon-state-");
    writeFileSync(join(root, "guide.md"), "one\n");
    const watched = monitor("**/*.md")
      .name("docs")
      .do(() => undefined);
    const collected = Catalog.collect([watched]);
    const schedule = scheduleOf(collected, "docs");
    const engine = await bootMonitorEngine({ catalog: collected, root, state });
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
    const engine = await bootMonitorEngine({ catalog: collected, root });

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
      pollFailure: afterFirstTick?.pollFailure,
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
    expect(
      (await engine.triggers.monitorState("health"))?.pollFailure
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
    const engine = await bootMonitorEngine({ catalog: collected, root });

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
      pollFailure: {
        error: "HTTP 503 from https://poll-err.example.test/health",
      },
    });
  });

  it("records a launch refusal and settles the scheduled dispatch occurrence as failed", async () => {
    writeFileSync(join(root, "guide.md"), "one\n");
    const broken = workflow("broken").do(() => {
      throw new Error("dispatcher launch refused");
    });
    const watched = monitor("**/*.md")
      .name("docs")
      .every("1s")
      .do(() => broken({}));
    const collected = Catalog.collect([broken, watched]);
    const engine = await bootMonitorEngine({ catalog: collected, root });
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

  it("rejects launch acceptance explicitly on an unstarted engine", async () => {
    const engine = testEngine({ print: () => undefined, root });
    try {
      const acceptLaunch = engine.bindings.host?.acceptLaunch;
      expect(acceptLaunch).toBeDefined();
      await expect(
        acceptLaunch?.("docs", { input: {}, workflow: "ship" })
      ).rejects.toThrow("the engine has not started");
    } finally {
      await engine.dispose();
    }
  });

  it("evicts an untaken monitor launch after a direct launch outside the dispatcher settles", async () => {
    writeFileSync(join(root, "guide.md"), "one\n");
    const ship = step("ship").do(() => "shipped");
    const watched = monitor("**/*.md")
      .name("docs")
      .do(() => ship({}));
    const collected = Catalog.collect([ship, watched]);
    const engine = await bootMonitorEngine({ catalog: collected, root });

    const started = await engine.launch("docs", {});
    await started.result;
    expect(engine.hasMonitorLaunch(started.id)).toBe(true);
    await vi.waitFor(() =>
      expect(engine.hasMonitorLaunch(started.id)).toBe(false)
    );
    expect(engine.takeMonitorLaunch(started.id)).toBeUndefined();
  });

  it("does not record a launch failure when launch acceptance is cancelled", async () => {
    const controller = new AbortController();
    const ship = workflow("ship").do(() => {
      controller.abort(new Error("cancelled during launch"));
      throw new Error("cancelled during launch");
    });
    const collected = Catalog.collect([ship]);
    const engine = await bootMonitorEngine({ catalog: collected, root });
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

  it("records a launch failure when an agent-created monitor's target workflow is gone", async () => {
    const state = temporaryDirectory("marbles-mon-auto-");
    const target = step("target").do(() => "ok");
    const first = await bootMonitorEngine({ collect: [target], root, state });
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

    const second = await bootMonitorEngine({ collect: [], root, state });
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
      const firstEngine = await bootMonitorEngine({
        catalog: collected,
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
      if (state !== undefined) {
        await firstEngine.dispose();
        activeEngine = await bootMonitorEngine({
          catalog: collected,
          root,
          state,
        });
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
