import { KeyedQueue } from "@foundry/lib/keyed-queue";
import { describe, expect, it } from "vitest";

const keys = [
  ["string", "a", "b"],
  ["number", 1, 2],
] as const;

describe.each(keys)("a keyed queue on %s keys", (_, first, second) => {
  it("serialises each key, runs other keys alongside, survives failure and cancellation, and drains", async () => {
    const queue = new KeyedQueue<typeof first | typeof second>();
    const order: string[] = [];
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    const controller = new AbortController();
    const cancelled = new Error("cancelled while queued");

    await expect(queue.idle(), "idle when empty").resolves.toBeUndefined();
    const held = queue.run(first, async () => {
      order.push("first held");
      await gate;
      order.push("first released");
      return "held";
    });
    const failed = queue.run(first, () => Promise.reject(new Error("boom")));
    const waiting = queue.run(
      first,
      () => {
        order.push("never");
        return Promise.resolve();
      },
      { signal: controller.signal }
    );
    const after = queue.run(first, () => {
      order.push("first after");
      return Promise.resolve("after");
    });
    await queue.run(second, () => {
      order.push("second");
      return Promise.resolve();
    });
    controller.abort(cancelled);
    await expect(waiting, "cancelled waiter").rejects.toBe(cancelled);
    await expect(
      queue.run(first, () => Promise.resolve(), {
        signal: AbortSignal.abort(cancelled),
      }),
      "already aborted"
    ).rejects.toBe(cancelled);
    expect(order, "while held").toEqual(["first held", "second"]);

    const idle = queue.idle();
    open();
    await idle;

    expect(order, "drained").toEqual([
      "first held",
      "second",
      "first released",
      "first after",
    ]);
    await expect(held, "held result").resolves.toBe("held");
    await expect(failed, "failure").rejects.toThrow("boom");
    await expect(after, "after failure").resolves.toBe("after");
  });
});
