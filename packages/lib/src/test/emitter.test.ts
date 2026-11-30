import { TypedEmitter } from "@foundry/lib/emitter";
import { expect, it } from "vitest";

interface WatchEvents {
  change: [path: string, size: number];
  error: [err: unknown];
  ready: [];
}

it("delivers a watcher's events to listeners added, once, and removed", () => {
  const watcher = new TypedEmitter<WatchEvents>();
  const seen: string[] = [];
  const receivers: unknown[] = [];
  function onChange(this: unknown, path: string, size: number) {
    receivers.push(this);
    seen.push(`${path}:${String(size)}`);
  }
  const onReady = () => seen.push("ready");

  expect(watcher.emit("ready"), "no listener").toBe(false);
  watcher.addListener("change", onChange).on("change", onChange);
  watcher.once("ready", onReady);
  expect(
    [watcher.listenerCount("change"), watcher.listenerCount("ready")],
    "registered"
  ).toEqual([2, 1]);
  expect(watcher.emit("change", "a.ts", 1), "delivered").toBe(true);
  expect(watcher.emit("ready"), "once delivered").toBe(true);
  expect(watcher.emit("ready"), "once spent").toBe(false);
  expect(seen, "after first emits").toEqual(["a.ts:1", "a.ts:1", "ready"]);
  expect(receivers, "receiver").toEqual([watcher, watcher]);

  watcher.removeListener("change", onChange);
  expect(watcher.listenerCount("change"), "one removed").toBe(1);
  watcher.off("change", onChange).off("change", onChange);
  watcher.off("ready", onReady);
  expect(watcher.emit("change", "b.ts", 2), "all removed").toBe(false);

  watcher.on("ready", onReady).on("change", onChange);
  watcher.removeAllListeners("ready");
  expect(
    [watcher.listenerCount("ready"), watcher.listenerCount("change")],
    "event cleared"
  ).toEqual([0, 1]);
  watcher.removeAllListeners();
  expect(watcher.listenerCount("change"), "all cleared").toBe(0);

  const boom = new Error("boom");
  expect(() => watcher.emit("error", boom), "unhandled error").toThrow(boom);
  expect(() => watcher.emit("error", "bad"), "unhandled text").toThrow("bad");
  expect(() => new TypedEmitter().emit("error"), "unhandled bare").toThrow(
    "Unhandled error."
  );
  const caught: unknown[] = [];
  watcher.on("error", (err) => caught.push(err));
  expect(watcher.emit("error", boom), "handled error").toBe(true);
  expect(caught, "caught").toEqual([boom]);
});

it("fires a once listener at most once when a listener emits again", () => {
  const emitter = new TypedEmitter<WatchEvents>();
  let fired = 0;
  let again = true;
  emitter.on("ready", () => {
    if (again) {
      again = false;
      emitter.emit("ready");
    }
  });
  emitter.once("ready", () => {
    fired += 1;
  });

  emitter.emit("ready");

  expect(fired, "fired").toBe(1);
  expect(emitter.listenerCount("ready"), "left").toBe(1);
});

it("removes the latest of a listener added twice", () => {
  const emitter = new TypedEmitter<{ tick: [label: string] }>();
  const order: string[] = [];
  const first = (label: string) => order.push(`first:${label}`);
  const second = (label: string) => order.push(`second:${label}`);

  emitter.on("tick", first).on("tick", second).on("tick", first);
  emitter.off("tick", first);
  emitter.emit("tick", "x");

  expect(order, "order").toEqual(["first:x", "second:x"]);
});

it("lets listeners removed during an emit still hear that emit, as Node's emitter does", () => {
  const emitter = new TypedEmitter<WatchEvents>();
  const heard: string[] = [];
  const late = () => heard.push("late once");
  const last = () => heard.push("last once");
  emitter.on("ready", () => {
    heard.push("first");
    emitter.off("ready", late);
  });
  emitter.once("ready", late);
  emitter.on("ready", () => {
    heard.push("clearing");
    emitter.removeAllListeners("ready");
  });
  emitter.once("ready", last);

  emitter.emit("ready");

  expect(heard, "heard").toEqual([
    "first",
    "late once",
    "clearing",
    "last once",
  ]);
  expect(emitter.emit("ready"), "cleared").toBe(false);
});
