import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { thisProcess } from "@foundry/lib/node/process-identity";
import { createQueueClient } from "@foundry/queue/client";
import type { QueueStoreService } from "@foundry/queue/store";
import { MemoryTaskStore } from "@foundry/tasks/store/memory";
import { feed, run, step } from "@foundry.sh/marbles";
import { Effect } from "effect";
import { expect, it, vi } from "vitest";
import { MemoryWorkspaceRecords } from "~/lib/events/records";
import { TASKS } from "~/lib/events/source";
import type { Executions } from "~/lib/executions";
import {
  type ExecutionStore,
  MemoryExecutionStore,
} from "~/lib/executions/store";
import { MemoryRunStore, openRunStore, type RunStore } from "~/lib/runs/store";
import { testEngine, testInstances } from "./helpers/engine";
import { storedRun } from "./helpers/stored-runs";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it.each(["publication", "cleanup"] as const)(
  "shutdown waits for run %s before releasing its scope",
  async (stage) => {
    const gate = deferred();
    const entered = deferred();
    const instances = testInstances();
    if (stage === "publication") {
      const create = instances.artifacts.create.bind(instances.artifacts);
      vi.spyOn(instances.artifacts, "create").mockImplementation(
        async (input) => {
          entered.resolve();
          await gate.promise;
          return create(input);
        }
      );
    }
    const engine = testEngine(instances);
    engine.define({
      fn: async () => {
        if (stage === "cleanup") {
          const runId = run.id;
          const runPath = run.path;
          if (runId === null || runPath === null) {
            throw new Error("expected an active run");
          }
          engine.scopes
            .get(runId)
            ?.frames.get(runPath.join("."))
            ?.opened.add({
              async close() {
                entered.resolve();
                await gate.promise;
              },
            });
        }
        await feed.post({ title: "done" });
        return 42;
      },
      kind: "step",
      name: "probe",
    });
    await engine.start();
    const launched = await engine.launch<number>("probe", {});
    let stopped = false;
    const stopping = engine.stop().then(() => {
      stopped = true;
    });
    try {
      await entered.promise;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(stopped).toBe(false);
      expect(engine.scopes.has(launched.id)).toBe(true);
      gate.resolve();
      await stopping;
      expect(await launched.result).toBe(42);
      expect(engine.scopes.size).toBe(0);
      expect((await engine.feed()).map((entry) => entry.title)).toEqual([
        "done",
      ]);
    } finally {
      gate.resolve();
      await stopping;
      await engine.dispose();
    }
  }
);

it("a start that fails leaves a suspended run as it was, for the next engine to answer", async () => {
  const state = await mkdtemp(join(tmpdir(), "marbles-lifecycle-"));
  const first = testEngine({ askable: true, state });
  const definition = {
    fn: () => run.ask.question({ title: "continue?" }),
    kind: "step" as const,
    name: "probe",
  };
  first.define(definition);
  await first.start();
  const launched = await first.launch("probe", {});
  await vi.waitFor(async () =>
    expect((await first.runs())[0]?.status).toBe("suspended")
  );
  await first.stop({ cancel: true });
  await first.dispose();
  const saved = await storedRun(state, launched.id);
  expect(saved).toMatchObject({ owner: null, status: "suspended" });
  const failed = testEngine({ askable: true, state });
  failed.define(definition);
  vi.spyOn(failed.interactions, "restore").mockRejectedValue(
    new Error("recovery failed")
  );
  const next = testEngine({ askable: true, state });
  next.define(definition);
  try {
    await expect(failed.start()).rejects.toThrow("recovery failed");
    await failed.stop();
    expect(failed.scopes.size).toBe(0);
    expect(await storedRun(state, launched.id)).toEqual(saved);
    await next.start();
    const question = (await next.feed()).find(
      (entry) => entry.input?.status === "open"
    );
    if (!question) {
      throw new Error("expected the question to stay open");
    }
    await next.answer(question.id, "yes");
    await vi.waitFor(async () =>
      expect((await storedRun(state, launched.id))?.status).toBe("complete")
    );
    await next.stop();
    expect(next.scopes.size).toBe(0);
  } finally {
    await failed.dispose();
    await next.stop({ cancel: true });
    await next.dispose();
    await rm(state, { force: true, recursive: true });
  }
});

it("disposal waits for startup, stops the engine, and closes dependencies once", async () => {
  const engine = testEngine();
  const gate = deferred();
  const entered = deferred();
  vi.spyOn(engine.interactions, "restore").mockImplementation(async () => {
    entered.resolve();
    await gate.promise;
  });
  const close = vi.spyOn(engine.models, "dispose");
  const starting = engine.start();
  await entered.promise;
  let disposed = false;
  const disposing = engine.dispose().then(() => {
    disposed = true;
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(disposed).toBe(false);
    expect(close).not.toHaveBeenCalled();
    gate.resolve();
    await starting;
    await disposing;
    await engine.dispose();
    expect(close).toHaveBeenCalledOnce();
    await expect(engine.launch("anything", {})).rejects.toThrow(
      "engine is stopping"
    );
  } finally {
    gate.resolve();
    await disposing;
  }
});

it.each(["stop", "interactions", "workspaces", "sandboxes"] as const)(
  "disposal releases every resource after %s fails and reports all errors",
  async (stage) => {
    const engine = testEngine();
    const failure = new Error(`${stage} failed`);
    const calls: string[] = [];
    const actions = {
      agents: vi.spyOn(engine.agents, "close"),
      interactions: vi.spyOn(engine.interactions, "close"),
      sandboxes: vi.spyOn(engine.sandboxes, "close"),
      stop: vi.spyOn(engine, "stop"),
      workspaces: vi.spyOn(engine.workspaces, "close"),
    };
    for (const [name, spy] of Object.entries(actions)) {
      spy.mockImplementation(() => {
        calls.push(name);
        return name === stage ? Promise.reject(failure) : Promise.resolve();
      });
    }
    const disposing = engine.dispose();
    expect(engine.disposed).toBe(true);
    await expect(disposing).rejects.toMatchObject({ errors: [failure] });
    expect(engine.dispose()).toBe(disposing);
    expect(calls).toEqual([
      "stop",
      "interactions",
      "workspaces",
      "sandboxes",
      "agents",
    ]);
  }
);

it("disposal reports every cleanup error after trying the remaining resources", async () => {
  const engine = testEngine();
  const workspaceError = new Error("workspace failed");
  const sandboxError = new Error("sandbox failed");
  vi.spyOn(engine.workspaces, "close").mockRejectedValue(workspaceError);
  vi.spyOn(engine.sandboxes, "close").mockRejectedValue(sandboxError);
  const agents = vi.spyOn(engine.agents, "close");
  await expect(engine.dispose()).rejects.toMatchObject({
    errors: [workspaceError, sandboxError],
  });
  expect(agents).toHaveBeenCalledOnce();
});

it.each(["stop", "dispose"] as const)(
  "a cancelling %s escalates a graceful stop that a retired engine's queued run, never handed over, holds open",
  async (via) => {
    const engine = testEngine({ pools: { default: { limit: 1 } } });
    const gate = deferred();
    engine.define({ fn: () => gate.promise, kind: "step", name: "blocking" });
    engine.define({ fn: () => "done", kind: "step", name: "waiting" });
    await engine.start();
    const blocking = await engine.launch("blocking", {});
    const waiting = await engine.launch("waiting", {});
    const waited = waiting.result.then(
      () => "completed",
      () => "cancelled"
    );
    await engine.retire(thisProcess());
    gate.resolve();
    await blocking.result;

    let stopped = false;
    const stopping = engine.stop().then(() => {
      stopped = true;
    });
    await new Promise((settle) => setTimeout(settle, 300));
    expect(stopped).toBe(false);

    await (via === "stop" ? engine.stop({ cancel: true }) : engine.dispose());
    await stopping;
    expect(stopped).toBe(true);
    expect(await waited).toBe("cancelled");
    if (via === "stop") {
      await engine.dispose();
    }
  },
  20_000
);

it("bounds stop with graceMs when cancellation stalls and still tears down delivery", async () => {
  const started = deferred();
  const taskStore = new MemoryTaskStore();
  const records = new MemoryWorkspaceRecords({
    scope: "test",
    store: taskStore,
  });
  const peerRecords = new MemoryWorkspaceRecords({
    scope: "test",
    store: taskStore,
  });
  const engine = testEngine({
    createQueueClient: (options) => {
      const client = createQueueClient(options);
      vi.spyOn(client, "cancel").mockImplementation(
        () => new Promise(() => undefined)
      );
      return client;
    },
    records,
  });
  engine.define({
    fn: async () => {
      started.resolve();
      await new Promise(() => undefined);
    },
    kind: "step",
    name: "stuck",
  });
  engine.observe(TASKS, function onTask() {
    // observer registers delivery so start() claims the delivery lease
  });
  await engine.start();
  try {
    expect(
      await peerRecords.claimDelivery(),
      "delivery claimed while running"
    ).toBeDefined();
    await engine.launch("stuck", {});
    await started.promise;
    await expect(engine.stop({ cancel: true, graceMs: 100 })).rejects.toThrow(
      "engine stop timed out"
    );
    expect(
      await peerRecords.claimDelivery(),
      "delivery lease released in finally"
    ).toBeUndefined();
  } finally {
    await peerRecords.releaseDelivery();
    await engine.dispose().catch(() => undefined);
  }
});

it("tears down delivery and queue when cancellation fails during stop", async () => {
  const started = deferred();
  const taskStore = new MemoryTaskStore();
  const records = new MemoryWorkspaceRecords({
    scope: "test",
    store: taskStore,
  });
  const peerRecords = new MemoryWorkspaceRecords({
    scope: "test",
    store: taskStore,
  });
  const engine = testEngine({
    createQueueClient: (options) => {
      const client = createQueueClient(options);
      vi.spyOn(client, "cancel").mockRejectedValue(new Error("cancel failed"));
      return client;
    },
    records,
  });
  engine.define({
    fn: async () => {
      started.resolve();
      await new Promise(() => undefined);
    },
    kind: "step",
    name: "running",
  });
  engine.observe(TASKS, function onTask() {
    // observer registers delivery so start() claims the delivery lease
  });
  await engine.start();
  try {
    expect(
      await peerRecords.claimDelivery(),
      "delivery claimed while running"
    ).toBeDefined();
    await engine.launch("running", {});
    await started.promise;
    await expect(engine.stop({ cancel: true })).rejects.toThrow(
      "cancel failed"
    );
    expect(
      await peerRecords.claimDelivery(),
      "delivery lease released after cancellation failure"
    ).toBeUndefined();
  } finally {
    await peerRecords.releaseDelivery();
    await engine.dispose().catch(() => undefined);
  }
});

it("does not cancel a followed run after teardown if its state lookup resolves late", async () => {
  const started = deferred();
  const lookupEntered = deferred();
  const releaseLookup = deferred();
  let runningRun: Awaited<
    ReturnType<ReturnType<typeof createQueueClient>["getRun"]>
  >;
  let readRun!: ReturnType<typeof createQueueClient>["getRun"];
  let stallLookup = false;
  let disposed = false;
  let cancelledAfterDispose = false;
  const engine = testEngine({
    createQueueClient: (options) => {
      const client = createQueueClient(options);
      const originalGetRun = client.getRun.bind(client);
      readRun = originalGetRun;
      const originalCancel = client.cancel.bind(client);
      const originalDispose = client.dispose.bind(client);
      vi.spyOn(client, "getRun").mockImplementation(async (runId) => {
        if (stallLookup) {
          lookupEntered.resolve();
          await releaseLookup.promise;
          return runningRun;
        }
        return originalGetRun(runId);
      });
      vi.spyOn(client, "cancel").mockImplementation(async (runId, reason) => {
        if (disposed) {
          cancelledAfterDispose = true;
        }
        return originalCancel(runId, reason);
      });
      vi.spyOn(client, "dispose").mockImplementation(async () => {
        disposed = true;
        return originalDispose();
      });
      return client;
    },
  });
  const hold = step("hold").do(async () => {
    started.resolve();
    await new Promise(() => undefined);
  });
  engine.define({
    kind: "workflow",
    name: "followed",
    setup: () => hold({}),
  });
  await engine.start();
  try {
    const launched = await engine.launch("followed", {});
    await started.promise;
    runningRun = await readRun(launched.id as never);
    expect(runningRun?.state.kind).toBe("running");
    stallLookup = true;
    await expect(engine.stop({ cancel: true, graceMs: 50 })).rejects.toThrow(
      "engine stop timed out"
    );
    await lookupEntered.promise;
    expect(disposed).toBe(true);
    releaseLookup.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(cancelledAfterDispose).toBe(false);
  } finally {
    releaseLookup.resolve();
    await engine.dispose().catch(() => undefined);
  }
});

it("joins a late cancelling escalation before the earlier graceful stop resolves", async () => {
  const gate = deferred();
  const cancelEntered = deferred();
  const releaseCancel = deferred();
  let cancelFinished = false;
  const engine = testEngine({
    createQueueClient: (options) => {
      const client = createQueueClient(options);
      const originalCancel = client.cancel.bind(client);
      vi.spyOn(client, "cancel").mockImplementation(async (runId, reason) => {
        cancelEntered.resolve();
        await releaseCancel.promise;
        await originalCancel(runId, reason);
        cancelFinished = true;
      });
      return client;
    },
    pools: { default: { limit: 1 } },
  });
  engine.define({ fn: () => gate.promise, kind: "step", name: "blocking" });
  engine.define({ fn: () => "done", kind: "step", name: "waiting" });
  await engine.start();
  try {
    const blocking = await engine.launch("blocking", {});
    await engine.launch("waiting", {});
    await engine.retire(thisProcess());
    gate.resolve();
    await blocking.result;

    let firstResolved = false;
    const firstStop = engine.stop().then(() => {
      firstResolved = true;
    });
    const escalated = engine.stop({ cancel: true });
    await cancelEntered.promise;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(firstResolved, "earlier stop waits for late cancellation").toBe(
      false
    );
    releaseCancel.resolve();
    await Promise.all([firstStop, escalated]);
    expect(cancelFinished).toBe(true);
    expect(firstResolved).toBe(true);
  } finally {
    gate.resolve();
    releaseCancel.resolve();
    await engine.dispose().catch(() => undefined);
  }
});

it("clears internal running state on stop so post-stop calls reject cleanly instead of hitting a torn-down queue", async () => {
  const engine = testEngine();
  engine.define({ fn: () => "ok", kind: "step", name: "quick" });
  await engine.start();
  try {
    const launched = await engine.launch<string>("quick", {});
    expect(await launched.result).toBe("ok");
    await engine.stop();

    expect(
      engine.stream(launched.id),
      "stream returns undefined after stop"
    ).toBeUndefined();
    expect(() => engine.runs(), "runs rejects after stop").toThrow(
      "engine is stopping"
    );
    await expect(
      engine.launch("quick", {}),
      "launch rejects after stop"
    ).rejects.toThrow("engine is stopping");
    expect(
      () => engine.resume(launched.id, "quick"),
      "resume rejects after stop"
    ).toThrow("engine is stopping");
    await expect(
      engine.answer("missing", "yes"),
      "answer rejects after stop"
    ).rejects.toThrow("engine is stopping");
    const retired = await engine.retire(thisProcess());
    await expect(retired.ended).resolves.toBeUndefined();
  } finally {
    await engine.dispose();
  }
});

it("keeps concurrent stop() and dispose() waiting until in-flight execution flush finishes", async () => {
  const store = new MemoryExecutionStore();
  const innerRuns = new MemoryRunStore();
  const flushEntered = deferred();
  const releaseFlush = deferred();
  const stepStarted = deferred();
  const releaseStep = deferred();
  let holdEntry = true;
  let storeClosed = false;
  const gatedStore: ExecutionStore = {
    close: async () => {
      storeClosed = true;
      await store.close();
    },
    gaps: () => store.gaps(),
    remove: (ids, removals, updatedAt) =>
      store.remove(ids, removals, updatedAt),
  };
  const runs: RunStore = {
    close: () => innerRuns.close(),
    durable: innerRuns.durable,
    open: async (recorded) => {
      const queueStore = await openRunStore(innerRuns, recorded);
      return {
        ...queueStore,
        commit: (write) => {
          if (holdEntry && write.runEntries && write.runEntries.length > 0) {
            holdEntry = false;
            return Effect.flatMap(
              Effect.promise(async () => {
                flushEntered.resolve();
                await releaseFlush.promise;
              }),
              () => queueStore.commit(write)
            );
          }
          return queueStore.commit(write);
        },
      } satisfies QueueStoreService;
    },
    recorded: (runId) => innerRuns.recorded(runId),
  };
  const engine = testEngine({ executionStore: gatedStore, runs });
  engine.define({
    fn: async () => {
      stepStarted.resolve();
      await releaseStep.promise;
      return "ok";
    },
    kind: "step",
    name: "quick",
  });
  await engine.start();
  try {
    const launched = await engine.launch<string>("quick", {});
    await stepStarted.promise;
    const observing = (engine.executions as Executions).observe(launched.id, {
      id: "obs-hold",
      kind: "effect",
      startedAt: new Date().toISOString(),
      status: "complete",
      type: "write",
    });
    await flushEntered.promise;
    releaseStep.resolve();
    expect(await launched.result).toBe("ok");

    let firstStopped = false;
    let secondStopped = false;
    const first = engine.stop().then(() => {
      firstStopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = engine.stop().then(() => {
      secondStopped = true;
    });
    const disposing = engine.dispose();
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(firstStopped, "first stop waits for execution flush").toBe(false);
    expect(
      secondStopped,
      "second stop joins in-flight #stopping even after #running is cleared"
    ).toBe(false);
    expect(storeClosed, "dispose waits before closing execution store").toBe(
      false
    );

    releaseFlush.resolve();
    await Promise.all([observing, first, second, disposing]);
    expect(secondStopped).toBe(true);
    expect(storeClosed).toBe(true);
  } finally {
    releaseStep.resolve();
    releaseFlush.resolve();
    await engine.dispose().catch(() => undefined);
  }
});
