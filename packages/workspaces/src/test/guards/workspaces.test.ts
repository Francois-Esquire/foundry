import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@foundry/lib/digest";
import {
  InvalidWorkspaceInputError,
  directory as portableDirectory,
  scanDirectory,
  WorkspaceCatalog,
  WorkspaceConflictError,
  type WorkspaceEntryId,
  type WorkspaceFileSystem,
  type WorkspaceId,
  WorkspaceNotFoundError,
  WorkspaceSourceUnavailableError,
  type WorkspaceStore,
  type WorkspaceStoreWrite,
  Workspaces,
} from "@foundry/workspaces";
import {
  nodeFileSystem,
  workspaces as nodeWorkspaces,
} from "@foundry/workspaces/node";
import { workspaceEventSchema } from "@foundry/workspaces/schema";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { SqliteWorkspaceStore } from "@foundry/workspaces/store/sqlite";
import { describe, expect, it } from "vitest";
import { catalogChange, fileAt } from "../helpers/catalog";
import { makeRoot } from "../helpers/disk";
import {
  createConfinedMemoryFs,
  delegate,
  digestOf,
  filePaths,
  type Gate,
  gate,
  host,
  hosted,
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
    const order: string[] = [];
    const slow: WorkspaceFileSystem = {
      ...nodeFileSystem,
      async readFile(path) {
        const bytes = await nodeFileSystem.readFile(path);
        if (holding) {
          holding = false;
          await pass(held);
          order.push("observed");
        }
        return bytes;
      },
      replaceFile(path, bytes) {
        order.push("replaced");
        return nodeFileSystem.replaceFile(path, bytes);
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
    await new Promise((resolve) => setTimeout(resolve, 20));
    held.release.resolve();
    await observation;

    expect(await save).toMatchObject({ catalog: "current", kind: "saved" });
    expect(order, "the save waits for the observation").toEqual([
      "observed",
      "replaced",
    ]);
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

  it("advances updatedAt strictly across fixed-clock saves and rejects stale scans after concurrent saves", async () => {
    const fixedClock = () => Date.parse("2026-10-15T12:00:00.000Z");
    const store = new MemoryWorkspaceStore();
    const { fs } = createConfinedMemoryFs(
      { "/ws/note.txt": "v0" },
      { extraDirs: ["/ws"], omitRealpath: true }
    );
    const runtime = new Workspaces({ clock: fixedClock, store }).extend(
      portableDirectory({ filesystem: fs })
    );
    const workspace = await runtime.load({ path: "/ws" });
    const [file] = await workspace.files();
    if (!file) {
      throw new Error("expected file");
    }

    const timestamps: number[] = [(await workspace.registration()).updatedAt];
    let expectedDigest = file.digest;
    for (const nextText of ["v1", "v2", "v3"]) {
      const saved = await workspace.save({
        expectedDigest,
        fileId: file.id,
        text: nextText,
      });
      if (saved.kind !== "saved") {
        throw new Error("expected saved");
      }
      expectedDigest = saved.snapshot.digest;
      timestamps.push((await workspace.registration()).updatedAt);
    }
    expect(timestamps[1], "save 1").toBeGreaterThan(timestamps[0] as number);
    expect(timestamps[2], "save 2").toBeGreaterThan(timestamps[1] as number);
    expect(timestamps[3], "save 3").toBeGreaterThan(timestamps[2] as number);

    const renamed = await workspace.rename("fixed-clock-rename");
    expect(renamed.updatedAt, "rename").toBeGreaterThan(
      timestamps[3] as number
    );

    const raceStore = new MemoryWorkspaceStore();
    const raceFs = createConfinedMemoryFs(
      { "/race/doc.txt": "old" },
      { extraDirs: ["/race"], omitRealpath: true }
    );
    const scanCaptured = Promise.withResolvers<void>();
    const resumeScan = Promise.withResolvers<void>();
    let holdOnce = true;
    const pausedFs: WorkspaceFileSystem = {
      ...raceFs.fs,
      async readFile(path) {
        const bytes = await raceFs.fs.readFile(path);
        if (holdOnce && path === "/race/doc.txt") {
          holdOnce = false;
          scanCaptured.resolve();
          await resumeScan.promise;
        }
        return bytes;
      },
    };

    const writerRuntime = new Workspaces({
      clock: fixedClock,
      store: raceStore,
    }).extend(portableDirectory({ filesystem: raceFs.fs }));
    const readerRuntime = new Workspaces({
      clock: fixedClock,
      store: raceStore,
    }).extend(portableDirectory({ filesystem: pausedFs }));

    const writer = await writerRuntime.load({ path: "/race" });
    const [raceFile] = await writer.files();
    if (!raceFile) {
      throw new Error("expected race file");
    }
    const reader = await readerRuntime.open(writer.id);

    const staleRefresh = reader.refresh();
    await scanCaptured.promise;

    const concurrentSave = await writer.save({
      expectedDigest: raceFile.digest,
      fileId: raceFile.id,
      text: "new",
    });
    expect(concurrentSave, "concurrent save").toMatchObject({
      catalog: "current",
      kind: "saved",
    });

    resumeScan.resolve();
    await expect(staleRefresh, "stale scan rejected").rejects.toBeInstanceOf(
      WorkspaceConflictError
    );

    const stored = await raceStore.getEntry(writer.id, raceFile.id);
    expect(stored, "newer save kept").toMatchObject({
      bytes: 3,
      digest: await sha256Hex(new TextEncoder().encode("new")),
      type: "file",
    });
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

  it("enforces cross-isolate CAS when store.transaction is absent", async () => {
    const backing = new MemoryWorkspaceStore();
    const nonTransactional = delegate(backing);

    const peer = new WorkspaceCatalog(nonTransactional, () => undefined);
    const workspace = registration({ path: newRoot("cas-race") });
    const file = fileEntry(workspace.id, { path: "note.md" });
    await peer.create({ entries: [file], workspace });

    let raced = false;
    const racingStore: WorkspaceStore = {
      ...nonTransactional,
      async commit(write) {
        if (!raced && write.expectedRevision !== undefined) {
          raced = true;
          await peer.rename(
            workspace.id,
            "concurrent-rename",
            workspace.updatedAt + 1000
          );
        }
        return nonTransactional.commit(write);
      },
    };
    const racingCatalog = new WorkspaceCatalog(racingStore, () => undefined);
    const outcome = await racingCatalog.applyChange({
      change: catalogChange({
        updated: [
          {
            ...file,
            bytes: 99,
            updatedAt: workspace.updatedAt + 2000,
          },
        ],
      }),
      updatedAt: workspace.updatedAt + 2000,
      workspaceId: workspace.id,
    });
    expect(outcome, "stale write rejected").toMatchObject({ kind: "conflict" });
    expect(
      (await backing.getWorkspace(workspace.id))?.name,
      "concurrent rename preserved"
    ).toBe("concurrent-rename");
  });

  it("advances revision on empty reconciliations so stale scans cannot regress lastReconciledAt or overwrite newer observations", async () => {
    const backing = new MemoryWorkspaceStore();
    const nonTransactional = delegate(backing);
    const catalogA = new WorkspaceCatalog(nonTransactional, () => undefined);
    const catalogB = new WorkspaceCatalog(nonTransactional, () => undefined);

    const workspace = registration({
      createdAt: 100,
      lastReconciledAt: 100,
      path: newRoot("empty-reconcile-cas"),
      updatedAt: 100,
    });
    const file = fileEntry(workspace.id, { path: "note.md" });
    await catalogA.create({ entries: [file], workspace });

    const newerEmpty = await catalogB.applyChange({
      change: catalogChange({}),
      expectedRevision: workspace.revision,
      lastReconciledAt: 102,
      workspaceId: workspace.id,
    });
    expect(newerEmpty, "newer empty reconciliation").toEqual({
      kind: "committed",
    });

    const afterNewer = await backing.getWorkspace(workspace.id);
    expect(afterNewer, "revision advanced, updatedAt kept").toMatchObject({
      lastReconciledAt: 102,
      revision: workspace.revision + 1,
      updatedAt: 100,
    });

    const olderEmpty = await catalogA.applyChange({
      change: catalogChange({}),
      expectedRevision: workspace.revision,
      lastReconciledAt: 101,
      workspaceId: workspace.id,
    });
    expect(olderEmpty, "stale empty reconciliation rejected").toMatchObject({
      kind: "conflict",
      stale: true,
    });

    const olderStaleEntries = await catalogA.applyChange({
      change: catalogChange({
        updated: [{ ...file, bytes: 99, updatedAt: 101 }],
      }),
      expectedRevision: workspace.revision,
      lastReconciledAt: 101,
      updatedAt: 101,
      workspaceId: workspace.id,
    });
    expect(
      olderStaleEntries,
      "stale entry scan after newer empty reconciliation rejected"
    ).toMatchObject({
      kind: "conflict",
      stale: true,
    });

    expect(
      await backing.getWorkspace(workspace.id),
      "newer lastReconciledAt preserved"
    ).toEqual(afterNewer);
    expect(
      await backing.listEntries(workspace.id),
      "entries untouched"
    ).toEqual([file]);
  });

  it("chunks large workspace.entries.changed events by entry count and strict UTF-8 byte budget under 1 MiB", async () => {
    const inner = new MemoryWorkspaceStore();
    const writes: WorkspaceStoreWrite[] = [];
    const store = delegate(inner, {
      commit: (write) => {
        writes.push(write);
        return inner.commit(write);
      },
    });

    let seq = 0;
    const countedCatalog = new WorkspaceCatalog(store, () => undefined, {
      clock: () => Date.parse("2026-10-15T12:00:00.000Z"),
      id: () => {
        seq += 1;
        return `evt-${seq}`;
      },
      maxEntriesPerEvent: 3,
    });
    const chunked = registration({ path: newRoot("chunked") });
    await countedCatalog.create({ entries: [], workspace: chunked });
    writes.length = 0;

    const seven = Array.from({ length: 7 }, (_, index) =>
      fileEntry(chunked.id, { path: `file-${index}.txt` })
    );
    expect(
      await countedCatalog.applyChange({
        change: catalogChange({ inserted: seven }),
        updatedAt: Date.parse("2026-10-15T12:00:05.000Z"),
        workspaceId: chunked.id,
      }),
      "count-chunked commit"
    ).toEqual({ kind: "committed" });
    const countEvents = writes[0]?.events ?? [];
    expect(countEvents, "3 chunks for 7 entries").toHaveLength(3);
    for (const event of countEvents) {
      expect(workspaceEventSchema.parse(event)).toEqual(event);
      if (event.type === "workspace.entries.changed") {
        expect(
          event.added.length + event.changed.length + event.removed.length
        ).toBeLessThanOrEqual(3);
      }
    }
    expect(
      countEvents.flatMap((event) =>
        event.type === "workspace.entries.changed" ? event.added : []
      ),
      "all 7 IDs delivered"
    ).toEqual(seven.map((entry) => entry.id));

    const budgetCatalog = new WorkspaceCatalog(store, () => undefined);
    const budgeted = registration({ path: newRoot("byte-budget") });
    await budgetCatalog.create({ entries: [], workspace: budgeted });
    writes.length = 0;

    const huge = Array.from({ length: 1000 }, (_, index) => {
      const id =
        `${String(index).padStart(4, "0")}-${"x".repeat(1095)}` as WorkspaceEntryId;
      return fileEntry(budgeted.id, { id, path: `f-${index}.txt` });
    });
    expect(
      await budgetCatalog.applyChange({
        change: catalogChange({ inserted: huge }),
        updatedAt: Date.parse("2026-10-15T12:00:05.000Z"),
        workspaceId: budgeted.id,
      }),
      "byte-budget commit"
    ).toEqual({ kind: "committed" });
    const byteEvents = writes[0]?.events ?? [];
    expect(byteEvents.length, "split across multiple events").toBeGreaterThan(
      1
    );
    const encoder = new TextEncoder();
    for (const event of byteEvents) {
      expect(workspaceEventSchema.parse(event)).toEqual(event);
      expect(encoder.encode(JSON.stringify(event)).byteLength).toBeLessThan(
        1024 * 1024
      );
    }
    expect(
      byteEvents.flatMap((event) =>
        event.type === "workspace.entries.changed" ? event.added : []
      ),
      "all 1000 IDs delivered"
    ).toEqual(huge.map((entry) => entry.id));

    const tinyBudget = new WorkspaceCatalog(store, () => undefined, {
      maxEventBytes: 64,
    });
    await expect(
      tinyBudget.applyChange({
        change: catalogChange({
          inserted: [fileEntry(budgeted.id, { path: "too-big-event.txt" })],
        }),
        workspaceId: budgeted.id,
      }),
      "event budget too small"
    ).rejects.toBeInstanceOf(InvalidWorkspaceInputError);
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

  it("eliminates full listEntries scans on single-file save and listener-free remove", async () => {
    const inner = new MemoryWorkspaceStore();
    let listEntriesCalls = 0;
    const countedStore: WorkspaceStore = {
      commit: (write) => inner.commit(write),
      countEntries: (id, query) => inner.countEntries(id, query),
      getEntry: (id, entryId) => inner.getEntry(id, entryId),
      getWorkspace: (selector) => inner.getWorkspace(selector),
      listEntries: (id) => {
        listEntriesCalls += 1;
        return inner.listEntries(id);
      },
      listEntriesPage: (id, input) => inner.listEntriesPage(id, input),
      listWorkspaces: (input) => inner.listWorkspaces(input),
    };

    const { fs } = createConfinedMemoryFs(
      {
        "/ws/a.txt": "alpha",
        "/ws/b.txt": "beta",
      },
      { extraDirs: ["/ws"], omitRealpath: true }
    );
    const workspaces = new Workspaces({
      observe: false,
      store: countedStore,
    }).extend(portableDirectory({ filesystem: fs }));

    const workspace = await workspaces.load({ path: "/ws" });
    const page = await workspace.entriesPage({ limit: 1, type: "file" });
    expect(page.items, "entriesPage items").toHaveLength(1);
    expect(page.nextCursor, "entriesPage cursor").toBe(1);
    const [file] = page.items;
    if (file?.type !== "file") {
      throw new Error("Expected a file entry");
    }

    listEntriesCalls = 0;
    const saved = await workspace.save({
      expectedDigest: file.digest,
      fileId: file.id,
      text: "alpha-v2",
    });
    expect(saved, "single-file save").toMatchObject({
      catalog: "current",
      kind: "saved",
    });
    expect(listEntriesCalls, "save did not scan all entries").toBe(0);

    await workspace.remove();
    expect(listEntriesCalls, "listener-free remove did not scan entries").toBe(
      0
    );
  });
});

describe("cancellation", () => {
  it("propagates AbortSignal through Workspaces and Workspace operations", async () => {
    const { fs } = createConfinedMemoryFs(
      { "/abort/a.txt": "hello" },
      { extraDirs: ["/abort"], readDelayMs: 50 }
    );
    const workspaces = new Workspaces({ observe: false }).extend(
      portableDirectory({ filesystem: fs })
    );
    const workspace = await workspaces.load({ path: "/abort" });
    const [file] = await workspace.files();
    if (!file) {
      throw new Error("expected file");
    }

    const controller = new AbortController();
    const reason = new Error("stop now");
    controller.abort(reason);

    await expect(
      workspaces.open(workspace.id, { signal: controller.signal }),
      "open"
    ).rejects.toBe(reason);
    await expect(
      workspace.read(file.id, { signal: controller.signal }),
      "read"
    ).rejects.toBe(reason);
    await expect(
      workspace.refresh({ signal: controller.signal }),
      "refresh"
    ).rejects.toBe(reason);
    await expect(
      workspace.save(
        { expectedDigest: file.digest, fileId: file.id, text: "next" },
        { signal: controller.signal }
      ),
      "save"
    ).rejects.toBe(reason);

    expect(
      await workspace.read(file.id),
      "unaffected after abort"
    ).toMatchObject({
      kind: "text",
      text: "hello",
    });

    const mid = new AbortController();
    const midReason = new Error("mid-flight");
    const pending = workspace.refresh({ signal: mid.signal });
    setTimeout(() => mid.abort(midReason), 5);
    await expect(pending, "mid-flight refresh abort").rejects.toBe(midReason);

    const missingFs = createConfinedMemoryFs({}, { extraDirs: [] });
    await expect(
      scanDirectory(missingFs.fs, "/gone"),
      "missing root"
    ).rejects.toBeInstanceOf(WorkspaceSourceUnavailableError);
  });

  it("preserves AbortSignal rejection during createFile reconciliation", async () => {
    const { fs } = createConfinedMemoryFs(
      { "/abort-create/a.txt": "a" },
      { extraDirs: ["/abort-create"], omitRealpath: true }
    );
    const controller = new AbortController();
    const reason = new Error("createFile reconcile aborted");
    let onNextReadDir: (() => void) | undefined;
    const abortingFs: WorkspaceFileSystem = {
      ...fs,
      async readDirectory(path) {
        const trigger = onNextReadDir;
        if (trigger !== undefined) {
          onNextReadDir = undefined;
          trigger();
        }
        return fs.readDirectory(path);
      },
    };
    const runtime = new Workspaces().extend(
      portableDirectory({ filesystem: abortingFs })
    );
    const workspace = await runtime.load({ path: "/abort-create" });
    onNextReadDir = () => {
      controller.abort(reason);
    };

    await expect(
      workspace.createFile(
        { path: "b.txt", text: "b" },
        { signal: controller.signal }
      )
    ).rejects.toBe(reason);
  });
});
