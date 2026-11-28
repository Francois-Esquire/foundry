import { describe, expect, test } from "vitest";
import type { WorkspaceCatalogChange, WorkspaceChange } from "../catalog";
import { WorkspaceCatalog } from "../catalog";
import type { WorkspaceEntry, WorkspaceFile } from "../schema";
import { workspaceEventSchema } from "../schema";
import type { WorkspaceStore, WorkspaceStoreWrite } from "../store";
import { MemoryWorkspaceStore } from "../store/memory";
import {
  directoryRecord,
  fileRecord,
  hostWorkspace,
  newRoot,
  newWorkspaceEntryId,
  newWorkspaceId,
  otherSourceWorkspace,
} from "../testing/records";
import { interceptCommits } from "./helpers/commits";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const EDITED_DIGEST =
  "1fb9f4097256db2d7b1e13aff79cee44339891a31c556b9cf6093885773b3618";

function fixture() {
  const store = new MemoryWorkspaceStore();
  const published: WorkspaceChange[] = [];
  const catalog = new WorkspaceCatalog(store, (changes) => {
    published.push(...changes);
  });
  return { catalog, published, store };
}

function change(
  parts: Partial<WorkspaceCatalogChange>
): WorkspaceCatalogChange {
  return { deleted: [], inserted: [], updated: [], ...parts };
}

describe("WorkspaceCatalog", () => {
  test("registers a Workspace with every entry type and counts only regular files", async () => {
    const { catalog, published } = fixture();
    const workspace = hostWorkspace({ path: newRoot("entries") });
    const file = fileRecord(workspace.id, { path: "file.txt" });
    const entries: WorkspaceEntry[] = [
      { ...directoryRecord(workspace.id, "device"), type: "device" },
      directoryRecord(workspace.id, "empty"),
      file,
      {
        ...directoryRecord(workspace.id, "link"),
        target: "../missing",
        type: "symlink",
      },
      { ...directoryRecord(workspace.id, "pipe"), type: "pipe" },
      { ...directoryRecord(workspace.id, "socket"), type: "socket" },
    ];

    expect(await catalog.create({ entries, workspace })).toEqual({
      kind: "committed",
    });
    expect(await catalog.getWorkspace(workspace.id)).toEqual(workspace);
    expect(await catalog.listEntries(workspace.id)).toEqual(entries);
    expect(await catalog.getEntry(workspace.id, file.id)).toEqual(file);
    expect(await catalog.countFiles(workspace.id)).toBe(1);
    expect(published).toEqual(
      entries.map((entry) => ({ action: "add", entry }))
    );
  });

  test("refuses entries that belong to another Workspace at registration", async () => {
    const { catalog } = fixture();
    const workspace = hostWorkspace({ path: newRoot("foreign") });
    const foreign = fileRecord(newWorkspaceId(), { path: "README.md" });

    await expect(
      catalog.create({ entries: [foreign], workspace })
    ).rejects.toThrow("does not belong");
    expect(await catalog.getWorkspace(workspace.id)).toBeNull();
  });

  test("resolves a second Workspace over one root to the first", async () => {
    const { catalog, published } = fixture();
    const root = newRoot("alpha");
    const first = hostWorkspace({ path: root });
    await catalog.create({ entries: [], workspace: first });
    const second = hostWorkspace({ path: root });

    expect(
      await catalog.create({
        entries: [fileRecord(second.id, { path: "README.md" })],
        workspace: second,
      })
    ).toEqual({ existingId: first.id, kind: "workspace-exists" });
    expect(await catalog.getWorkspace(second.id)).toBeNull();
    expect(published).toEqual([]);
  });

  test("resolves a second Workspace over one source reference to the first", async () => {
    const { catalog } = fixture();
    const artifactId = crypto.randomUUID();
    const first = otherSourceWorkspace(artifactId, newRoot("first"));
    await catalog.create({ entries: [], workspace: first });

    expect(
      await catalog.create({
        entries: [],
        workspace: otherSourceWorkspace(artifactId, newRoot("second")),
      })
    ).toEqual({ existingId: first.id, kind: "workspace-exists" });
  });

  test("resolves a candidate that collides on both rules to the root's owner", async () => {
    const { catalog } = fixture();
    const sharedSourceId = crypto.randomUUID();
    const contestedRoot = newRoot("contested");
    const byReference = otherSourceWorkspace(sharedSourceId, newRoot("first"));
    const byRoot = otherSourceWorkspace(crypto.randomUUID(), contestedRoot);
    await catalog.create({ entries: [], workspace: byReference });
    await catalog.create({ entries: [], workspace: byRoot });

    expect(
      await catalog.create({
        entries: [],
        workspace: otherSourceWorkspace(sharedSourceId, contestedRoot),
      })
    ).toEqual({ existingId: byRoot.id, kind: "workspace-exists" });
  });

  test("lets exactly one of two concurrent registrations over one root win", async () => {
    const { catalog } = fixture();
    const root = newRoot("race");
    const first = hostWorkspace({ path: root });
    const second = hostWorkspace({ path: root });

    const results = await Promise.all([
      catalog.create({ entries: [], workspace: first }),
      catalog.create({ entries: [], workspace: second }),
    ]);

    expect(results).toEqual([
      { kind: "committed" },
      { existingId: first.id, kind: "workspace-exists" },
    ]);
  });

  test("applies one change as a whole and publishes it", async () => {
    const { catalog, published } = fixture();
    const workspace = hostWorkspace({ path: newRoot("alpha") });
    const kept = fileRecord(workspace.id, { path: "README.md" });
    const removed = fileRecord(workspace.id, { path: "old.md" });
    await catalog.create({ entries: [kept, removed], workspace });
    published.length = 0;

    const edited: WorkspaceFile = {
      ...kept,
      bytes: 12,
      digest: EDITED_DIGEST,
      updatedAt: 5000,
    };
    const src = directoryRecord(workspace.id, "src");
    const added = fileRecord(workspace.id, { path: "src/new.ts" });

    expect(
      await catalog.applyChange({
        change: change({
          deleted: [removed],
          inserted: [src, added],
          updated: [edited],
        }),
        lastReconciledAt: 5000,
        updatedAt: 5000,
        workspaceId: workspace.id,
      })
    ).toEqual({ kind: "committed" });

    expect(await catalog.listEntries(workspace.id)).toEqual([
      edited,
      src,
      added,
    ]);
    expect(await catalog.getWorkspace(workspace.id)).toMatchObject({
      lastReconciledAt: 5000,
      updatedAt: 5000,
    });
    expect(published).toEqual([
      { action: "delete", entry: removed },
      { action: "change", entry: edited },
      { action: "add", entry: src },
      { action: "add", entry: added },
    ]);
  });

  test("records a one-File update without touching freshness", async () => {
    const { catalog } = fixture();
    const workspace = hostWorkspace({ path: newRoot("written") });
    const file = fileRecord(workspace.id, { path: "notes.md" });
    const sibling = fileRecord(workspace.id, { path: "other.md" });
    await catalog.create({ entries: [file, sibling], workspace });
    const updatedAt = file.updatedAt + 5000;
    const written = { ...file, bytes: 42, digest: EDITED_DIGEST, updatedAt };

    expect(
      await catalog.applyChange({
        change: change({ updated: [written] }),
        updatedAt,
        workspaceId: workspace.id,
      })
    ).toEqual({ kind: "committed" });

    expect(await catalog.getEntry(workspace.id, file.id)).toEqual(written);
    expect(await catalog.getEntry(workspace.id, sibling.id)).toEqual(sibling);
    expect(await catalog.getWorkspace(workspace.id)).toMatchObject({
      lastReconciledAt: workspace.lastReconciledAt,
      updatedAt,
    });
  });

  test("advances freshness strictly when stale callers propose the same observation time", async () => {
    const { catalog } = fixture();
    const workspace = hostWorkspace({ path: newRoot("freshness") });
    await catalog.create({ entries: [], workspace });
    const input = {
      change: change({}),
      lastReconciledAt: 1001,
      workspaceId: workspace.id,
    };

    await catalog.applyChange(input);
    const first = await catalog.getWorkspace(workspace.id);
    await catalog.applyChange(input);
    const second = await catalog.getWorkspace(workspace.id);

    expect(first?.lastReconciledAt).toBeGreaterThan(workspace.lastReconciledAt);
    expect(second?.lastReconciledAt).toBeGreaterThan(
      first?.lastReconciledAt ?? 0
    );
  });

  test("moves one File onto a path the same change frees", async () => {
    const { catalog } = fixture();
    const workspace = hostWorkspace({ path: newRoot("alpha") });
    const target = fileRecord(workspace.id, { path: "README.md" });
    const docs = directoryRecord(workspace.id, "docs");
    const traveller = fileRecord(workspace.id, { path: "docs/README.md" });
    await catalog.create({ entries: [target, docs, traveller], workspace });

    const arrived: WorkspaceFile = {
      ...traveller,
      path: "README.md",
      updatedAt: 6000,
    };

    expect(
      await catalog.applyChange({
        change: change({ deleted: [target], updated: [arrived] }),
        workspaceId: workspace.id,
      })
    ).toEqual({ kind: "committed" });
    expect(await catalog.listEntries(workspace.id)).toEqual([arrived, docs]);
  });

  test("refuses a change that leaves an invalid tree, changing nothing", async () => {
    const { catalog, published } = fixture();
    const workspace = hostWorkspace({ path: newRoot("structure") });
    const parent = directoryRecord(workspace.id, "src");
    const child = fileRecord(workspace.id, { path: "src/file.ts" });
    const kept = fileRecord(workspace.id, { path: "README.md" });
    await catalog.create({ entries: [parent, child, kept], workspace });
    const before = await catalog.getWorkspace(workspace.id);
    published.length = 0;

    const orphaning = change({ deleted: [parent] });
    const colliding = change({
      deleted: [child],
      inserted: [
        fileRecord(workspace.id, { path: "added.md" }),
        fileRecord(workspace.id, { path: "added.md" }),
      ],
      updated: [{ ...kept, digest: EDITED_DIGEST }],
    });
    for (const refused of [orphaning, colliding]) {
      expect(
        await catalog.applyChange({
          change: refused,
          lastReconciledAt: 9000,
          updatedAt: 9000,
          workspaceId: workspace.id,
        })
      ).toMatchObject({ kind: "conflict" });
    }

    expect(await catalog.listEntries(workspace.id)).toEqual([
      kept,
      parent,
      child,
    ]);
    expect(await catalog.getWorkspace(workspace.id)).toEqual(before);
    expect(published).toEqual([]);
  });

  test("refuses a change that names rows this Workspace does not hold", async () => {
    const { catalog } = fixture();
    const mine = hostWorkspace({ path: newRoot("mine") });
    const theirs = hostWorkspace({ path: newRoot("theirs") });
    const kept = fileRecord(mine.id, { path: "README.md" });
    const foreign = fileRecord(theirs.id, { path: "README.md" });
    await catalog.create({ entries: [kept], workspace: mine });
    await catalog.create({ entries: [foreign], workspace: theirs });
    const vanished = fileRecord(mine.id, { path: "gone.md" });

    const refusals = [
      change({ deleted: [vanished] }),
      change({ deleted: [foreign] }),
      change({ updated: [{ ...vanished, digest: EDITED_DIGEST }] }),
      change({ updated: [{ ...foreign, digest: EDITED_DIGEST }] }),
      change({ updated: [{ ...foreign, workspaceId: mine.id }] }),
      change({ inserted: [{ ...kept, path: "copy.md" }] }),
      change({ inserted: [fileRecord(theirs.id, { path: "new.md" })] }),
    ];
    for (const refused of refusals) {
      expect(
        await catalog.applyChange({ change: refused, workspaceId: mine.id })
      ).toMatchObject({ kind: "conflict" });
    }

    expect(await catalog.listEntries(mine.id)).toEqual([kept]);
    expect(await catalog.listEntries(theirs.id)).toEqual([foreign]);
  });

  test("reports a change against an absent Workspace", async () => {
    const { catalog } = fixture();
    expect(
      await catalog.applyChange({
        change: change({}),
        workspaceId: newWorkspaceId(),
      })
    ).toEqual({ kind: "workspace-not-found" });
  });

  test("publishes a delete with the row as stored, not as the caller described it", async () => {
    const { catalog, published } = fixture();
    const workspace = hostWorkspace({ path: newRoot("stored") });
    const file = fileRecord(workspace.id, { path: "README.md" });
    await catalog.create({ entries: [file], workspace });
    published.length = 0;

    await catalog.applyChange({
      change: change({ deleted: [{ ...file, digest: EDITED_DIGEST }] }),
      workspaceId: workspace.id,
    });

    expect(published).toEqual([{ action: "delete", entry: file }]);
  });

  test("renames without publishing, and leaves an unchanged name alone", async () => {
    const { catalog, published } = fixture();
    const workspace = hostWorkspace({ path: newRoot("named") });
    await catalog.create({ entries: [], workspace });
    published.length = 0;

    expect(await catalog.rename(workspace.id, "alpha", 9000)).toEqual(
      workspace
    );
    expect(await catalog.rename(workspace.id, "beta", 9000)).toEqual({
      ...workspace,
      name: "beta",
      updatedAt: 9000,
    });
    expect(await catalog.rename(newWorkspaceId(), "x", Date.now())).toBeNull();
    expect(published).toEqual([]);
  });

  test("removes one Workspace with its own entries and publishes their deletes", async () => {
    const { catalog, published } = fixture();
    const first = hostWorkspace({ path: newRoot("alpha") });
    const second = hostWorkspace({ path: newRoot("beta") });
    const firstReadme = fileRecord(first.id, { path: "README.md" });
    const secondReadme = fileRecord(second.id, { path: "README.md" });
    await catalog.create({ entries: [firstReadme], workspace: first });
    await catalog.create({ entries: [secondReadme], workspace: second });
    published.length = 0;

    expect(await catalog.remove(first.id)).toEqual({ kind: "removed" });
    expect(await catalog.getWorkspace(first.id)).toBeNull();
    expect(await catalog.listEntries(first.id)).toEqual([]);
    expect(await catalog.listEntries(second.id)).toEqual([secondReadme]);
    expect(published).toEqual([{ action: "delete", entry: firstReadme }]);
    expect(await catalog.remove(first.id)).toEqual({ kind: "not-found" });
  });

  test("refuses an insert that reuses an entry id", async () => {
    const { catalog } = fixture();
    const workspace = hostWorkspace({ path: newRoot("ids") });
    const file = fileRecord(workspace.id, { path: "a.md" });
    await catalog.create({ entries: [file], workspace });

    expect(
      await catalog.applyChange({
        change: change({
          inserted: [{ ...file, id: newWorkspaceEntryId(), path: "b.md" }],
        }),
        workspaceId: workspace.id,
      })
    ).toEqual({ kind: "committed" });
    expect(
      await catalog.applyChange({
        change: change({ inserted: [{ ...file, path: "c.md" }] }),
        workspaceId: workspace.id,
      })
    ).toMatchObject({ kind: "conflict" });
  });
});

describe("WorkspaceCatalog over a store shared with another catalog", () => {
  function sharedFixture() {
    const store = new MemoryWorkspaceStore();
    const publish = (): undefined => undefined;
    return {
      first: new WorkspaceCatalog(store, publish),
      second: new WorkspaceCatalog(store, publish),
      store,
    };
  }

  test("removes a Workspace whole while another catalog writes to it", async () => {
    const { first, second, store } = sharedFixture();
    const workspace = hostWorkspace({ path: newRoot("shared") });
    await first.create({
      entries: [fileRecord(workspace.id, { path: "a.md" })],
      workspace,
    });
    const paused = pauseAfterFirst(store, "listEntries");

    const removal = first.remove(workspace.id);
    await paused.reached;
    const insert = second.applyChange({
      change: change({
        inserted: [fileRecord(workspace.id, { path: "b.md" })],
      }),
      workspaceId: workspace.id,
    });
    paused.release();

    expect(await removal).toEqual({ kind: "removed" });
    expect(await insert).toEqual({ kind: "workspace-not-found" });
    expect(await store.getWorkspace(workspace.id)).toBeNull();
    expect(await store.listEntries(workspace.id)).toEqual([]);
  });

  test("registers one Workspace per root across catalogs", async () => {
    const { first, second, store } = sharedFixture();
    const root = newRoot("shared");
    const winner = hostWorkspace({ path: root });
    const loser = hostWorkspace({ path: root });
    const paused = pauseAfterFirst(store, "getWorkspace");

    const created = first.create({ entries: [], workspace: winner });
    await paused.reached;
    const duplicate = second.create({ entries: [], workspace: loser });
    paused.release();

    expect(await created).toEqual({ kind: "committed" });
    expect(await duplicate).toEqual({
      existingId: winner.id,
      kind: "workspace-exists",
    });
    expect((await store.listWorkspaces()).items).toEqual([winner]);
  });

  test("checks a change against rows another catalog just wrote", async () => {
    const { first, second, store } = sharedFixture();
    const workspace = hostWorkspace({ path: newRoot("shared") });
    await first.create({ entries: [], workspace });
    const ours = fileRecord(workspace.id, { path: "c.md" });
    const theirs = fileRecord(workspace.id, { path: "c.md" });
    const paused = pauseAfterFirst(store, "listEntries");

    const mine = first.applyChange({
      change: change({ inserted: [ours] }),
      workspaceId: workspace.id,
    });
    await paused.reached;
    const other = second.applyChange({
      change: change({ inserted: [theirs] }),
      workspaceId: workspace.id,
    });
    paused.release();

    expect(await mine).toEqual({ kind: "committed" });
    expect(await other).toMatchObject({ kind: "conflict" });
    expect(await store.listEntries(workspace.id)).toEqual([ours]);
  });
});

function pauseAfterFirst(
  store: WorkspaceStore,
  method: "getWorkspace" | "listEntries"
) {
  type Read = (...args: unknown[]) => Promise<unknown>;
  const reached = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  let armed = true;
  const hold =
    (read: Read): Read =>
    async (...args) => {
      const answer = await read(...args);
      if (armed) {
        armed = false;
        reached.resolve(undefined);
        await release.promise;
      }
      return answer;
    };
  const readOf = (target: WorkspaceStore): Read =>
    (target[method] as Read).bind(target);
  const transaction = store.transaction?.bind(store);
  Object.assign(store, {
    [method]: hold(readOf(store)),
    ...(transaction && {
      transaction: <T>(work: (view: WorkspaceStore) => Promise<T>) =>
        transaction((view) => work({ ...view, [method]: hold(readOf(view)) })),
    }),
  });
  return {
    reached: reached.promise,
    release: () => release.resolve(undefined),
  };
}

describe("WorkspaceCatalog change events", () => {
  function writes() {
    const { catalog, store } = fixture();
    const { intercept } = interceptCommits(store);
    const events = () =>
      intercept.mock.calls.map(([write]) => write.events ?? []);
    return { catalog, events, store };
  }

  test("each write that changes a Workspace carries one event, built from what it puts", async () => {
    const { catalog, events } = writes();
    const workspace = hostWorkspace({ path: newRoot("events") });
    const docs = directoryRecord(workspace.id, "docs");
    const old = directoryRecord(workspace.id, "old");
    const file = fileRecord(workspace.id, { path: "docs/a.md" });
    await catalog.create({ entries: [docs, old, file], workspace });
    const edited = {
      ...file,
      digest: EDITED_DIGEST,
      updatedAt: 3000,
    };
    const added = fileRecord(workspace.id, { path: "docs/b.md" });
    await catalog.applyChange({
      change: change({ deleted: [old], inserted: [added], updated: [edited] }),
      updatedAt: 3000,
      workspaceId: workspace.id,
    });
    await catalog.rename(workspace.id, "renamed", 4000);
    await catalog.remove(workspace.id);

    const [created, entries, renamed, removed] = events();
    expect(created).toEqual([
      {
        at: new Date(workspace.createdAt).toISOString(),
        id: expect.any(String),
        type: "workspace.created",
        workspaceId: workspace.id,
      },
    ]);
    expect(entries).toEqual([
      {
        added: [added.id],
        at: new Date(3000).toISOString(),
        changed: [file.id],
        id: expect.any(String),
        removed: [old.id],
        type: "workspace.entries.changed",
        workspaceId: workspace.id,
      },
    ]);
    expect(renamed).toEqual([
      {
        at: new Date(4000).toISOString(),
        id: expect.any(String),
        type: "workspace.updated",
        workspaceId: workspace.id,
      },
    ]);
    expect(removed).toEqual([
      {
        at: expect.stringMatching(ISO),
        id: expect.any(String),
        type: "workspace.removed",
        workspaceId: workspace.id,
      },
    ]);
    const ids = events()
      .flat()
      .map((event) => event.id);
    expect(new Set(ids).size).toBe(4);
    for (const event of events().flat()) {
      expect(workspaceEventSchema.parse(event)).toEqual(event);
    }
  });

  test("a write that changes neither the name nor any entry carries none", async () => {
    const { catalog, events } = writes();
    const workspace = hostWorkspace({ path: newRoot("quiet") });
    await catalog.create({ entries: [], workspace });
    await catalog.applyChange({
      change: change({}),
      lastReconciledAt: 5000,
      workspaceId: workspace.id,
    });
    await catalog.rename(workspace.id, workspace.name, 6000);

    expect(events()).toEqual([
      [expect.objectContaining({ type: "workspace.created" })],
      [],
    ]);
  });

  test("a refused change carries no event, as it writes nothing", async () => {
    const { catalog, events } = writes();
    const workspace = hostWorkspace({ path: newRoot("refused") });
    await catalog.create({ entries: [], workspace });
    const stranger = directoryRecord(newWorkspaceId(), "elsewhere");

    expect(
      await catalog.applyChange({
        change: change({ deleted: [stranger] }),
        updatedAt: 7000,
        workspaceId: workspace.id,
      })
    ).toMatchObject({ kind: "conflict" });
    expect(await catalog.remove(newWorkspaceId())).toEqual({
      kind: "not-found",
    });
    expect(events()).toHaveLength(1);
  });

  test("stamps entries-changed and removal events with the injected clock", async () => {
    const store = new MemoryWorkspaceStore();
    const { intercept } = interceptCommits(store);
    const ticks = [10_000, 20_000];
    let index = 0;
    const catalog = new WorkspaceCatalog(
      store,
      () => undefined,
      () => {
        const value = ticks[index] ?? 30_000;
        index += 1;
        return value;
      }
    );
    const workspace = hostWorkspace({ path: newRoot("clocked") });
    await catalog.create({ entries: [], workspace });
    intercept.mockClear();

    const added = fileRecord(workspace.id, { path: "note.md" });
    await catalog.applyChange({
      change: change({ inserted: [added] }),
      workspaceId: workspace.id,
    });
    await catalog.remove(workspace.id);

    const committed = intercept.mock.calls.flatMap(
      ([write]) => write.events ?? []
    );
    expect(committed).toEqual([
      expect.objectContaining({
        at: new Date(10_000).toISOString(),
        type: "workspace.entries.changed",
      }),
      expect.objectContaining({
        at: new Date(20_000).toISOString(),
        type: "workspace.removed",
      }),
    ]);
  });
});

function onlyWrite(
  calls: readonly (readonly [WorkspaceStoreWrite, ...unknown[]])[]
) {
  expect(calls).toHaveLength(1);
  return calls[0]?.[0] as WorkspaceStoreWrite;
}

describe("WorkspaceCatalog effective changes", () => {
  async function seeded() {
    const { catalog, published, store } = fixture();
    const { intercept } = interceptCommits(store);
    const workspace = hostWorkspace({ path: newRoot("effect") });
    const kept = fileRecord(workspace.id, { path: "kept.md" });
    const edited = fileRecord(workspace.id, { path: "edited.md" });
    await catalog.create({ entries: [kept, edited], workspace });
    published.length = 0;
    intercept.mockClear();
    return { catalog, edited, intercept, kept, published, store, workspace };
  }

  test("an update to entries as they are stored writes, publishes and emits nothing about them", async () => {
    const { catalog, intercept, kept, published, store, workspace } =
      await seeded();

    expect(
      await catalog.applyChange({
        change: change({ updated: [{ ...kept }] }),
        updatedAt: 9000,
        workspaceId: workspace.id,
      })
    ).toEqual({ kind: "committed" });

    const write = onlyWrite(intercept.mock.calls);
    expect(write.events).toBeUndefined();
    expect(write.putEntries).toEqual([]);
    expect(published).toEqual([]);
    expect((await store.getWorkspace(workspace.id))?.updatedAt).toEqual(
      workspace.updatedAt
    );
  });

  test("a mixed change carries only what it changes", async () => {
    const { catalog, edited, intercept, kept, published, workspace } =
      await seeded();
    const changedFile = { ...edited, bytes: 9, digest: EDITED_DIGEST };
    const added = fileRecord(workspace.id, { path: "added.md" });

    await catalog.applyChange({
      change: change({
        inserted: [added],
        updated: [{ ...kept }, changedFile],
      }),
      updatedAt: 9000,
      workspaceId: workspace.id,
    });

    const write = onlyWrite(intercept.mock.calls);
    expect(write.putEntries).toEqual([changedFile, added]);
    expect(write.events).toEqual([
      expect.objectContaining({
        added: [added.id],
        changed: [edited.id],
        removed: [],
        type: "workspace.entries.changed",
      }),
    ]);
    expect(published.map(({ action, entry }) => [action, entry.id])).toEqual([
      ["change", edited.id],
      ["add", added.id],
    ]);
  });

  test("an entry removed and put back reads as the change it makes: none when as it was", async () => {
    const { catalog, edited, intercept, kept, published, workspace } =
      await seeded();
    const changedFile = { ...edited, bytes: 9, digest: EDITED_DIGEST };

    await catalog.applyChange({
      change: change({
        deleted: [kept, edited],
        inserted: [{ ...kept }, changedFile],
      }),
      updatedAt: 9000,
      workspaceId: workspace.id,
    });

    const write = onlyWrite(intercept.mock.calls);
    expect(write.deleteEntries).toEqual([]);
    expect(write.putEntries).toEqual([changedFile]);
    expect(write.events).toEqual([
      expect.objectContaining({
        added: [],
        changed: [edited.id],
        removed: [],
      }),
    ]);
    expect(published.map(({ action, entry }) => [action, entry.id])).toEqual([
      ["change", edited.id],
    ]);
  });
});

describe("WorkspaceCatalog create over a registered id", () => {
  test("names the incumbent, and writes, publishes and emits nothing", async () => {
    const { catalog, published, store } = fixture();
    const workspace = hostWorkspace({ path: newRoot("incumbent") });
    await catalog.create({ entries: [], workspace });
    published.length = 0;
    const { intercept } = interceptCommits(store);
    const elsewhere = hostWorkspace({
      id: workspace.id,
      name: "elsewhere",
      path: newRoot("elsewhere"),
    });

    expect(
      await catalog.create({
        entries: [directoryRecord(workspace.id, "docs")],
        workspace: elsewhere,
      })
    ).toEqual({ existingId: workspace.id, kind: "workspace-exists" });
    expect(intercept).not.toHaveBeenCalled();
    expect(published).toEqual([]);
    expect(await store.getWorkspace(workspace.id)).toEqual(workspace);
  });
});

describe("WorkspaceCatalog countFiles and listEntriesPage", () => {
  test("countFiles uses countEntries without scanning listEntries when available", async () => {
    const base = new MemoryWorkspaceStore();
    const workspace = hostWorkspace({ path: newRoot("count-direct") });
    await base.commit({
      putEntries: [
        directoryRecord(workspace.id, "docs"),
        fileRecord(workspace.id, { path: "a.md" }),
        fileRecord(workspace.id, { path: "docs/b.md" }),
      ],
      workspace,
    });
    let listed = 0;
    const store: WorkspaceStore = {
      commit: (write) => base.commit(write),
      countEntries: (id, query) => base.countEntries(id, query),
      getEntry: (id, entryId) => base.getEntry(id, entryId),
      getWorkspace: (id) => base.getWorkspace(id),
      listEntries: (id) => {
        listed += 1;
        return base.listEntries(id);
      },
      listEntriesPage: (id, input) => base.listEntriesPage(id, input),
      listWorkspaces: (input) => base.listWorkspaces(input),
    };
    const catalog = new WorkspaceCatalog(store, () => undefined);

    expect(await catalog.countFiles(workspace.id)).toBe(2);
    expect(listed).toBe(0);
    const page = await catalog.listEntriesPage(workspace.id, {
      limit: 1,
      type: "file",
    });
    expect(page.items).toHaveLength(1);
    expect(page.total).toBe(2);
    expect(page.nextCursor).toBe(1);
    expect(listed).toBe(0);
  });

  test("countFiles falls back to listEntriesPage and then listEntries for minimal stores", async () => {
    const base = new MemoryWorkspaceStore();
    const workspace = hostWorkspace({ path: newRoot("count-fallback") });
    await base.commit({
      putEntries: [
        directoryRecord(workspace.id, "docs"),
        fileRecord(workspace.id, { path: "a.md" }),
        fileRecord(workspace.id, { path: "docs/b.md" }),
      ],
      workspace,
    });

    let listedOnPaged = 0;
    const pagedOnly: WorkspaceStore = {
      commit: (write) => base.commit(write),
      getEntry: (id, entryId) => base.getEntry(id, entryId),
      getWorkspace: (id) => base.getWorkspace(id),
      listEntries: (id) => {
        listedOnPaged += 1;
        return base.listEntries(id);
      },
      listEntriesPage: async (id, input) => {
        const page = await base.listEntriesPage(id, input);
        return {
          items: page.items,
          ...(page.nextCursor === undefined
            ? {}
            : { nextCursor: page.nextCursor }),
        };
      },
      listWorkspaces: (input) => base.listWorkspaces(input),
    };
    expect(
      await new WorkspaceCatalog(pagedOnly, () => undefined).countFiles(
        workspace.id
      )
    ).toBe(2);
    expect(listedOnPaged).toBe(0);

    const minimal: WorkspaceStore = {
      commit: (write) => base.commit(write),
      getEntry: (id, entryId) => base.getEntry(id, entryId),
      getWorkspace: (id) => base.getWorkspace(id),
      listEntries: (id) => base.listEntries(id),
      listWorkspaces: (input) => base.listWorkspaces(input),
    };
    const minimalCatalog = new WorkspaceCatalog(minimal, () => undefined);
    expect(await minimalCatalog.countFiles(workspace.id)).toBe(2);
    expect(
      (await minimalCatalog.listEntriesPage(workspace.id, { limit: 1 })).items
    ).toHaveLength(1);
  });
});
