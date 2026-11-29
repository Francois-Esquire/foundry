import { AsyncLocalStorage } from "node:async_hooks";
import type { StorageSubscription } from "@foundry/core/storage";
import { ReentrantCallError } from "@foundry/lib/turns";
import {
  WorkspaceNotFoundError,
  type WorkspaceRegistration,
  WorkspaceSourceUnsupportedError,
  Workspaces,
} from "@foundry/workspaces";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { describe, expect, it } from "vitest";
import { makeRoot } from "../helpers/disk";
import {
  delegate,
  directoryFacts,
  emptySource,
  type Gate,
  gate,
  host,
  lifecycle,
  memory,
  pass,
} from "../helpers/host";

describe("startup and shutdown", () => {
  it("rolls back partially started hooks, keeps the startup error, and reports cleanup errors", async () => {
    const events: string[] = [];
    const reported: unknown[] = [];
    const store = new MemoryWorkspaceStore();
    const workspaces = new Workspaces({
      onError: (error) => {
        reported.push(error);
      },
      store,
    })
      .extend(memory())
      .extend(
        lifecycle("first", events, {
          stop: () => {
            throw new Error("cleanup boom");
          },
        })
      )
      .extend(
        lifecycle("second", events, {
          start: () => {
            throw new Error("start boom");
          },
        })
      );

    await expect(workspaces.load({ memory: "x" })).rejects.toThrow(
      "start boom"
    );
    expect(events).toEqual([
      "first:start",
      "second:start",
      "second:stop",
      "first:stop",
    ]);
    expect(reported).toEqual([new Error("cleanup boom")]);
  });

  it("finishes rollback and keeps the startup error even when stop and onError both throw", async () => {
    const events: string[] = [];
    const workspaces = new Workspaces({
      onError() {
        events.push("report");
        throw new Error("reporter boom");
      },
    })
      .extend(memory())
      .extend(lifecycle("first", events))
      .extend(
        lifecycle("second", events, {
          start: () => {
            throw new Error("start boom");
          },
          stop: () => {
            throw new Error("stop boom");
          },
        })
      );

    await expect(workspaces.load({ memory: "x" })).rejects.toThrow(
      "start boom"
    );
    expect(events).toEqual([
      "first:start",
      "second:start",
      "second:stop",
      "first:stop",
      "report",
    ]);
  });

  it("commits nothing when attach throws during load", async () => {
    const root = await makeRoot({ "README.md": "hello" });
    const store = new MemoryWorkspaceStore();
    const workspaces = host({ store }).extend({
      applies: () => true,
      attach: () => {
        throw new Error("attach failed");
      },
      name: "broken",
    });

    await expect(workspaces.load({ path: root })).rejects.toThrow(
      "attach failed"
    );
    expect((await store.listWorkspaces()).items).toEqual([]);
  });

  it("lets an async start hook close its own Workspace without deadlocking", async () => {
    const events: string[] = [];
    let closes = 1;
    const workspaces = new Workspaces()
      .extend(memory())
      .extend(
        lifecycle("closer", events, {
          async start(workspace) {
            if (closes > 0) {
              closes -= 1;
              await workspace.close();
            }
          },
        })
      )
      .extend(lifecycle("later", events));

    const first = await workspaces.load({ memory: "one" });
    expect(events, "after load").toEqual(["closer:start", "closer:stop"]);

    const reopened = await workspaces.open(first.id);
    expect(reopened).not.toBe(first);
    expect(events.slice(2), "after reopen").toEqual([
      "closer:start",
      "later:start",
    ]);

    await workspaces.closeAll();
    expect(events.slice(4), "after closeAll").toEqual([
      "later:stop",
      "closer:stop",
    ]);
  });

  it("lets an async start hook remove its own Workspace without deadlocking", async () => {
    const events: string[] = [];
    const store = new MemoryWorkspaceStore();
    const workspaces = new Workspaces({ store })
      .extend(memory())
      .extend(
        lifecycle("remover", events, {
          start: (workspace) => workspace.remove(),
        })
      )
      .extend(lifecycle("after", events));

    const loaded = await workspaces.load({ memory: "gone" });

    expect(events).toEqual(["remover:start", "remover:stop"]);
    expect((await store.listWorkspaces()).items).toEqual([]);
    await expect(workspaces.open(loaded.id)).rejects.toBeInstanceOf(
      WorkspaceNotFoundError
    );
  });

  it("aborts startup from close() or remove() called outside the hook's async context or after it awaits", async () => {
    const detached = AsyncLocalStorage.snapshot();
    const closeEvents: string[] = [];
    await new Workspaces()
      .extend(memory())
      .extend(
        lifecycle("first", closeEvents, {
          start: (workspace) => detached(() => workspace.close()),
        })
      )
      .extend(lifecycle("second", closeEvents))
      .load({ memory: "detached-close" });
    expect(closeEvents, "detached close").toEqual([
      "first:start",
      "first:stop",
    ]);

    const removeEvents: string[] = [];
    const store = new MemoryWorkspaceStore();
    const removing = new Workspaces({ store })
      .extend(memory())
      .extend(
        lifecycle("remover", removeEvents, {
          async start(workspace) {
            await store.listWorkspaces();
            await detached(() => workspace.remove());
          },
        })
      )
      .extend(lifecycle("after", removeEvents));
    const removed = await removing.load({ memory: "detached-remove" });
    expect(removeEvents, "detached remove").toEqual([
      "remover:start",
      "remover:stop",
    ]);
    expect((await store.listWorkspaces()).items).toEqual([]);
    await expect(removing.open(removed.id)).rejects.toBeInstanceOf(
      WorkspaceNotFoundError
    );
  });

  it("refuses a bare Workspaces.close(id) from inside a start hook with ReentrantCallError", async () => {
    const events: string[] = [];
    const workspaces = new Workspaces().extend(memory()).extend(
      lifecycle("bare", events, {
        async start(workspace) {
          await Promise.resolve();
          await workspaces.close(workspace.id);
        },
      })
    );

    await expect(workspaces.load({ memory: "reentry" })).rejects.toBeInstanceOf(
      ReentrantCallError
    );
    expect(events).toEqual(["bare:start", "bare:stop"]);
  });

  it("stops cleanly when a synchronous start hook requests close, on first and cold loads", async () => {
    const events: string[] = [];
    let requested: Promise<void> | undefined;
    const workspaces = new Workspaces().extend(memory()).extend({
      applies: () => true,
      attach: () => ({
        start(workspace) {
          events.push("start");
          requested = workspace.close();
        },
        stop() {
          events.push("stop");
        },
      }),
      name: "self-closing",
    });

    await workspaces.load({ memory: "one" });
    await requested;
    expect(events, "first load").toEqual(["start", "stop"]);

    await workspaces.load({ memory: "one" });
    await requested;
    expect(events, "cold reload").toEqual(["start", "stop", "start", "stop"]);
  });

  it("skips start hooks when close arrives before start begins", async () => {
    const events: string[] = [];
    let held: Gate | undefined;
    const workspaces = new Workspaces().extend(memory()).extend({
      applies: () => true,
      async attach() {
        const current = held;
        held = undefined;
        await pass(current);
        return {
          start() {
            events.push("start");
          },
        };
      },
      name: "gated",
    });
    const first = await workspaces.load({ memory: "pre-close" });
    await workspaces.close(first.id);
    const attach = gate();
    held = attach;

    const reopening = workspaces.open(first.id);
    await attach.entered.promise;
    const closing = workspaces.close(first.id);
    attach.release.resolve();
    await Promise.all([reopening, closing]);

    expect(events).toEqual(["start"]);
  });

  it("waits for a paused async start hook before running stop on an external close", async () => {
    const events: string[] = [];
    let held: Gate | undefined;
    const workspaces = new Workspaces()
      .extend(memory())
      .extend({
        applies: () => true,
        attach: () => ({
          async start() {
            events.push("start:enter");
            const current = held;
            held = undefined;
            await pass(current);
            events.push("start:acquired");
          },
          stop() {
            events.push("stop");
          },
        }),
        name: "paused",
      })
      .extend(lifecycle("second", events));
    const first = await workspaces.load({ memory: "external-close" });
    await workspaces.close(first.id);
    events.length = 0;
    const start = gate();
    held = start;

    const reopening = workspaces.open(first.id);
    await start.entered.promise;
    const closing = workspaces.close(first.id).then(() => {
      events.push("closed");
    });
    start.release.resolve();
    await Promise.all([reopening, closing]);

    expect(events).toEqual(["start:enter", "start:acquired", "stop", "closed"]);
  });

  it("refuses a load through another extension without restarting or poisoning the Workspace", async () => {
    const tag = Symbol("tag");
    const starts: string[] = [];
    let appliesGate: Gate | undefined;
    let stopGate: Gate | undefined;
    let pauseById: { skip: number; readonly gate: Gate } | undefined;
    const committed: string[] = [];
    const removalCommitted = Promise.withResolvers<void>();
    const inner = new MemoryWorkspaceStore();
    const store = delegate(inner, {
      async commit(write) {
        await inner.commit(write);
        if (write.removeWorkspace !== undefined) {
          committed.push("removed");
          removalCommitted.resolve();
        }
      },
      async getWorkspace(selector) {
        if (typeof selector === "string" && pauseById) {
          if (pauseById.skip > 0) {
            pauseById.skip -= 1;
          } else {
            const current = pauseById.gate;
            pauseById = undefined;
            await pass(current);
          }
        }
        return inner.getWorkspace(selector);
      },
    });
    const workspaces = new Workspaces({ store })
      .extend({
        async applies(record: WorkspaceRegistration) {
          const current = appliesGate;
          appliesGate = undefined;
          await pass(current);
          return record.source.kind === "alpha";
        },
        attach: () => ({
          capabilities: { [tag]: "alpha-cap" },
          start() {
            starts.push("alpha");
          },
          async stop() {
            const current = stopGate;
            stopGate = undefined;
            await pass(current);
          },
        }),
        identify: ({ alpha }: { readonly alpha: string }) => ({
          name: alpha,
          source: { kind: "alpha", path: `shared:${alpha}`, sourceId: null },
        }),
        name: "alpha",
        ref: "alpha",
        source: emptySource,
      })
      .extend({
        applies: (record: WorkspaceRegistration) =>
          record.source.kind === "beta",
        identify: ({ beta }: { readonly beta: string }) => ({
          name: beta,
          source: { kind: "beta", path: `shared:${beta}`, sourceId: null },
        }),
        name: "beta",
        ref: "beta",
        source: emptySource,
      });

    const first = await workspaces.load({ alpha: "same" });
    expect(Reflect.get(first, tag), "symbol capability").toBe("alpha-cap");
    await workspaces.close(first.id);

    const matching = gate();
    appliesGate = matching;
    const wrongFloor = workspaces.load({ beta: "same" });
    await matching.entered.promise;
    const directOpen = workspaces.open(first.id);
    matching.release.resolve();
    await expect(wrongFloor, "during matching").rejects.toBeInstanceOf(
      WorkspaceSourceUnsupportedError
    );
    expect((await directOpen).id, "open is not poisoned").toBe(first.id);
    expect(starts, "after concurrent open").toEqual(["alpha", "alpha"]);

    const stopping = gate();
    stopGate = stopping;
    const closing = workspaces.close(first.id);
    await stopping.entered.promise;
    const duringClose = workspaces.load({ beta: "same" });
    stopping.release.resolve();
    await closing;
    await expect(duringClose, "during close").rejects.toBeInstanceOf(
      WorkspaceSourceUnsupportedError
    );
    expect(starts, "nothing restarted").toEqual(["alpha", "alpha"]);

    const opening = gate();
    pauseById = { gate: opening, skip: 1 };
    const racingLoad = workspaces.load({ alpha: "same" });
    await opening.entered.promise;
    const removing = first.remove();
    await removalCommitted.promise;
    opening.release.resolve();
    await expect(removing, "remove").resolves.toBeUndefined();
    await expect(racingLoad, "racing load").rejects.toBeInstanceOf(
      WorkspaceNotFoundError
    );
    await expect(workspaces.open(first.id)).rejects.toBeInstanceOf(
      WorkspaceNotFoundError
    );
    expect(committed).toEqual(["removed"]);
    expect(starts, "never revived").toEqual(["alpha", "alpha"]);
  });

  it("bounds closeAll(timeoutMs) and constructor drainTimeoutMs when an observation refresh hangs and keeps eventual cleanup attached", async () => {
    let scanCount = 0;
    let triggerChange: (() => void) | undefined;
    let subscriptionClosed = false;
    const scanBlocked = Promise.withResolvers<void>();
    const releaseScan = Promise.withResolvers<void>();
    const waited: Promise<unknown>[] = [];

    const workspaces = new Workspaces({
      drainTimeoutMs: 20,
      store: new MemoryWorkspaceStore(),
      waitUntil: (promise) => {
        waited.push(promise);
      },
    }).extend({
      applies: () => true,
      identify: ({ mem }: { readonly mem: string }) => ({
        name: mem,
        source: { kind: "blocked", path: `blocked:${mem}`, sourceId: null },
      }),
      name: "blocked",
      ref: "mem" as const,
      source: () => ({
        scan: async () => {
          scanCount += 1;
          if (scanCount === 3) {
            scanBlocked.resolve();
            await releaseScan.promise;
          }
          return [];
        },
        watch(onChanged: () => void): Promise<StorageSubscription> {
          triggerChange = onChanged;
          return Promise.resolve({
            close: () => {
              subscriptionClosed = true;
              return Promise.resolve();
            },
          });
        },
      }),
    });

    await workspaces.load({ mem: "ws" }, { observe: true });
    triggerChange?.();
    await scanBlocked.promise;

    const started = Date.now();
    await workspaces.closeAll();
    expect(Date.now() - started, "bounded shutdown").toBeLessThan(200);
    expect(subscriptionClosed, "subscription closed").toBe(true);

    releaseScan.resolve();
    await Promise.all(waited);
  });

  it("bounds closeAll(signal) when a pending opening is blocked in attach()", async () => {
    const attachEntered = Promise.withResolvers<void>();
    const releaseAttach = Promise.withResolvers<void>();
    let pendingGate: Promise<void> | undefined;
    let cleanedUp = false;
    const waited: Promise<unknown>[] = [];

    const workspaces = new Workspaces({
      store: new MemoryWorkspaceStore(),
      waitUntil: (promise) => {
        waited.push(promise);
      },
    }).extend({
      applies: () => true,
      attach() {
        return {
          async start() {
            const currentGate = pendingGate;
            if (currentGate !== undefined) {
              pendingGate = undefined;
              attachEntered.resolve();
              await currentGate;
            }
          },
          stop() {
            cleanedUp = true;
          },
        };
      },
      identify: ({ mem }: { readonly mem: string }) => ({
        name: mem,
        source: { kind: "slow", path: `slow:${mem}`, sourceId: null },
      }),
      name: "slow",
      ref: "mem" as const,
      source: () => ({
        scan: () => Promise.resolve([]),
      }),
    });

    const seeded = await workspaces.load({ mem: "ws-slow" });
    await workspaces.close(seeded.id);
    cleanedUp = false;

    pendingGate = releaseAttach.promise;
    const opening = workspaces.open(seeded.id);
    opening.catch(() => undefined);
    await attachEntered.promise;

    const controller = new AbortController();
    const abortReason = new Error("shutdown-abort");
    const closing = workspaces.closeAll({ signal: controller.signal });
    setTimeout(() => controller.abort(abortReason), 15);
    await expect(closing, "aborted closeAll").rejects.toBe(abortReason);

    releaseAttach.resolve();
    await Promise.all(waited);
    expect(cleanedUp, "eventual cleanup ran").toBe(true);
  });

  it("cancels aborted open() without leaking watchers and drains debounced observation refreshes", async () => {
    const store = new MemoryWorkspaceStore();
    const attachEntered = Promise.withResolvers<void>();
    const releaseAttach = Promise.withResolvers<void>();
    let pendingAttachGate: Promise<void> | undefined;
    let watches = 0;
    let closed = 0;
    let triggerWatch: (() => void) | undefined;
    let scans = 0;

    const extension = {
      applies: () => true,
      async attach() {
        const waitFor = pendingAttachGate;
        if (waitFor !== undefined) {
          pendingAttachGate = undefined;
          attachEntered.resolve();
          await waitFor;
        }
        return {};
      },
      identify: ({ mem }: { readonly mem: string }) => ({
        name: mem,
        source: { kind: "mem", path: `mem:${mem}`, sourceId: null },
      }),
      name: "mem",
      ref: "mem",
      source: () => ({
        scan: () => {
          scans += 1;
          return Promise.resolve([]);
        },
        watch(changed: () => void): Promise<StorageSubscription> {
          watches += 1;
          triggerWatch = changed;
          return Promise.resolve({
            close: () => {
              closed += 1;
              return Promise.resolve();
            },
          });
        },
      }),
    };

    const runtime = new Workspaces({ store }).extend(extension);
    const seeded = await runtime.load({ mem: "abort-open" });
    await runtime.close(seeded.id);

    pendingAttachGate = releaseAttach.promise;
    const controller = new AbortController();
    const abortReason = new Error("open aborted");
    const opening = runtime.open(seeded.id, {
      observe: true,
      signal: controller.signal,
    });
    await attachEntered.promise;
    controller.abort(abortReason);
    await expect(opening, "open aborted").rejects.toBe(abortReason);

    releaseAttach.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect({ closed, watches }, "no leaked watchers").toEqual({
      closed: 0,
      watches: 0,
    });

    const observed = await runtime.open(seeded.id, { observe: true });
    expect(watches, "watched on reopen").toBe(1);
    const scansBefore = scans;
    triggerWatch?.();
    await runtime.drain();
    expect(scans, "debounced refresh drained").toBeGreaterThan(scansBefore);

    const wedged = Promise.withResolvers<void>();
    runtime.on("change", () => wedged.promise);
    await runtime.closeAll({ timeoutMs: 25 });
    expect(closed, "watcher closed").toBe(1);
    expect(observed.id).toBe(seeded.id);
    wedged.resolve();
  });

  it("finishes closing remaining workspaces and drains inflight work when one stop() rejects", async () => {
    const store = new MemoryWorkspaceStore();
    const stopBGate = Promise.withResolvers<void>();
    const listenerGate = Promise.withResolvers<void>();
    let stoppedB = false;
    let listenerDone = false;
    const waited: Promise<unknown>[] = [];

    const runtime = new Workspaces({
      store,
      waitUntil: (promise) => {
        waited.push(promise);
      },
    })
      .extend(
        memory(() => ({ scan: () => Promise.resolve([directoryFacts("a")]) }))
      )
      .extend({
        applies: () => true,
        attach: ({ registration }) => ({
          stop: async () => {
            if (registration.name === "fail-a") {
              throw new Error("stop A failed");
            }
            await stopBGate.promise;
            stoppedB = true;
          },
        }),
        name: "stopper",
      });

    runtime.on("change", async () => {
      await listenerGate.promise;
      listenerDone = true;
    });

    await runtime.load({ memory: "fail-a" });
    await runtime.load({ memory: "slow-b" });

    let closeAllSettled = false;
    const closing = runtime.closeAll().then(
      () => {
        closeAllSettled = true;
      },
      (error) => {
        closeAllSettled = true;
        throw error;
      }
    );

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(closeAllSettled, "still waiting for B and listeners").toBe(false);

    stopBGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(stoppedB, "workspace B closed").toBe(true);
    expect(closeAllSettled, "still waiting for inflight listeners").toBe(false);

    listenerGate.resolve();
    await expect(closing, "propagates stop A failure").rejects.toThrow(
      "stop A failed"
    );
    expect(listenerDone, "inflight listeners drained").toBe(true);
    await Promise.all(waited);
  });

  it("keeps a cancelled opening visible to unbounded closeAll() and prevents its stale handle from closing a replacement", async () => {
    const store = new MemoryWorkspaceStore();
    const firstStartEntered = Promise.withResolvers<void>();
    const releaseFirstStart = Promise.withResolvers<void>();
    let firstHandle: { close(): Promise<void> } | undefined;
    let startIndex = 0;
    const stopped: number[] = [];

    const runtime = new Workspaces({ store }).extend(memory()).extend({
      applies: () => true,
      attach() {
        startIndex += 1;
        const generation = startIndex;
        return {
          async start(workspace) {
            if (generation === 2) {
              firstHandle = workspace;
              firstStartEntered.resolve();
              await releaseFirstStart.promise;
            }
          },
          stop() {
            stopped.push(generation);
          },
        };
      },
      name: "gen",
    });

    const seeded = await runtime.load({ memory: "reopen-race" });
    await runtime.close(seeded.id);

    const controller = new AbortController();
    const abortReason = new Error("abort-gen-2");
    const cancelledOpen = runtime.open(seeded.id, {
      signal: controller.signal,
    });
    await firstStartEntered.promise;
    controller.abort(abortReason);
    await expect(cancelledOpen, "gen 2 aborted").rejects.toBe(abortReason);

    const replacement = await runtime.open(seeded.id);
    expect(replacement.id).toBe(seeded.id);

    await firstHandle?.close();
    expect(stopped, "replacement gen 3 not stopped by gen 2 handle").toEqual([
      1, 2,
    ]);

    let shutdownDone = false;
    const shuttingDown = runtime.closeAll().then(() => {
      shutdownDone = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(
      shutdownDone,
      "unbounded closeAll waits for cancelled gen 2 start() to settle"
    ).toBe(false);

    releaseFirstStart.resolve();
    await shuttingDown;
    expect(stopped, "replacement gen 3 stopped during closeAll").toEqual([
      1, 2, 3,
    ]);
  });

  it("closes a late watch() subscription immediately without running initial refresh when open() aborted", async () => {
    const store = new MemoryWorkspaceStore();
    const watchPending = Promise.withResolvers<StorageSubscription>();
    let watchCalled = 0;
    let subscriptionClosed = 0;
    let scans = 0;

    const runtime = new Workspaces({ store }).extend({
      applies: () => true,
      identify: ({ mem }: { readonly mem: string }) => ({
        name: mem,
        source: { kind: "late-watch", path: `late:${mem}`, sourceId: null },
      }),
      name: "late-watch",
      ref: "mem" as const,
      source: () => ({
        scan: () => {
          scans += 1;
          return Promise.resolve([]);
        },
        watch: () => {
          watchCalled += 1;
          return watchPending.promise;
        },
      }),
    });

    const seeded = await runtime.load({ mem: "ws" });
    await runtime.close(seeded.id);
    const scansAfterSeed = scans;

    const controller = new AbortController();
    const abortReason = new Error("abort-during-watch");
    const opening = runtime.open(seeded.id, {
      observe: true,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(watchCalled, "watch initiated").toBe(1);

    controller.abort(abortReason);
    await expect(opening, "open aborted").rejects.toBe(abortReason);

    watchPending.resolve({
      close: () => {
        subscriptionClosed += 1;
        return Promise.resolve();
      },
    });
    await runtime.closeAll();

    expect(subscriptionClosed, "late subscription closed").toBe(1);
    expect(scans, "initial refresh skipped for cancelled open").toBe(
      scansAfterSeed
    );
  });
});
