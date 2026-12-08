import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  ScheduleDispatch,
  type Schedule as StoredSchedule,
} from "@foundry/scheduling";
import {
  workflow as defineWorkflow,
  monitor,
  run,
  step,
} from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectInput } from "~/authoring/catalog";
import type { Engine } from "~/lib/engine";
import { feedMetadataOf, listFeedArtifacts } from "~/lib/feed";
import { runStoreEffect } from "~/lib/runs/records";
import type { ScheduledEngine } from "~/lib/schedule";
import { registration } from "~/lib/schedule";
import { ScheduleDispatcher } from "~/lib/schedule/dispatch";
import { MemoryTriggerStore } from "~/lib/schedule/store";
import type { Schedule } from "~/lib/schedule/triggers";
import { startEngine } from "./helpers/engine";
import { occurrencesOf, startScheduler } from "./helpers/schedules";
import { temporaryDirectory } from "./helpers/temporary";

const engines: Engine[] = [];

afterEach(async () => {
  for (const engine of engines.splice(0)) {
    await engine.dispose();
  }
});

function every(key: string, ms: number, workflow = key): Schedule {
  return {
    input: null,
    key,
    kind: "schedule",
    label: key,
    trigger: { kind: "interval", ms },
    workflow,
  };
}

async function engineWith(
  collect: CollectInput,
  ...schedules: Schedule[]
): Promise<Engine> {
  const engine = await startEngine({ collect, print: () => undefined });
  engines.push(engine);
  for (const schedule of schedules) {
    engine.schedule(schedule);
  }
  return engine;
}

function fakeEngine(
  schedules: () => Promise<readonly Schedule[]>,
  launched: string[],
  paused: () => readonly Schedule[] = () => []
): ScheduledEngine {
  return {
    automations: { paused: () => Promise.resolve(paused()) },
    cancel: () => Promise.resolve(),
    executions: { peek: () => Promise.resolve(undefined) },
    has: () => true,
    launch: (name: string) => {
      launched.push(name);
      return Promise.resolve({ id: "rn-fake", result: Promise.resolve() });
    },
    schedules,
    triggers: new MemoryTriggerStore(),
  } as unknown as ScheduledEngine;
}

function isCancelledFeedWrite(
  metadata: Record<string, unknown> | undefined
): boolean {
  const feed = metadata?.feed;
  if (typeof feed !== "object" || feed === null || !("input" in feed)) {
    return false;
  }
  const { input } = feed as { readonly input?: unknown };
  return (
    typeof input === "object" &&
    input !== null &&
    "status" in input &&
    (input as { readonly status?: unknown }).status === "cancelled"
  );
}

function gateCancelledFeedWrites() {
  const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
  const writeStarted = Promise.withResolvers<void>();
  const releaseWrite = Promise.withResolvers<void>();
  const originalWrite = artifacts.write.bind(artifacts);
  artifacts.write = async (input) => {
    if (isCancelledFeedWrite(input.metadata)) {
      writeStarted.resolve();
      await releaseWrite.promise;
    }
    return await originalWrite(input);
  };
  return { artifacts, releaseWrite, writeStarted };
}

async function feedInputStatuses(artifacts: Artifacts): Promise<string[]> {
  return (await listFeedArtifacts(artifacts)).flatMap((artifact) => {
    const status = feedMetadataOf(artifact)?.input?.status;
    return status === undefined ? [] : [status];
  });
}

async function flushTurns(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

function submitThroughDispatcher(
  dispatcher: ScheduleDispatcher,
  scheduleId: string,
  idempotencyKey: string
): Promise<{ readonly jobId: string }> {
  return Effect.runPromise(
    Effect.flatMap(ScheduleDispatch, (dispatch) =>
      dispatch.submit({
        idempotencyKey,
        scheduledFor: 1,
        scheduleId,
        target: { handler: { name: scheduleId }, input: null },
      })
    ).pipe(Effect.provide(dispatcher.layer))
  );
}

describe("the schedule loop", { timeout: 20_000 }, () => {
  it("dispatches an interval once its delay passed, and again only a delay after its run settled", async () => {
    const ends: number[] = [];
    const starts: number[] = [];
    const beat = step("beat").do(async () => {
      starts.push(Date.now());
      await new Promise((resolve) => setTimeout(resolve, 50));
      ends.push(Date.now());
    });
    const engine = await engineWith([beat], every("beat", 100));
    const scheduler = startScheduler(engine);
    await vi.waitFor(() => expect(starts.length).toBeGreaterThanOrEqual(2), {
      interval: 50,
      timeout: 10_000,
    });
    await scheduler.stop();
    expect((starts[1] ?? 0) - (ends[0] ?? 0)).toBeGreaterThanOrEqual(100);
    const [first] = await occurrencesOf(engine, "beat");
    expect(first?.state).toMatchObject({
      kind: "settled",
      outcome: "complete",
    });
  });

  it("records a launch it cannot start as a failed occurrence, and says so", async () => {
    const engine = await engineWith([], every("orphan", 100, "gone"));
    const scheduler = startScheduler(engine);
    await vi.waitFor(
      async () =>
        expect((await occurrencesOf(engine, "orphan"))[0]?.state).toMatchObject(
          { kind: "settled", outcome: "failed" }
        ),
      { interval: 50, timeout: 10_000 }
    );
    await scheduler.stop();
    expect(
      scheduler.lines.some((line) =>
        line.startsWith("[schedule] orphan failed:")
      )
    ).toBe(true);
  });

  it("launches nothing once stopped before anything was due", async () => {
    const launched: string[] = [];
    const engine = fakeEngine(
      () => Promise.resolve([every("later", 200)]),
      launched
    );
    const scheduler = startScheduler(engine);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await scheduler.stop();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(launched).toEqual([]);
  });

  it("never dispatches a stored schedule that is no longer declared, and removes it", async () => {
    const launched: string[] = [];
    const engine = fakeEngine(() => Promise.resolve([]), launched);
    const store = await engine.triggers.schedules();
    await runStoreEffect(
      store.commit({
        cursors: [{ nextDueAt: 0, scheduleId: "old" }],
        schedules: [
          {
            cadence: { afterSettleMs: 1000, kind: "delay" },
            createdAt: 0,
            id: "old",
            misfire: "run-once",
            overlap: "skip",
            state: "active",
            target: { handler: { name: "old" }, input: null },
          },
        ],
      })
    );
    const scheduler = startScheduler(engine);
    await vi.waitFor(
      async () => expect(await runStoreEffect(store.listSchedules)).toEqual([]),
      { interval: 50, timeout: 10_000 }
    );
    await scheduler.stop();
    expect(launched).toEqual([]);
    expect(
      scheduler.lines.some((line) =>
        line.startsWith("[schedule] schedule evaluation failed")
      )
    ).toBe(true);
  });

  it("pauses a disabled automation's schedule, keeping its cursor, and resumes it where it was", async () => {
    const launched: string[] = [];
    const hourly: Schedule = { ...every("hourly", 3_600_000), registeredAt: 0 };
    const automation: { enabled: boolean } = { enabled: false };
    const engine = fakeEngine(
      () => Promise.resolve(automation.enabled ? [hourly] : []),
      launched,
      () => (automation.enabled ? [] : [hourly])
    );
    const store = await engine.triggers.schedules();
    const first = registration(hourly, undefined, 0);
    if (first === undefined) {
      throw new Error("expected a registration");
    }
    const cursor = { nextDueAt: Date.now() + 3_600_000, scheduleId: "hourly" };
    await runStoreEffect(
      store.commit({
        cursors: [cursor],
        schedules: [
          {
            ...first,
            createdAt: 0,
            misfire: "run-once",
            overlap: "skip",
            state: "active",
          },
        ],
      })
    );
    const stateOf = async () =>
      (await runStoreEffect(store.getSchedule("hourly")))?.state;
    const scheduler = startScheduler(engine);
    await vi.waitFor(async () => expect(await stateOf()).toBe("paused"), {
      interval: 50,
      timeout: 10_000,
    });
    automation.enabled = true;
    await vi.waitFor(async () => expect(await stateOf()).toBe("active"), {
      interval: 50,
      timeout: 10_000,
    });
    await scheduler.stop();
    expect(await runStoreEffect(store.getCursor("hourly"))).toEqual(cursor);
    expect(launched).toEqual([]);
  });

  it("launches one run for an occurrence submitted again after its commit failed", async () => {
    const launched: string[] = [];
    const engine = fakeEngine(
      () => Promise.resolve([every("again", 60_000)]),
      launched
    );
    const dispatcher = new ScheduleDispatcher(engine, {
      cancel: new AbortController().signal,
      print: () => undefined,
    });
    const submit = Effect.flatMap(ScheduleDispatch, (dispatch) =>
      dispatch.submit({
        idempotencyKey: "again:1",
        scheduledFor: 1,
        scheduleId: "again",
        target: { handler: { name: "again" }, input: null },
      })
    ).pipe(Effect.provide(dispatcher.layer));
    const first = await Effect.runPromise(submit);
    expect(await Effect.runPromise(submit)).toEqual(first);
    expect(launched).toEqual(["again"]);
  });

  it("launches one run for an occurrence a restarted dispatcher submits again", async () => {
    const finish = Promise.withResolvers<void>();
    const againStep = step("again").do(() => finish.promise);
    const engine = await engineWith([againStep], every("again", 60_000));
    const request = {
      idempotencyKey: "again:1",
      scheduledFor: 1,
      scheduleId: "again",
      target: { handler: { name: "again" }, input: null },
    };
    const submitThrough = (dispatcher: ScheduleDispatcher) =>
      Effect.runPromise(
        Effect.flatMap(ScheduleDispatch, (dispatch) =>
          dispatch.submit(request)
        ).pipe(Effect.provide(dispatcher.layer))
      );
    const dispatcherFor = () =>
      new ScheduleDispatcher(engine, {
        cancel: new AbortController().signal,
        print: () => undefined,
      });
    const first = await submitThrough(dispatcherFor());
    const again = await submitThrough(dispatcherFor());
    finish.resolve();
    expect(again).toEqual(first);
    expect(engine.executions.list().map((item) => item.id)).toEqual([
      first.jobId,
    ]);
  });

  it("reports a failed read of the schedules and reads them again", async () => {
    const launched: string[] = [];
    let reads = 0;
    const engine = fakeEngine(() => {
      reads += 1;
      return reads === 1
        ? Promise.reject(new Error("database busy"))
        : Promise.resolve([every("read", 50)]);
    }, launched);
    const scheduler = startScheduler(engine);
    await vi.waitFor(() => expect(launched).toEqual(["read"]), {
      interval: 50,
      timeout: 10_000,
    });
    await scheduler.stop();
    expect(scheduler.lines).toContain(
      "[schedule] reading schedules failed: Error: database busy"
    );
  });

  it("cancels the runs it started when its cancel signal aborts", async () => {
    const started = Promise.withResolvers<void>();
    const hold = step("hold").do(async () => {
      started.resolve();
      const { signal } = run;
      if (!signal) {
        throw new Error("expected active run signal");
      }
      await new Promise((resolve) =>
        signal.addEventListener("abort", resolve, { once: true })
      );
      signal.throwIfAborted();
    });
    const engine = await engineWith([hold], every("hold", 50));
    const scheduler = startScheduler(engine);
    await started.promise;
    await scheduler.stop();
    expect(
      engine.executions.list().map((item) => [item.name, item.status])
    ).toEqual([["hold", "cancelled"]]);
  });

  it.each(["transient", "persistent"] as const)(
    "retries %s cancellation failures during shutdown without waiting indefinitely",
    async (failure) => {
      const started = Promise.withResolvers<void>();
      const hold = step("hold").do(async () => {
        started.resolve();
        const { signal } = run;
        if (!signal) {
          throw new Error("expected active run signal");
        }
        await new Promise((resolve) =>
          signal.addEventListener("abort", resolve, { once: true })
        );
        signal.throwIfAborted();
      });
      const engine = await engineWith([hold], every("hold", 50));
      const originalCancel = engine.cancel.bind(engine);
      const firstAttempt = Promise.withResolvers<void>();
      let attempts = 0;
      engine.cancel = (id) => {
        attempts += 1;
        firstAttempt.resolve();
        if (failure === "persistent" || attempts === 1) {
          return Promise.reject(new Error("cancellation store unavailable"));
        }
        return originalCancel(id);
      };
      const cancel = new AbortController();
      const dispatcher = new ScheduleDispatcher(engine, {
        cancel: cancel.signal,
        print: () => undefined,
      });
      const { jobId } = await submitThroughDispatcher(
        dispatcher,
        "hold",
        "hold:1"
      );
      await started.promise;
      let draining: Promise<void> | undefined;
      try {
        cancel.abort();
        await firstAttempt.promise;
        await flushTurns();
        draining = dispatcher.drain();
        draining.catch(() => undefined);
        await vi.waitFor(() => expect(attempts).toBeGreaterThan(1));
        if (failure === "transient") {
          await draining;
          expect(engine.executions.get(jobId)?.status).toBe("cancelled");
          expect(attempts).toBe(2);
        } else {
          await expect(draining).rejects.toThrow(
            "Unable to cancel scheduled runs during shutdown"
          );
          expect(attempts).toBeLessThanOrEqual(4);
          expect(engine.executions.get(jobId)?.status).toBe("running");
        }
      } finally {
        engine.cancel = originalCancel;
        await originalCancel(jobId);
        await draining?.catch(() => undefined);
      }
    }
  );

  it("stops waiting for a run it started once that run is suspended, leaving it suspended", async () => {
    const hold = step("hold").do(() => run.ask.question({ title: "Go on?" }));
    const engine = await startEngine({
      askable: true,
      collect: [hold],
      print: () => undefined,
    });
    engines.push(engine);
    engine.schedule(every("hold", 50));
    const cancel = new AbortController();
    const scheduler = startScheduler(engine, { cancel: cancel.signal });
    const jobOf = async () => {
      const [occurrence] = await occurrencesOf(engine, "hold");
      return occurrence?.state.kind === "dispatched"
        ? occurrence.state.jobId
        : "";
    };
    await vi.waitFor(async () =>
      expect(engine.executions.get(await jobOf())?.status).toBe("suspended")
    );
    await scheduler.stop();
    expect(engine.executions.get(await jobOf())?.status).toBe("suspended");
  });

  it("starts a monitor's launch once its detector ended, and polls again a delay after the detector", async () => {
    const root = temporaryDirectory("marbles-schedule-loop-");
    writeFileSync(join(root, "guide.md"), "one\n");
    const shipped: number[] = [];
    const ship = step("ship").do(async () => {
      shipped.push(Date.now());
      await new Promise((resolve) => setTimeout(resolve, 3000));
    });
    const watched = monitor("**/*.md")
      .every("1s")
      .do(() => ship({}));
    const collected = Catalog.collect([ship, watched]);
    const engine = await startEngine({
      catalog: collected,
      print: () => undefined,
      root,
    });
    engines.push(engine);
    const [key] = [...collected.monitors.keys()] as [string];
    const scheduler = startScheduler(engine);
    await vi.waitFor(
      async () =>
        expect(
          (await occurrencesOf(engine, key)).filter(
            ({ state }) => state.kind === "settled"
          ).length
        ).toBeGreaterThanOrEqual(2),
      { interval: 100, timeout: 20_000 }
    );
    await scheduler.stop();
    expect(shipped).toHaveLength(1);
    expect((await engine.triggers.monitorState(key))?.pending).toBeUndefined();
  }, 30_000);

  it("records a failing monitor launch once per tick and does not re-launch after a post-launch store error", async () => {
    const submitAndWait = async (
      target: ScheduleDispatcher,
      scheduleId: string,
      idempotencyKey: string
    ) => {
      const { jobId } = await Effect.runPromise(
        Effect.flatMap(ScheduleDispatch, (dispatch) =>
          dispatch.submit({
            idempotencyKey,
            scheduledFor: 1,
            scheduleId,
            target: { handler: { name: scheduleId }, input: null },
          })
        ).pipe(Effect.provide(target.layer))
      );
      const statusOf = Effect.flatMap(ScheduleDispatch, (dispatch) =>
        dispatch.status(jobId)
      ).pipe(Effect.provide(target.layer));
      return await vi.waitFor(
        async () => {
          const current = await Effect.runPromise(statusOf);
          expect(current.kind).toBe("settled");
          return current;
        },
        { interval: 25, timeout: 10_000 }
      );
    };

    const root = temporaryDirectory("marbles-disp-monitor-");
    writeFileSync(join(root, "guide.md"), "one\n");
    let flakySetups = 0;
    let shipRuns = 0;
    const ship = step("ship").do(() => {
      shipRuns += 1;
      return "shipped";
    });
    const flaky = defineWorkflow("flaky").do(() => {
      flakySetups += 1;
      throw new Error("launch boom");
    });
    const watchFlaky = monitor("**/*.md")
      .name("watch-flaky")
      .do(() => flaky({}));
    const watchBusy = monitor("**/*.md")
      .name("watch-busy")
      .do(() => ship({}));
    const engine = await startEngine({
      catalog: Catalog.collect([ship, flaky, watchFlaky, watchBusy]),
      print: () => undefined,
      root,
    });
    engines.push(engine);

    const originalClear = engine.triggers.clearPendingLaunch.bind(
      engine.triggers
    );
    let failBusyOnce = true;
    engine.triggers.clearPendingLaunch = async (key) => {
      if (key === "watch-busy" && failBusyOnce) {
        failBusyOnce = false;
        throw new Error("database busy");
      }
      await originalClear(key);
    };

    const lines: string[] = [];
    const dispatcher = new ScheduleDispatcher(engine, {
      cancel: new AbortController().signal,
      print: (line) => lines.push(line),
    });

    const flakyOutcome = await submitAndWait(
      dispatcher,
      "watch-flaky",
      "watch-flaky:1"
    );
    expect(flakyOutcome).toMatchObject({ kind: "settled", outcome: "failed" });
    expect(flakySetups, "flaky workflow setup called once per tick").toBe(1);
    expect(
      await engine.triggers.monitorState("watch-flaky"),
      "launch failure counted once, pending kept for next tick"
    ).toMatchObject({
      failure: { count: 1, error: "launch boom", stage: "launch" },
      pending: { workflow: "flaky" },
    });

    const busyOutcome = await submitAndWait(
      dispatcher,
      "watch-busy",
      "watch-busy:1"
    );
    expect(busyOutcome).toMatchObject({ kind: "settled", outcome: "failed" });
    await vi.waitFor(() => expect(shipRuns).toBe(1));
    await dispatcher.drain();
    expect(shipRuns, "target workflow launched strictly once").toBe(1);
    expect(
      lines.some((line) => line.includes("database busy")),
      "transient store error logged"
    ).toBe(true);
  });

  it.each(["abort", "scheduler"] as const)(
    "waits for suspended-run Feed cancellation persistence after %s cancellation removes the run from open tracking",
    async (source) => {
      const hold = step("hold").do(() => run.ask.question({ title: "Go on?" }));
      const gated = gateCancelledFeedWrites();
      const engine = await startEngine({
        artifacts: gated.artifacts,
        askable: true,
        collect: [hold],
        print: () => undefined,
      });
      engines.push(engine);
      engine.schedule(every("hold", 50));

      let cancelCalls = 0;
      const originalCancel = engine.cancel.bind(engine);
      engine.cancel = (runId) => {
        cancelCalls += 1;
        return originalCancel(runId);
      };

      const cancel = new AbortController();
      const dispatcher = new ScheduleDispatcher(engine, {
        cancel: cancel.signal,
        print: () => undefined,
      });

      try {
        const { jobId } = await submitThroughDispatcher(
          dispatcher,
          "hold",
          "hold:1"
        );
        await vi.waitFor(async () => {
          expect(engine.executions.get(jobId)?.status).toBe("suspended");
          expect(await feedInputStatuses(gated.artifacts)).toEqual(["open"]);
        });

        const cancelling =
          source === "scheduler"
            ? Effect.runPromise(
                Effect.flatMap(ScheduleDispatch, (dispatch) =>
                  dispatch.cancel(jobId, "superseded")
                ).pipe(Effect.provide(dispatcher.layer))
              )
            : undefined;
        if (source === "abort") {
          cancel.abort();
        }
        await gated.writeStarted.promise;
        cancel.abort();

        const statusOf = Effect.flatMap(ScheduleDispatch, (dispatch) =>
          dispatch.status(jobId)
        ).pipe(Effect.provide(dispatcher.layer));
        await vi.waitFor(async () =>
          expect((await Effect.runPromise(statusOf)).kind).toBe("settled")
        );

        let drained = false;
        const draining = dispatcher.drain().then(() => {
          drained = true;
        });
        await flushTurns();
        expect(
          drained,
          "drain waits for gated Feed cancellation write after run leaves #open"
        ).toBe(false);
        expect(
          await feedInputStatuses(gated.artifacts),
          "Feed status remains open while write is held"
        ).toEqual(["open"]);

        gated.releaseWrite.resolve();
        await draining;
        await cancelling;

        expect(
          await feedInputStatuses(gated.artifacts),
          "Feed status persisted as cancelled before drain returned"
        ).toEqual(["cancelled"]);
        expect(cancelCalls, "cancellation deduplicated per run ID").toBe(1);
      } finally {
        gated.releaseWrite.resolve();
      }
    }
  );

  it("joins late-tracked suspended monitor target cancellations during drain and preserves non-aborted retirement", async () => {
    const setupMonitor = async (name: string) => {
      const root = temporaryDirectory(`marbles-${name}-`);
      writeFileSync(join(root, "guide.md"), "one\n");
      const askTarget = step("ask-target").do(() =>
        run.ask.question({ title: `Approve ${name}?` })
      );
      const watch = monitor("**/*.md")
        .name(name)
        .do(() => askTarget({}));
      const gated = gateCancelledFeedWrites();
      const engine = await startEngine({
        artifacts: gated.artifacts,
        askable: true,
        catalog: Catalog.collect([askTarget, watch]),
        print: () => undefined,
        root,
      });
      engines.push(engine);

      const clearReached = Promise.withResolvers<void>();
      const releaseClear = Promise.withResolvers<void>();
      const originalClear = engine.triggers.clearPendingLaunch.bind(
        engine.triggers
      );
      engine.triggers.clearPendingLaunch = async (key) => {
        if (key === name) {
          clearReached.resolve();
          await releaseClear.promise;
        }
        await originalClear(key);
      };

      return { clearReached, engine, gated, releaseClear };
    };

    const aborted = await setupMonitor("watch-late-cancel");
    try {
      const cancel = new AbortController();
      const dispatcher = new ScheduleDispatcher(aborted.engine, {
        cancel: cancel.signal,
        print: () => undefined,
      });
      await submitThroughDispatcher(
        dispatcher,
        "watch-late-cancel",
        "watch-late-cancel:1"
      );
      await aborted.clearReached.promise;
      await vi.waitFor(async () => {
        const target = aborted.engine.executions
          .list()
          .find((item) => item.name === "ask-target");
        expect(target?.status).toBe("suspended");
        expect(await feedInputStatuses(aborted.gated.artifacts)).toEqual([
          "open",
        ]);
      });

      cancel.abort();
      let drained = false;
      const draining = dispatcher.drain().then(() => {
        drained = true;
      });
      await flushTurns();

      aborted.releaseClear.resolve();
      await aborted.gated.writeStarted.promise;
      await flushTurns();

      expect(
        drained,
        "drain waits for late-tracked suspended target cancellation"
      ).toBe(false);
      expect(
        await feedInputStatuses(aborted.gated.artifacts),
        "target Feed entry still open while write is held"
      ).toEqual(["open"]);

      aborted.gated.releaseWrite.resolve();
      await draining;

      const target = aborted.engine.executions
        .list()
        .find((item) => item.name === "ask-target");
      expect(target?.status, "late-tracked target cancelled").toBe("cancelled");
      expect(
        await feedInputStatuses(aborted.gated.artifacts),
        "target Feed cancellation persisted"
      ).toEqual(["cancelled"]);
    } finally {
      aborted.releaseClear.resolve();
      aborted.gated.releaseWrite.resolve();
    }

    const retired = await setupMonitor("watch-retire");
    try {
      const cancel = new AbortController();
      const dispatcher = new ScheduleDispatcher(retired.engine, {
        cancel: cancel.signal,
        print: () => undefined,
      });
      await submitThroughDispatcher(
        dispatcher,
        "watch-retire",
        "watch-retire:1"
      );
      await retired.clearReached.promise;
      await vi.waitFor(async () => {
        const target = retired.engine.executions
          .list()
          .find((item) => item.name === "ask-target");
        expect(target?.status).toBe("suspended");
        expect(await feedInputStatuses(retired.gated.artifacts)).toEqual([
          "open",
        ]);
      });

      const draining = dispatcher.drain();
      retired.releaseClear.resolve();
      await draining;

      const target = retired.engine.executions
        .list()
        .find((item) => item.name === "ask-target");
      expect(
        target?.status,
        "non-aborted retirement leaves suspended target suspended"
      ).toBe("suspended");
      expect(
        await feedInputStatuses(retired.gated.artifacts),
        "non-aborted retirement leaves Feed entry open"
      ).toEqual(["open"]);
    } finally {
      retired.releaseClear.resolve();
      retired.gated.releaseWrite.resolve();
    }
  });

  it.each(["during-final-attempt", "after-exhaustion"] as const)(
    "finishes held monitor handoffs and joins late Feed cancellations %s before rejecting for an exhausted run",
    async (timing) => {
      const root = temporaryDirectory(`marbles-exhaust-${timing}-`);
      writeFileSync(join(root, "guide.md"), "one\n");

      const holdStarted = Promise.withResolvers<void>();
      const hold = step("hold").do(async () => {
        holdStarted.resolve();
        const { signal } = run;
        if (!signal) {
          throw new Error("expected active run signal");
        }
        await new Promise((resolve) =>
          signal.addEventListener("abort", resolve, { once: true })
        );
        signal.throwIfAborted();
      });
      const askTarget = step("ask-target").do(() =>
        run.ask.question({ title: `Approve ${timing}?` })
      );
      const watch = monitor("**/*.md")
        .name("watch-exhaust")
        .do(() => askTarget({}));

      const gated = gateCancelledFeedWrites();
      const engine = await startEngine({
        artifacts: gated.artifacts,
        askable: true,
        catalog: Catalog.collect([hold, askTarget, watch]),
        pools: { default: { limit: 4 } },
        print: () => undefined,
        root,
      });
      engines.push(engine);
      engine.schedule(every("hold", 50));

      const clearReached = Promise.withResolvers<void>();
      const releaseClear = Promise.withResolvers<void>();
      const originalClear = engine.triggers.clearPendingLaunch.bind(
        engine.triggers
      );
      engine.triggers.clearPendingLaunch = async (key) => {
        if (key === "watch-exhaust") {
          clearReached.resolve();
          await releaseClear.promise;
        }
        await originalClear(key);
      };

      const cancel = new AbortController();
      const dispatcher = new ScheduleDispatcher(engine, {
        cancel: cancel.signal,
        print: () => undefined,
      });

      const originalCancel = engine.cancel.bind(engine);
      let holdJobId = "";
      let targetRunId = "";
      let holdAttempts = 0;
      let targetAttempts = 0;
      const holdExhausted = Promise.withResolvers<void>();
      let drained = false;
      let draining: Promise<void> | undefined;

      try {
        const submitted = await submitThroughDispatcher(
          dispatcher,
          "hold",
          "hold:1"
        );
        holdJobId = submitted.jobId;
        await holdStarted.promise;

        await submitThroughDispatcher(
          dispatcher,
          "watch-exhaust",
          "watch-exhaust:1"
        );
        await clearReached.promise;
        await vi.waitFor(async () => {
          const target = engine.executions
            .list()
            .find((item) => item.name === "ask-target");
          expect(target?.status).toBe("suspended");
          targetRunId = target?.id ?? "";
          expect(await feedInputStatuses(gated.artifacts)).toEqual(["open"]);
        });

        engine.cancel = async (runId) => {
          if (runId === holdJobId) {
            holdAttempts += 1;
            if (timing === "during-final-attempt" && holdAttempts === 3) {
              releaseClear.resolve();
              await gated.writeStarted.promise;
            }
            if (holdAttempts >= 3) {
              holdExhausted.resolve();
            }
            throw new Error("cancellation store unavailable");
          }
          if (runId === targetRunId) {
            targetAttempts += 1;
            if (timing === "after-exhaustion" && targetAttempts === 1) {
              throw new Error("transient target cancel error");
            }
          }
          return await originalCancel(runId);
        };

        cancel.abort();
        draining = dispatcher.drain();
        draining.then(
          () => {
            drained = true;
          },
          () => {
            drained = true;
          }
        );

        await holdExhausted.promise;
        await flushTurns();
        expect(
          drained,
          "drain stays pending after hold exhausts while handoff/Feed write is still open"
        ).toBe(false);

        if (timing === "after-exhaustion") {
          releaseClear.resolve();
          await gated.writeStarted.promise;
          await flushTurns();
          expect(
            drained,
            "drain waits for gated Feed write after late monitor handoff"
          ).toBe(false);
        }

        expect(
          await feedInputStatuses(gated.artifacts),
          "Feed status stays open while write is held"
        ).toEqual(["open"]);
        expect(
          holdAttempts,
          "exhausted run is not retried beyond its attempt limit"
        ).toBe(3);

        gated.releaseWrite.resolve();
        await expect(draining).rejects.toThrow(
          "Unable to cancel scheduled runs during shutdown"
        );

        expect(
          engine.executions.get(targetRunId)?.status,
          "late monitor target cancelled"
        ).toBe("cancelled");
        expect(
          await feedInputStatuses(gated.artifacts),
          "late monitor target Feed cancellation persisted before drain rejected"
        ).toEqual(["cancelled"]);
        expect(
          engine.executions.get(holdJobId)?.status,
          "exhausted run remained running without blocking drain indefinitely"
        ).toBe("running");
        expect(holdAttempts, "exhausted run still not retried again").toBe(3);
        expect(
          targetAttempts,
          "late target received its own retry accounting"
        ).toBe(timing === "after-exhaustion" ? 2 : 1);
      } finally {
        engine.cancel = originalCancel;
        releaseClear.resolve();
        gated.releaseWrite.resolve();
        await draining?.catch(() => undefined);
        if (holdJobId !== "") {
          await originalCancel(holdJobId).catch(() => undefined);
        }
      }
    }
  );

  it("finishes shutdown without releasing a hanging schedule lookup before launch", async () => {
    let launches = 0;
    const work = step("work").do(() => {
      launches += 1;
      return "ok";
    });
    const engine = await engineWith([work], every("hold", 20));

    const lookupEntered = Promise.withResolvers<void>();
    const neverReleased = Promise.withResolvers<readonly Schedule[]>();
    let reads = 0;
    const originalSchedules = engine.schedules.bind(engine);
    engine.schedules = () => {
      reads += 1;
      if (reads === 1) {
        return originalSchedules();
      }
      lookupEntered.resolve();
      return neverReleased.promise;
    };

    const scheduler = startScheduler(engine);
    try {
      await lookupEntered.promise;
      await scheduler.stop();
      expect(launches, "zero runs launched").toBe(0);
      expect(engine.executions.list(), "no executions started").toEqual([]);
    } finally {
      neverReleased.resolve([]);
    }
  });

  it("keeps launch handoff uninterruptible so an in-flight launch during shutdown is tracked and cancelled", async () => {
    const hold = step("hold").do(() =>
      run.ask.question({ title: "Cancel after launch handoff?" })
    );
    const gated = gateCancelledFeedWrites();
    const engine = await startEngine({
      artifacts: gated.artifacts,
      askable: true,
      collect: [hold],
      print: () => undefined,
    });
    engines.push(engine);
    engine.schedule(every("hold", 20));

    const launchEntered = Promise.withResolvers<void>();
    const releaseLaunch = Promise.withResolvers<void>();
    const originalLaunch = engine.launch.bind(engine);
    engine.launch = (async (...args: Parameters<Engine["launch"]>) => {
      const started = await originalLaunch(...args);
      launchEntered.resolve();
      await releaseLaunch.promise;
      return started;
    }) as Engine["launch"];

    const scheduler = startScheduler(engine);
    try {
      await launchEntered.promise;
      await vi.waitFor(async () => {
        expect(engine.executions.list().map((item) => item.status)).toEqual([
          "suspended",
        ]);
        expect(await feedInputStatuses(gated.artifacts)).toEqual(["open"]);
      });

      let stopped = false;
      const stopping = scheduler.stop().then(() => {
        stopped = true;
      });
      await flushTurns();
      expect(
        stopped,
        "shutdown waits for in-flight launch handoff before draining"
      ).toBe(false);

      releaseLaunch.resolve();
      await gated.writeStarted.promise;
      await flushTurns();
      expect(
        stopped,
        "shutdown waits for cancelled Feed persistence after launch handoff"
      ).toBe(false);

      gated.releaseWrite.resolve();
      await stopping;

      expect(
        engine.executions.list().map((item) => item.status),
        "late-launched run cancelled"
      ).toEqual(["cancelled"]);
      expect(
        await feedInputStatuses(gated.artifacts),
        "late-launched Feed entry cancelled"
      ).toEqual(["cancelled"]);
    } finally {
      releaseLaunch.resolve();
      gated.releaseWrite.resolve();
    }
  });
});

describe("a schedule's registration", () => {
  const hourly: Schedule = { ...every("hourly", 3_600_000), registeredAt: 0 };

  it("first dispatches an interval its own delay after it was registered", () => {
    expect(registration(hourly, undefined, 1_000_000)).toMatchObject({
      cadence: {
        afterSettleMs: 3_600_000,
        initialDelayMs: 2_600_000,
        kind: "delay",
      },
      id: "hourly",
      misfire: "run-once",
      overlap: "skip",
    });
    expect(registration(hourly, undefined, 5_000_000)?.cadence).toMatchObject({
      initialDelayMs: 0,
    });
  });

  it("leaves a stored schedule alone, its first deadline included, until what it dispatches changes", () => {
    const first = registration(hourly, undefined, 1_000_000);
    if (first === undefined) {
      throw new Error("expected a registration");
    }
    const stored: StoredSchedule = {
      ...first,
      createdAt: 1_000_000,
      misfire: "run-once",
      overlap: "skip",
      state: "active",
    };
    expect(registration(hourly, stored, 2_000_000)).toBeUndefined();
    expect(
      registration({ ...hourly, input: { more: true } }, stored, 2_000_000)
    ).toMatchObject({ cadence: stored.cadence });
    expect(
      registration(
        { ...hourly, trigger: { kind: "interval", ms: 60_000 } },
        stored,
        2_000_000
      )?.cadence
    ).toEqual({ afterSettleMs: 60_000, initialDelayMs: 0, kind: "delay" });
  });
});
