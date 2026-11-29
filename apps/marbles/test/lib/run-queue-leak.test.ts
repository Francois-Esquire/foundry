import { cancelJob, StoreError } from "@foundry/queue";
import type { QueueStoreService } from "@foundry/queue/store";
import { makeMemoryQueueStore } from "@foundry/queue/store/memory";
import { Step } from "@foundry/workflows/step";
import { Workflow } from "@foundry/workflows/workflow";
import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import { RunQueue } from "~/lib/runs/queue";

describe("RunQueue preloaded workflow lifecycle", () => {
  test("disposes preloaded Workflow entries on deduplication, cancel, remote cancel, and stop", async () => {
    const store = await Effect.runPromise(makeMemoryQueueStore);
    const queue = new RunQueue(store);
    await queue.pause();

    const created: Workflow<unknown, string>[] = [];
    queue.register("preloaded", (input) => {
      const wf = Workflow.create<unknown, string>({
        execute: async () => String(input),
        input,
        name: "preloaded",
      });
      created.push(wf);
      return wf;
    });

    await queue.run("preloaded", "first", {
      idempotencyKey: "k-1",
      links: {},
      pool: "default",
      runId: "rn-preload-1",
    });
    const dup = await queue.run("preloaded", "dup", {
      idempotencyKey: "k-1",
      links: {},
      pool: "default",
      runId: "rn-preload-dup",
    });

    expect(dup.deduplicated).toBe(true);
    expect(created).toHaveLength(2);
    const dupReader = created[1]?.root.channelStream.getReader();
    expect((await dupReader?.read())?.done).toBe(true);

    await queue.cancelRun("rn-preload-1", "no-longer-needed");
    const firstReader = created[0]?.root.channelStream.getReader();
    expect((await firstReader?.read())?.done).toBe(true);

    await queue.run("preloaded", "remote-cancelled", {
      links: {},
      pool: "default",
      runId: "rn-preload-remote",
    });
    await Effect.runPromise(
      cancelJob(store, "rn-preload-remote", "other-replica")
    );
    await queue.prunePreloaded();

    const remoteReader = created[2]?.root.channelStream.getReader();
    expect((await remoteReader?.read())?.done).toBe(true);

    await queue.run("preloaded", "fourth", {
      links: {},
      pool: "default",
      runId: "rn-preload-4",
    });

    await queue.stop();
    const fourthReader = created[3]?.root.channelStream.getReader();
    expect((await fourthReader?.read())?.done).toBe(true);
  });

  test("paused submit followed by resume consumes the local preload and executes the factory only once", async () => {
    const store = await Effect.runPromise(makeMemoryQueueStore);
    const queue = new RunQueue(store);
    await queue.pause();

    let factoryCalls = 0;
    queue.register("once", (input) => {
      factoryCalls += 1;
      return Workflow.create<unknown, string>({
        execute: async () => `ran:${String(input)}`,
        input,
        name: "once",
      });
    });

    try {
      await queue.run("once", "hello", {
        links: {},
        pool: "default",
        runId: "rn-once-1",
      });
      expect(factoryCalls).toBe(1);

      await queue.resume();
      const settled = await queue.settled("rn-once-1");
      expect(settled).toEqual({ status: "complete", value: "ran:hello" });
      expect(factoryCalls).toBe(1);
    } finally {
      await queue.stop();
    }
  });

  test("protects in-flight concurrent run() preloads and survives transient store read errors during prune", async () => {
    const inner = await Effect.runPromise(makeMemoryQueueStore);
    let releaseFirstCommit!: () => void;
    const firstCommitEntered = new Promise<void>((resolve) => {
      releaseFirstCommit = resolve;
    });
    let unblockFirstCommit!: () => void;
    const holdFirstCommit = new Promise<void>((resolve) => {
      unblockFirstCommit = resolve;
    });

    let blockedOnce = false;
    let failNextGetRun = false;

    const store: QueueStoreService = {
      ...inner,
      commit: (write) => {
        if (!blockedOnce && write.runs?.some((run) => run.id === "rn-conc-1")) {
          blockedOnce = true;
          return Effect.promise(async () => {
            releaseFirstCommit();
            await holdFirstCommit;
          }).pipe(Effect.zipRight(inner.commit(write)));
        }
        return inner.commit(write);
      },
      getRun: (id) => {
        if (failNextGetRun && id === "rn-conc-1") {
          failNextGetRun = false;
          return Effect.fail(new StoreError({ cause: new Error("transient") }));
        }
        return inner.getRun(id);
      },
    };

    const queue = new RunQueue(store);
    await queue.pause();

    const factoryCalls = new Map<string, number>();
    queue.register("conc", (input, { runId }) => {
      factoryCalls.set(runId, (factoryCalls.get(runId) ?? 0) + 1);
      return Workflow.create<unknown, string>({
        execute: async () => `${runId}:${String(input)}`,
        input,
        name: "conc",
      });
    });

    try {
      const firstRun = queue.run("conc", "one", {
        links: {},
        pool: "default",
        runId: "rn-conc-1",
      });
      await Promise.race([firstCommitEntered, firstRun]);

      const secondRun = queue.run("conc", "two", {
        links: {},
        pool: "default",
        runId: "rn-conc-2",
      });
      await queue.prunePreloaded();

      unblockFirstCommit();
      await Promise.all([firstRun, secondRun]);

      failNextGetRun = true;
      await queue.prunePreloaded();

      await queue.resume();
      const [r1, r2] = await Promise.all([
        queue.settled("rn-conc-1"),
        queue.settled("rn-conc-2"),
      ]);

      expect(r1).toEqual({ status: "complete", value: "rn-conc-1:one" });
      expect(r2).toEqual({ status: "complete", value: "rn-conc-2:two" });
      expect(factoryCalls.get("rn-conc-1")).toBe(1);
      expect(factoryCalls.get("rn-conc-2")).toBe(1);
    } finally {
      unblockFirstCommit();
      await queue.stop();
    }
  });

  test("preserves unbounded channel history and large local checkpoints in Marbles RunQueue", async () => {
    const store = await Effect.runPromise(makeMemoryQueueStore);
    const largePayload = "x".repeat(1_200_000);
    let recordedCapacity: number | undefined;
    let replayedChunks = 0;

    const queue = new RunQueue(store, {
      attempts: {
        prepare: () => Promise.resolve(),
        started: (_runId, workflow) => {
          recordedCapacity = (
            workflow.root as unknown as {
              readonly channels: { readonly historyCapacity: number };
            }
          ).channels.historyCapacity;
        },
      },
    });

    queue.register("local-first", () =>
      Step.create<null, string>({
        execute: async (_input, ctx) => {
          ctx.write("chunk-1");
          ctx.write("chunk-2");
          const reader = ctx.step.subscribe().getReader();
          for (let i = 0; i < 4; i += 1) {
            const next = await reader.read();
            if (next.done) {
              break;
            }
            if (next.value._tag === "chunk") {
              replayedChunks += 1;
            }
            if (replayedChunks === 2) {
              await reader.cancel();
              break;
            }
          }
          return largePayload;
        },
        input: null,
        name: "local-first",
      })
    );

    try {
      await queue.run("local-first", null, {
        links: {},
        pool: "default",
        runId: "rn-local-1",
      });
      const settled = await queue.settled("rn-local-1");
      expect(recordedCapacity).toBe(Number.POSITIVE_INFINITY);
      expect(replayedChunks).toBe(2);
      expect(settled).toEqual({ status: "complete", value: largePayload });
    } finally {
      await queue.stop();
    }
  });

  test("preserves the original staged preload when a duplicate runId is submitted with different input", async () => {
    const store = await Effect.runPromise(makeMemoryQueueStore);
    const queue = new RunQueue(store);
    await queue.pause();

    const created: Workflow<unknown, string>[] = [];
    queue.register("idem-same-runid", (input) => {
      const wf = Workflow.create<unknown, string>({
        execute: async () => `ran:${String(input)}`,
        input,
        name: "idem-same-runid",
      });
      created.push(wf);
      return wf;
    });

    try {
      await queue.run("idem-same-runid", "first-input", {
        idempotencyKey: "k-same-runid",
        links: {},
        pool: "default",
        runId: "rn-same-1",
      });
      await queue.run("idem-same-runid", "second-input", {
        idempotencyKey: "k-same-runid",
        links: {},
        pool: "default",
        runId: "rn-same-1",
      });

      expect(created).toHaveLength(2);
      const secondReader = created[1]?.root.channelStream.getReader();
      expect((await secondReader?.read())?.done).toBe(true);

      await queue.resume();
      const settled = await queue.settled("rn-same-1");
      expect(settled).toEqual({ status: "complete", value: "ran:first-input" });
    } finally {
      await queue.stop();
    }
  });

  test("bounds per-submission preload pruning and disposes runnables staged after stop() begins", async () => {
    const inner = await Effect.runPromise(makeMemoryQueueStore);
    let getRunReads = 0;
    const store: QueueStoreService = {
      ...inner,
      getRun: (id) => {
        getRunReads += 1;
        return inner.getRun(id);
      },
    };
    const queue = new RunQueue(store);
    await queue.pause();

    queue.register("bounded-prune", (input) =>
      Workflow.create<unknown, string>({
        execute: async () => String(input),
        input,
        name: "bounded-prune",
      })
    );

    try {
      for (let i = 0; i < 25; i += 1) {
        await queue.run("bounded-prune", `in-${i}`, {
          links: {},
          pool: "default",
          runId: `rn-prune-${i}`,
        });
      }
      // Full O(N^2) sweep would issue 300 reads for 25 runs; bounded sweep (limit 8) stays well below.
      expect(getRunReads).toBeLessThan(200);
    } finally {
      await queue.stop();
    }

    const store2 = await Effect.runPromise(makeMemoryQueueStore);
    const queue2 = new RunQueue(store2);
    await queue2.pause();

    let releaseFactory!: () => void;
    const factoryGate = new Promise<void>((resolve) => {
      releaseFactory = resolve;
    });
    let factoryEntered!: () => void;
    const factoryEnteredPromise = new Promise<void>((resolve) => {
      factoryEntered = resolve;
    });
    let lateWorkflow: Workflow<unknown, string> | undefined;

    queue2.register("slow-factory", async (input) => {
      factoryEntered();
      await factoryGate;
      lateWorkflow = Workflow.create<unknown, string>({
        execute: async () => String(input),
        input,
        name: "slow-factory",
      });
      return lateWorkflow;
    });

    const pendingRun = queue2
      .run("slow-factory", "late", {
        links: {},
        pool: "default",
        runId: "rn-late-stop",
      })
      .catch(() => undefined);

    await factoryEnteredPromise;
    const stopping = queue2.stop();
    releaseFactory();
    await Promise.all([pendingRun, stopping]);

    expect(lateWorkflow).toBeDefined();
    const reader = lateWorkflow?.root.channelStream.getReader();
    expect((await reader?.read())?.done).toBe(true);
  });
});
