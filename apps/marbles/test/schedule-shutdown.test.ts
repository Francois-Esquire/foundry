import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ScheduleDispatch } from "@foundry/scheduling";
import { monitor, run, step } from "@foundry.sh/marbles";
import { Catalog } from "@foundry.sh/marbles/lib";
import { Effect } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectInput } from "~/authoring/catalog";
import type { Engine } from "~/lib/engine";
import { ScheduleDispatcher } from "~/lib/schedule/dispatch";
import type { Schedule } from "~/lib/schedule/triggers";
import { startEngine } from "./helpers/engine";
import { feedInputStatuses, gateCancelledFeedWrites } from "./helpers/feed";
import {
  every,
  flushTurns,
  holdUntilAborted,
  startScheduler,
  submitThroughDispatcher,
} from "./helpers/schedules";
import { temporaryDirectory } from "./helpers/temporary";

const engines: Engine[] = [];

afterEach(async () => {
  for (const engine of engines.splice(0)) {
    await engine.dispose();
  }
});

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

describe("the schedule loop's shutdown", { timeout: 20_000 }, () => {
  it.each(["transient", "persistent"] as const)(
    "retries %s cancellation failures during shutdown without waiting indefinitely",
    async (failure) => {
      const started = Promise.withResolvers<void>();
      const hold = holdUntilAborted(started);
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
      const hold = holdUntilAborted(holdStarted);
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
      await scheduler.stop().catch(() => undefined);
    }
  });

  it("waits for suspended-run cancellation persistence when retirement escalates to abort mid-drain", async () => {
    const workStarted = Promise.withResolvers<void>();
    const releaseWork = Promise.withResolvers<void>();
    const hold = step("hold").do(() =>
      run.ask.question({ title: "Cancel when retirement aborts?" })
    );
    const work = step("work").do(async () => {
      workStarted.resolve();
      await releaseWork.promise;
    });
    const gated = gateCancelledFeedWrites();
    const engine = await startEngine({
      artifacts: gated.artifacts,
      askable: true,
      collect: [hold, work],
      print: () => undefined,
    });
    engines.push(engine);
    engine.schedule(every("hold", 50));
    engine.schedule(every("work", 50));

    const cancel = new AbortController();
    const dispatcher = new ScheduleDispatcher(engine, {
      cancel: cancel.signal,
      print: () => undefined,
    });

    try {
      const { jobId: holdId } = await submitThroughDispatcher(
        dispatcher,
        "hold",
        "hold:1"
      );
      await vi.waitFor(async () => {
        expect(engine.executions.get(holdId)?.status).toBe("suspended");
        expect(await feedInputStatuses(gated.artifacts)).toEqual(["open"]);
      });

      const { jobId: workId } = await submitThroughDispatcher(
        dispatcher,
        "work",
        "work:1"
      );
      await workStarted.promise;
      let suspended = false;
      const originalGet = engine.executions.get.bind(engine.executions);
      const status = vi
        .spyOn(engine.executions, "get")
        .mockImplementation((id) => {
          const execution = originalGet(id);
          return suspended && id === workId && execution
            ? { ...execution, status: "suspended" }
            : execution;
        });
      queueMicrotask(() => {
        suspended = true;
        releaseWork.resolve();
        cancel.abort();
      });

      let drained = false;
      const draining = dispatcher.drain().then(() => {
        drained = true;
      });
      await gated.writeStarted.promise;
      status.mockRestore();
      await flushTurns();

      expect(
        drained,
        "drain waits for suspended-run Feed cancellation after mid-drain abort"
      ).toBe(false);
      expect(
        await feedInputStatuses(gated.artifacts),
        "Feed status remains open while write is held"
      ).toEqual(["open"]);

      gated.releaseWrite.resolve();
      await draining;

      expect(
        engine.executions.get(holdId)?.status,
        "suspended run cancelled after mid-drain abort"
      ).toBe("cancelled");
      expect(
        await feedInputStatuses(gated.artifacts),
        "Feed status persisted as cancelled before drain returned"
      ).toEqual(["cancelled"]);
    } finally {
      releaseWork.resolve();
      gated.releaseWrite.resolve();
    }
  });
});
