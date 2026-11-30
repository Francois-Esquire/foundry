import {
  asyncScope,
  createPassThroughAsyncScope,
} from "@foundry/lib/async-scope";
import { ReentrantCallError, type Turn, Turns } from "@foundry/lib/turns";
import { describe, expect, it } from "vitest";

const ADVICE = "use the view you were given";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const scopes = [
  ["the default guarded scope", () => undefined, true],
  ["a pass-through scope", () => createPassThroughAsyncScope<Turn>(), false],
] as const;

describe.each(scopes)("turns on %s", (_, scope, guarded) => {
  it("runs operations one at a time, in call order, past failures and cancelled waiters", async () => {
    const turns = new Turns(ADVICE, scope());
    const order: string[] = [];
    const { promise: gate, resolve: open } = Promise.withResolvers<void>();
    const step = (name: string, fail = false) =>
      turns.run(async () => {
        order.push(`${name} start`);
        await Promise.resolve();
        order.push(`${name} end`);
        if (fail) {
          throw new Error(name);
        }
        return name;
      });
    const controller = new AbortController();
    const cancelled = new Error("cancelled while waiting");

    expect(turns.reentrancyGuarded, "guarded").toBe(guarded);
    const held = turns.run(async () => {
      order.push("held start");
      await gate;
      order.push("held end");
      return "held";
    });
    const waiting = turns.run(() => order.push("never"), {
      signal: controller.signal,
    });
    const steps = [step("a"), step("b", true), step("c")];
    const syncValue = turns.run(() => "plain value");
    controller.abort(cancelled);
    await expect(waiting, "cancelled waiter").rejects.toBe(cancelled);
    await tick();
    expect(order, "while held").toEqual(["held start"]);
    await expect(
      turns.run(() => "late", { signal: AbortSignal.abort(cancelled) }),
      "already aborted"
    ).rejects.toBe(cancelled);

    open();
    const settled = await Promise.allSettled([held, ...steps, syncValue]);

    expect(
      settled.map((result) =>
        result.status === "fulfilled" ? result.value : String(result.reason)
      ),
      "results"
    ).toEqual(["held", "a", "Error: b", "c", "plain value"]);
    expect(order, "order").toEqual([
      "held start",
      "held end",
      "a start",
      "a end",
      "b start",
      "b end",
      "c start",
      "c end",
    ]);
    expect(await turns.run(() => "after"), "usable after").toBe("after");
  });
});

it("refuses a call from inside the running turn at once, however deep, when guarded", async () => {
  const turns = new Turns(ADVICE);
  const hook = () => turns.run(() => Promise.resolve("never"));

  const direct = await turns.run(async () => {
    await Promise.resolve();
    return hook().catch((error: unknown) => error);
  });
  const viaTimer = turns.run(async () => {
    await tick();
    return hook();
  });

  expect(direct, "direct reentry").toBeInstanceOf(ReentrantCallError);
  expect((direct as Error).message, "advice").toBe(ADVICE);
  await expect(viaTimer, "reentry across a timer").rejects.toBeInstanceOf(
    ReentrantCallError
  );
  await expect(
    turns.run(() => "after"),
    "usable after"
  ).resolves.toBe("after");
});

it("queues a call made after the turn ends, and a pass-through scope queues an inner call too", async () => {
  const guarded = new Turns(ADVICE);
  const { promise: ended, resolve: end } = Promise.withResolvers<void>();
  let later: Promise<string> | undefined;
  await guarded.run(() => {
    later = ended.then(() => guarded.run(() => "later"));
  });
  end();
  await expect(later, "after the turn").resolves.toBe("later");

  const open = new Turns(ADVICE, createPassThroughAsyncScope());
  let inner: Promise<string> | undefined;
  await open.run(async () => {
    inner = open.run(() => "after outer");
    await Promise.resolve();
  });
  await expect(inner, "inner call queued").resolves.toBe("after outer");
});

it("carries an ambient value across awaits in the scope the runtime gives", async () => {
  const scope = asyncScope<string>();
  const passThrough = createPassThroughAsyncScope<string>();

  expect(scope.get(), "outside").toBeUndefined();
  expect(
    await scope.run("active", async () => {
      await tick();
      return scope.get();
    }),
    "across awaits"
  ).toBe("active");
  expect(scope.get(), "after").toBeUndefined();
  expect(
    passThrough.run("active", () => passThrough.get()),
    "pass-through"
  ).toBeUndefined();
  expect([scope.active, passThrough.active], "active").toEqual([true, false]);
});
