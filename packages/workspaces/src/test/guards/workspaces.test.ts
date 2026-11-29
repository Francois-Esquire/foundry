import { AsyncLocalStorage } from "node:async_hooks";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ReentrantCallError } from "@foundry/lib/turns";
import {
  WorkspaceCatalog,
  type WorkspaceFileSystem,
  type WorkspaceId,
  WorkspaceNotFoundError,
  type WorkspaceRegistration,
  WorkspaceSourceUnsupportedError,
  type WorkspaceStore,
  Workspaces,
} from "@foundry/workspaces";
import {
  nodeFileSystem,
  workspaces as nodeWorkspaces,
} from "@foundry/workspaces/node";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { SqliteWorkspaceStore } from "@foundry/workspaces/store/sqlite";
import { describe, expect, it } from "vitest";
import { catalogChange, fileAt } from "../helpers/catalog";
import { makeRoot } from "../helpers/disk";
import {
  delegate,
  digestOf,
  emptySource,
  filePaths,
  type Gate,
  gate,
  host,
  hosted,
  lifecycle,
  memory,
  one,
  pass,
  recordChanges,
} from "../helpers/host";
import {
  directoryEntry,
  fileEntry,
  newRoot,
  registration,
  seed,
} from "../helpers/records";
import { libsqlDatabases } from "../helpers/sqlite";

const sqlite = libsqlDatabases("memory");

const stores: readonly (readonly [string, () => Promise<WorkspaceStore>])[] = [
  ["memory", () => Promise.resolve(new MemoryWorkspaceStore())],
  [
    "sqlite",
    async () =>
      new SqliteWorkspaceStore({
        database: await sqlite.open(),
        scope: "workspaces",
      }),
  ],
];

describe("races", () => {
  it("never answers a refresh with a scan that began before it was asked", async () => {
    const { root, store, workspace } = await hosted({ "README.md": "first" });
    const held = gate();
    let holding = true;
    const filesystem: WorkspaceFileSystem = {
      ...nodeFileSystem,
      async readDirectory(path) {
        const entries = await nodeFileSystem.readDirectory(path);
        if (path === root && holding) {
          holding = false;
          await pass(held);
        }
        return entries;
      },
    };
    const reopened = await host({ filesystem, store }).open(workspace.id);

    const stale = reopened.refresh();
    await held.entered.promise;
    await writeFile(join(root, "second.md"), "more");
    const current = reopened.refresh();
    held.release.resolve();
    const [, latest] = await Promise.all([stale, current]);

    expect(filePaths(latest.entries)).toEqual(["README.md", "second.md"]);
    expect(filePaths(await store.listEntries(workspace.id))).toEqual([
      "README.md",
      "second.md",
    ]);
  });

  it("queues a save behind a running observation so stale facts never land last", async () => {
    const { root, store, workspace, files } = await hosted({
      "README.md": "first",
    });
    const held = gate();
    let holding = true;
    const slow: WorkspaceFileSystem = {
      ...nodeFileSystem,
      async readFile(path) {
        if (holding) {
          holding = false;
          await pass(held);
        }
        return nodeFileSystem.readFile(path);
      },
    };
    const reopened = await host({ filesystem: slow, store }).open(workspace.id);

    const observation = reopened.refresh();
    await held.entered.promise;
    const save = reopened.save({
      expectedDigest: await digestOf("first"),
      fileId: one(files).id,
      text: "second",
    });
    held.release.resolve();
    await observation;

    expect(await save).toMatchObject({ catalog: "current", kind: "saved" });
    expect(one(await store.listEntries(workspace.id))).toMatchObject({
      digest: await digestOf("second"),
    });
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("second");
  });

  it("lets exactly one of two concurrent creations of a path win", async () => {
    const { root, workspace } = await hosted({});

    const results = await Promise.all([
      workspace.createFile({ path: "one.txt", text: "first" }),
      workspace.createFile({ path: "one.txt", text: "second" }),
    ]);

    expect(results.map((result) => result.kind)).toEqual(["saved", "failed"]);
    expect(await readFile(join(root, "one.txt"), "utf8")).toBe("first");
  });

  it("waits for a save before removal and deletes the descriptor it committed", async () => {
    const root = await makeRoot({ "file.txt": "first" });
    const inner = new MemoryWorkspaceStore();
    let held: Gate | undefined;
    const store = delegate(inner, {
      async commit(write) {
        const current = held;
        held = undefined;
        await pass(current);
        return inner.commit(write);
      },
    });
    const workspaces = host({ store });
    const workspace = await workspaces.load({ path: root });
    const file = one(await workspace.files());
    const changes = recordChanges(workspaces);
    const commit = gate();
    held = commit;

    const save = workspace.save({
      expectedDigest: file.digest,
      fileId: file.id,
      text: "second",
    });
    await commit.entered.promise;
    const removal = workspace.remove();
    commit.release.resolve();
    await Promise.all([save, removal]);

    expect(changes.map((change) => change.action)).toEqual([
      "change",
      "delete",
    ]);
    expect(changes[1]?.entry).toEqual(changes[0]?.entry);
  });

  it("resolves concurrent loads of one root to one durable Workspace", async () => {
    const root = await makeRoot({ "README.md": "hi" });
    const workspaces = host();

    const [left, right] = await Promise.all([
      workspaces.load({ path: root }),
      workspaces.load({ path: root }),
    ]);

    expect(left.id).toBe(right.id);
    expect((await workspaces.list()).items).toHaveLength(1);
  });

  it("attaches once when two cold loads race for the same closed Workspace", async () => {
    const attached: string[] = [];
    const workspaces = new Workspaces().extend(memory()).extend({
      applies: () => true,
      attach: ({ registration: record }) => {
        attached.push(record.id);
        return {};
      },
      name: "recorder",
    });
    const first = await workspaces.load({ memory: "same" });
    await workspaces.close(first.id);

    const [left, right] = await Promise.all([
      workspaces.load({ memory: "same" }),
      workspaces.load({ memory: "same" }),
    ]);

    expect(left).toBe(right);
    expect(attached).toEqual([first.id, first.id]);
    await workspaces.closeAll();
  });

  it("reuses the composition when a change listener opens the Workspace during load", async () => {
    const root = await makeRoot({ "README.md": "hello" });
    const attached: string[] = [];
    const workspaces = host().extend({
      applies: () => true,
      attach: ({ registration: record }) => {
        attached.push(record.id);
        return { capabilities: { tag: record.id } };
      },
      name: "recorder",
    });
    let fromListener: Promise<unknown> | undefined;
    workspaces.on("change", ({ entry }) => {
      fromListener ??= workspaces.open(entry.workspaceId);
    });

    const loaded = await workspaces.load({ path: root });

    expect(await fromListener).toBe(loaded);
    expect(attached).toEqual([loaded.id]);
    await workspaces.closeAll();
  });

  it.each(stores)(
    "settles one winner among racing loads, creations, saves and a removal on the %s store",
    async (_, open) => {
      const store = await open();
      const root = await makeRoot({ "a.md": "a\n" });
      const left = nodeWorkspaces({ store });
      const right = nodeWorkspaces({ store });

      const [first, second, third] = await Promise.all([
        left.load({ path: root }),
        left.load({ path: root }),
        right.load({ path: root }),
      ]);
      expect(first, "one instance per hub").toBe(second);
      expect(third.id, "one registration across hubs").toBe(first.id);
      expect((await left.list()).items.length, "registered once").toBe(1);

      const created = await Promise.all(
        ["first\n", "second\n", "third\n"].map((text) =>
          first.createFile({ path: "race.md", text })
        )
      );
      expect(
        created.filter((outcome) => outcome.kind === "saved").length,
        "one creation wins"
      ).toBe(1);

      const file = fileAt(await first.files(), "a.md");
      const saves = await Promise.all(
        ["x\n", "y\n"].map((text) =>
          first.save({ expectedDigest: file.digest, fileId: file.id, text })
        )
      );
      expect(
        saves.map((outcome) => outcome.kind).sort(),
        "one save wins"
      ).toEqual(["conflict", "saved"]);

      const [removal, refreshed] = await Promise.allSettled([
        third.remove(),
        first.refresh(),
      ]);
      expect(removal.status, "removal").toBe("fulfilled");
      expect(
        refreshed.status === "rejected" ? refreshed.reason : null,
        "a refresh racing a removal"
      ).toBeInstanceOf(WorkspaceNotFoundError);
      await Promise.all([left.closeAll(), right.closeAll()]);
    }
  );
});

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

function pauseAfterFirst(
  store: MemoryWorkspaceStore,
  method: "getWorkspace" | "listEntries"
) {
  type Read = (...args: unknown[]) => Promise<unknown>;
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let armed = true;
  const hold =
    (read: Read): Read =>
    async (...args) => {
      const answer = await read(...args);
      if (armed) {
        armed = false;
        reached.resolve();
        await release.promise;
      }
      return answer;
    };
  const readOf = (target: WorkspaceStore): Read =>
    (target[method] as Read).bind(target);
  const transaction = store.transaction.bind(store);
  Object.assign(store, {
    [method]: hold(readOf(store)),
    transaction: <T>(work: (view: WorkspaceStore) => Promise<T>) =>
      transaction((view) => work({ ...view, [method]: hold(readOf(view)) })),
  });
  return {
    reached: reached.promise,
    release: () => {
      release.resolve();
    },
  };
}

describe("a stopped clock", () => {
  it("advances freshness strictly under a stopped clock and leaves an untouched catalog identical", async () => {
    const { workspace, before } = await hosted(
      { "README.md": "first" },
      { clock: () => 1000 }
    );
    const first = await workspace.refresh();
    const second = await workspace.refresh();

    expect(first.entries, "untouched").toEqual(before);
    expect(
      [first.workspace.lastReconciledAt, second.workspace.lastReconciledAt],
      "strictly advancing"
    ).toEqual([1001, 1002]);
    expect(second.workspace.updatedAt, "no change, no update").toBe(1000);

    const file = one(await workspace.files());
    await workspace.save({
      expectedDigest: file.digest,
      fileId: file.id,
      text: "second",
    });
    expect(one(await workspace.files()).updatedAt, "save after").toBe(1003);
  });
});

describe("catalogs sharing one store", () => {
  it("removes a Workspace whole while another catalog over the store writes to it", async () => {
    const store = new MemoryWorkspaceStore();
    const first = new WorkspaceCatalog(store, () => undefined);
    const second = new WorkspaceCatalog(store, () => undefined);
    const workspace = registration({ path: newRoot("shared") });
    await first.create({
      entries: [fileEntry(workspace.id, { path: "a.md" })],
      workspace,
    });
    const paused = pauseAfterFirst(store, "listEntries");

    const removal = first.remove(workspace.id);
    await paused.reached;
    const insert = second.applyChange({
      change: catalogChange({
        inserted: [fileEntry(workspace.id, { path: "b.md" })],
      }),
      workspaceId: workspace.id,
    });
    paused.release();

    expect(await removal).toEqual({ kind: "removed" });
    expect(await insert).toEqual({ kind: "workspace-not-found" });
    expect(await store.listEntries(workspace.id)).toEqual([]);
  });

  it("registers one Workspace per root across catalogs over one store", async () => {
    const store = new MemoryWorkspaceStore();
    const first = new WorkspaceCatalog(store, () => undefined);
    const second = new WorkspaceCatalog(store, () => undefined);
    const root = newRoot("shared");
    const winner = registration({ path: root });
    const paused = pauseAfterFirst(store, "getWorkspace");

    const created = first.create({ entries: [], workspace: winner });
    await paused.reached;
    const duplicate = second.create({
      entries: [],
      workspace: registration({ path: root }),
    });
    paused.release();

    expect(await created).toEqual({ kind: "committed" });
    expect(await duplicate).toEqual({
      existingId: winner.id,
      kind: "workspace-exists",
    });
    expect((await store.listWorkspaces()).items).toEqual([winner]);
  });

  it("checks a change against rows another catalog just wrote", async () => {
    const store = new MemoryWorkspaceStore();
    const first = new WorkspaceCatalog(store, () => undefined);
    const second = new WorkspaceCatalog(store, () => undefined);
    const workspace = registration({ path: newRoot("shared") });
    await first.create({ entries: [], workspace });
    const ours = fileEntry(workspace.id, { path: "c.md" });
    const paused = pauseAfterFirst(store, "listEntries");

    const mine = first.applyChange({
      change: catalogChange({ inserted: [ours] }),
      workspaceId: workspace.id,
    });
    await paused.reached;
    const theirs = second.applyChange({
      change: catalogChange({
        inserted: [fileEntry(workspace.id, { path: "c.md" })],
      }),
      workspaceId: workspace.id,
    });
    paused.release();

    expect(await mine).toEqual({ kind: "committed" });
    expect(await theirs).toMatchObject({ kind: "conflict" });
    expect(await store.listEntries(workspace.id)).toEqual([ours]);
  });
});

describe("store reads", () => {
  it("counts Files without listing every entry when the store can count or page", async () => {
    const inner = new MemoryWorkspaceStore();
    const workspace = registration({ path: newRoot("count") });
    await seed(inner, workspace, [
      directoryEntry(workspace.id, "docs"),
      fileEntry(workspace.id, { path: "a.md" }),
      fileEntry(workspace.id, { path: "docs/b.md" }),
    ]);
    const listed: string[] = [];
    const listing = (workspaceId: WorkspaceId) => {
      listed.push(workspaceId);
      return inner.listEntries(workspaceId);
    };
    const counting = delegate(inner, {
      countEntries: (workspaceId, query) =>
        inner.countEntries(workspaceId, query),
      listEntries: listing,
    });
    const paging = delegate(inner, {
      listEntries: listing,
      listEntriesPage: async (workspaceId, input) => {
        const { items, nextCursor } = await inner.listEntriesPage(
          workspaceId,
          input
        );
        return nextCursor === undefined ? { items } : { items, nextCursor };
      },
    });
    const fileCount = async (store: WorkspaceStore) =>
      (await (await host({ store }).open(workspace.id)).summary()).fileCount;

    expect(await fileCount(counting), "countEntries").toBe(2);
    expect(await fileCount(paging), "pages without a total").toBe(2);
    expect(listed, "never listed").toEqual([]);
    expect(await fileCount(delegate(inner)), "minimal store").toBe(2);
  });
});
