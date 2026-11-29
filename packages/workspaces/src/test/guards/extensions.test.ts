import { AsyncLocalStorage } from "node:async_hooks";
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
});
