import { cancelJob } from "@foundry/queue";
import { makeMemoryQueueStore } from "@foundry/queue/store/memory";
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

    // Local cancel disposes its preloaded workflow immediately.
    await queue.cancelRun("rn-preload-1", "no-longer-needed");
    const firstReader = created[0]?.root.channelStream.getReader();
    expect((await firstReader?.read())?.done).toBe(true);

    // Remote replica cancels a queued run straight in the shared store;
    // the next queue.run() prunes and disposes the stale preloaded entry.
    await queue.run("preloaded", "remote-cancelled", {
      links: {},
      pool: "default",
      runId: "rn-preload-remote",
    });
    await Effect.runPromise(
      cancelJob(store, "rn-preload-remote", "other-replica")
    );

    await queue.run("preloaded", "fourth", {
      links: {},
      pool: "default",
      runId: "rn-preload-4",
    });
    const remoteReader = created[2]?.root.channelStream.getReader();
    expect((await remoteReader?.read())?.done).toBe(true);

    // stop() disposes all remaining preloaded workflows.
    await queue.stop();
    const fourthReader = created[3]?.root.channelStream.getReader();
    expect((await fourthReader?.read())?.done).toBe(true);
  });
});
