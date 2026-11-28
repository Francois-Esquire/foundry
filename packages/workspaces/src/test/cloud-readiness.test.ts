import {
  type Storage,
  StorageConflictError,
  type StorageSubscription,
} from "@foundry/core/storage";
import {
  casStorageChecks,
  coreStorageChecks,
} from "@foundry/core/testing/storage";
import { sha256Hex } from "@foundry/lib/digest";
import { describe, expect, it, vi } from "vitest";
import { WorkspaceCatalog } from "../catalog";
import { directory } from "../directory";
import {
  InvalidWorkspaceInputError,
  WorkspaceConflictError,
  WorkspaceSourceUnavailableError,
} from "../errors";
import type { WorkspaceFileSystem } from "../file-system";
import { scanDirectory } from "../scanner";
import { type WorkspaceEntryId, workspaceEventSchema } from "../schema";
import type { WorkspaceStore } from "../store";
import { MemoryWorkspaceStore } from "../store/memory";
import { SqliteWorkspaceStore } from "../store/sqlite";
import { fileRecord, hostWorkspace, newRoot } from "../testing/records";
import { Workspaces } from "../workspaces";
import { interceptCommits } from "./helpers/commits";
import { libsqlDatabases } from "./helpers/sqlite";

interface MemoryFsHarness {
  readonly counts: {
    lstat: number;
    readDirectory: number;
    readFile: number;
    realpath: number;
  };
  readonly failNextDirectoryRead: () => void;
  readonly failNextReplacement: () => void;
  readonly fs: WorkspaceFileSystem & Storage;
  readonly setFile: (path: string, content: string | Uint8Array) => void;
}

function createConfinedMemoryFs(
  initial: Record<string, string | Uint8Array>,
  options: {
    readonly confined?: boolean;
    readonly extraDirs?: readonly string[];
    readonly omitRealpath?: boolean;
    readonly readDelayMs?: number;
  } = {}
): MemoryFsHarness {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(["/"]);
  const counts = { lstat: 0, readDirectory: 0, readFile: 0, realpath: 0 };

  const ensureParents = (target: string) => {
    const parts = target.split("/").filter(Boolean);
    let current = "";
    for (let index = 0; index < parts.length - 1; index += 1) {
      current += `/${parts[index]}`;
      dirs.add(current);
    }
  };
  for (const dir of options.extraDirs ?? []) {
    ensureParents(dir);
    dirs.add(dir);
  }
  for (const [path, value] of Object.entries(initial)) {
    ensureParents(path);
    files.set(
      path,
      typeof value === "string"
        ? new TextEncoder().encode(value)
        : new Uint8Array(value)
    );
  }

  let failDirRead = false;
  let failReplace = false;
  const fs: WorkspaceFileSystem & Storage = {
    ...(options.confined === false ? {} : { capabilities: { confined: true } }),
    async createFile(path, bytes) {
      if (files.has(path) || dirs.has(path)) {
        throw Object.assign(new Error("exists"), { code: "EEXIST" });
      }
      files.set(path, new Uint8Array(bytes));
    },
    async lstat(path) {
      counts.lstat += 1;
      if (files.has(path)) {
        return { type: "file" };
      }
      if (dirs.has(path)) {
        return { type: "directory" };
      }
      throw Object.assign(new Error(`missing ${path}`), { code: "ENOENT" });
    },
    async readDirectory(path) {
      counts.readDirectory += 1;
      if (failDirRead) {
        failDirRead = false;
        throw new Error("directory read failed");
      }
      if (!dirs.has(path)) {
        throw Object.assign(new Error(`not a dir ${path}`), {
          code: "ENOTDIR",
        });
      }
      const prefix = path === "/" ? "/" : `${path}/`;
      const seen = new Map<string, "file" | "directory">();
      for (const dir of dirs) {
        if (dir !== path && dir.startsWith(prefix)) {
          const rest = dir.slice(prefix.length);
          if (rest && !rest.includes("/")) {
            seen.set(rest, "directory");
          }
        }
      }
      for (const file of files.keys()) {
        if (file.startsWith(prefix)) {
          const rest = file.slice(prefix.length);
          if (rest && !rest.includes("/")) {
            seen.set(rest, "file");
          }
        }
      }
      return [...seen.entries()].map(([name, type]) => ({ name, type }));
    },
    async readFile(path) {
      counts.readFile += 1;
      if (options.readDelayMs !== undefined) {
        await new Promise((resolve) =>
          setTimeout(resolve, options.readDelayMs)
        );
      }
      const bytes = files.get(path);
      if (bytes === undefined) {
        throw Object.assign(new Error(`missing ${path}`), { code: "ENOENT" });
      }
      return new Uint8Array(bytes);
    },
    ...(options.omitRealpath === true
      ? {}
      : {
          async realpath(path: string) {
            counts.realpath += 1;
            if (files.has(path) || dirs.has(path)) {
              return path;
            }
            throw Object.assign(new Error(`missing ${path}`), {
              code: "ENOENT",
            });
          },
        }),
    async replaceFile(path, bytes, expectedDigest) {
      if (failReplace) {
        failReplace = false;
        throw new Error("replacement failed");
      }
      const current = files.get(path);
      if (current === undefined) {
        throw Object.assign(new Error(`missing ${path}`), { code: "ENOENT" });
      }
      if (expectedDigest !== undefined) {
        const currentDigest = await sha256Hex(current);
        if (currentDigest !== expectedDigest) {
          throw new StorageConflictError({ currentDigest });
        }
      }
      files.set(path, new Uint8Array(bytes));
    },
    separator: "/",
    async writeFile(path, content) {
      ensureParents(path);
      files.set(
        path,
        typeof content === "string"
          ? new TextEncoder().encode(content)
          : new Uint8Array(content)
      );
    },
  };

  return {
    counts,
    failNextDirectoryRead: () => {
      failDirRead = true;
    },
    failNextReplacement: () => {
      failReplace = true;
    },
    fs,
    setFile: (path, content) => {
      ensureParents(path);
      files.set(
        path,
        typeof content === "string"
          ? new TextEncoder().encode(content)
          : new Uint8Array(content)
      );
    },
  };
}

describe("Workspaces cloud-native readiness", () => {
  const databases = libsqlDatabases("memory");

  it("runs coreStorageChecks and casStorageChecks against symlink-free storage with digest-only StorageConflictError", async () => {
    for (const check of [...coreStorageChecks, ...casStorageChecks]) {
      const harness = createConfinedMemoryFs(
        {
          "/root/kept.txt": "original",
          "/root/nested/value.txt": "nested",
        },
        {
          extraDirs: ["/root", "/root/empty", "/root/nested"],
          omitRealpath: true,
        }
      );
      await check.run({
        failNextDirectoryRead: harness.failNextDirectoryRead,
        failNextReplacement: harness.failNextReplacement,
        root: "/root",
        storage: harness.fs,
      });
    }
  });

  it("supports pure listRegistrations, opt-in observe: false, reconcile: false, and Symbol.asyncDispose", async () => {
    const store = new MemoryWorkspaceStore();
    const watchCalls = vi.fn();
    const closedCalls = vi.fn();
    const scanCalls = vi.fn(() => Promise.resolve([]));
    const extension = {
      applies: () => true,
      identify: ({ mem }: { readonly mem: string }) => ({
        name: mem,
        source: { kind: "mem", path: `mem:${mem}`, sourceId: null },
      }),
      name: "mem",
      ref: "mem",
      source: () => ({
        scan: scanCalls,
        watch: (): Promise<StorageSubscription> => {
          watchCalls();
          return Promise.resolve({
            close: () => {
              closedCalls();
              return Promise.resolve();
            },
          });
        },
      }),
    };

    const stateless = new Workspaces({ store }).extend(extension);
    const loaded = await stateless.load({ mem: "one" });
    expect(watchCalls).not.toHaveBeenCalled();
    expect(scanCalls).toHaveBeenCalledTimes(1);

    const regs = await stateless.listRegistrations();
    expect(regs.items.map((row) => row.id)).toEqual([loaded.id]);
    expect(watchCalls).not.toHaveBeenCalled();

    await stateless.load({ mem: "one" }, { reconcile: false });
    expect(scanCalls).toHaveBeenCalledTimes(1);
    expect(watchCalls).not.toHaveBeenCalled();

    await stateless.open(loaded.id, { observe: true });
    expect(watchCalls).toHaveBeenCalledTimes(1);

    await stateless[Symbol.asyncDispose]();
    expect(closedCalls).toHaveBeenCalledTimes(1);

    const reopened = await stateless.open(loaded.id, { observe: true });
    expect(watchCalls).toHaveBeenCalledTimes(2);
    await reopened[Symbol.asyncDispose]();
    expect(closedCalls).toHaveBeenCalledTimes(2);
  });

  it("eliminates full listEntries scans on single-file save and listener-free remove", async () => {
    const inner = new MemoryWorkspaceStore();
    let listEntriesCalls = 0;
    const countedStore: WorkspaceStore = {
      commit: (write) => inner.commit(write),
      countEntries: (id, query) => inner.countEntries(id, query),
      findWorkspaceByPath: (path) => inner.findWorkspaceByPath(path),
      findWorkspaceBySourceId: (sourceId) =>
        inner.findWorkspaceBySourceId(sourceId),
      getEntry: (id, entryId) => inner.getEntry(id, entryId),
      getWorkspace: (id) => inner.getWorkspace(id),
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
    }).extend(directory({ filesystem: fs }));

    const workspace = await workspaces.load({ path: "/ws" });
    const page = await workspace.entriesPage({ limit: 1, type: "file" });
    expect(page.items).toHaveLength(1);
    expect(page.nextCursor).toBe(1);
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
    expect(saved).toMatchObject({ catalog: "current", kind: "saved" });
    expect(listEntriesCalls).toBe(0);

    await workspace.remove();
    expect(listEntriesCalls).toBe(0);
  });

  it("chunks large workspace.entries.changed events to bound payload size", async () => {
    const store = new MemoryWorkspaceStore();
    const { intercept } = interceptCommits(store);

    let seq = 0;
    const catalog = new WorkspaceCatalog(store, () => undefined, {
      clock: () => new Date("2026-10-15T12:00:00.000Z"),
      id: () => {
        seq += 1;
        return `evt-${seq}`;
      },
      maxEntriesPerEvent: 3,
    });
    const workspace = hostWorkspace({ path: newRoot("chunked") });
    await catalog.create({ entries: [], workspace });
    intercept.mockClear();

    const inserted = Array.from({ length: 7 }, (_, index) =>
      fileRecord(workspace.id, { path: `file-${index}.txt` })
    );
    const result = await catalog.applyChange({
      change: { deleted: [], inserted, updated: [] },
      updatedAt: new Date("2026-10-15T12:00:05.000Z"),
      workspaceId: workspace.id,
    });
    expect(result).toEqual({ kind: "committed" });
    const events = intercept.mock.calls[0]?.[0]?.events ?? [];
    expect(events).toHaveLength(3);
    for (const event of events) {
      expect(workspaceEventSchema.parse(event)).toEqual(event);
      if (event.type === "workspace.entries.changed") {
        expect(
          event.added.length + event.changed.length + event.removed.length
        ).toBeLessThanOrEqual(3);
      }
    }
    const allAdded = events.flatMap((event) =>
      event.type === "workspace.entries.changed" ? event.added : []
    );
    expect(allAdded).toEqual(inserted.map((entry) => entry.id));
  });

  it("enforces cross-isolate CAS when store.transaction is absent", async () => {
    const backing = new MemoryWorkspaceStore();
    const nonTransactional: WorkspaceStore = {
      commit: (write) => backing.commit(write),
      findWorkspaceByPath: (path) => backing.findWorkspaceByPath(path),
      findWorkspaceBySourceId: (sourceId) =>
        backing.findWorkspaceBySourceId(sourceId),
      getEntry: (id, entryId) => backing.getEntry(id, entryId),
      getWorkspace: (id) => backing.getWorkspace(id),
      listEntries: (id) => backing.listEntries(id),
      listWorkspaces: (input) => backing.listWorkspaces(input),
    };

    const peer = new WorkspaceCatalog(nonTransactional, () => undefined);
    const workspace = hostWorkspace({ path: newRoot("cas-race") });
    const file = fileRecord(workspace.id, { path: "note.md" });
    await peer.create({ entries: [file], workspace });

    let raced = false;
    const racingStore: WorkspaceStore = {
      ...nonTransactional,
      async commit(write) {
        if (!raced && write.expectedUpdatedAt !== undefined) {
          raced = true;
          await peer.rename(
            workspace.id,
            "concurrent-rename",
            new Date(workspace.updatedAt.getTime() + 1000)
          );
        }
        return nonTransactional.commit(write);
      },
    };
    const racingCatalog = new WorkspaceCatalog(racingStore, () => undefined);
    const outcome = await racingCatalog.applyChange({
      change: {
        deleted: [],
        inserted: [],
        updated: [
          {
            ...file,
            bytes: 99,
            updatedAt: new Date(workspace.updatedAt.getTime() + 2000),
          },
        ],
      },
      updatedAt: new Date(workspace.updatedAt.getTime() + 2000),
      workspaceId: workspace.id,
    });
    expect(outcome).toMatchObject({ kind: "conflict" });
    expect((await backing.getWorkspace(workspace.id))?.name).toBe(
      "concurrent-rename"
    );
  });

  it("omits exact total when SqliteWorkspaceStore exactTotal is false", async () => {
    const store = new SqliteWorkspaceStore({
      database: await databases.open(),
      exactTotal: false,
      scope: "exact-total-off",
    });
    const w1 = hostWorkspace({ createdAt: new Date(1), path: newRoot("w1") });
    const w2 = hostWorkspace({ createdAt: new Date(2), path: newRoot("w2") });
    const f1 = fileRecord(w1.id, { path: "a.md" });
    const f2 = fileRecord(w1.id, { path: "b.md" });
    await store.commit({ putEntries: [f1, f2], workspace: w1 });
    await store.commit({ workspace: w2 });

    const wsPage = await store.listWorkspaces({ limit: 1 });
    expect(wsPage.items).toEqual([w1]);
    expect(wsPage.total).toBeUndefined();
    expect(wsPage.nextCursor).toBe(1);

    const entryPage = await store.listEntriesPage(w1.id, { limit: 1 });
    expect(entryPage.items).toEqual([f1]);
    expect(entryPage.total).toBeUndefined();
    expect(entryPage.nextCursor).toBe(1);
  });

  it("enforces maxFileBytes, maxEntries, maxDepth, concurrency, and AbortSignal during scanning", async () => {
    const harness = createConfinedMemoryFs(
      {
        "/scan/a.txt": "123456",
        "/scan/dir/deep/file.txt": "nested",
      },
      { extraDirs: ["/scan", "/scan/dir", "/scan/dir/deep"] }
    );

    await expect(
      scanDirectory(harness.fs, "/scan", { maxFileBytes: 4 })
    ).rejects.toMatchObject({ issue: "scan-failed" });

    await expect(
      scanDirectory(harness.fs, "/scan", { maxEntries: 2 })
    ).rejects.toMatchObject({ issue: "scan-failed" });

    await expect(
      scanDirectory(harness.fs, "/scan", { maxDepth: 2 })
    ).rejects.toMatchObject({ issue: "scan-failed" });

    const scanned = await scanDirectory(harness.fs, "/scan", {
      concurrency: 2,
      maxDepth: 3,
      maxEntries: 10,
      maxFileBytes: 100,
    });
    expect(scanned.map((entry) => entry.path)).toEqual([
      "a.txt",
      "dir",
      "dir/deep",
      "dir/deep/file.txt",
    ]);

    const controller = new AbortController();
    const abortReason = new Error("cancelled scan");
    controller.abort(abortReason);
    await expect(
      scanDirectory(harness.fs, "/scan", { signal: controller.signal })
    ).rejects.toBe(abortReason);
  });

  it("uses the confined FS fast-path to skip O(depth) realpath/lstat RPCs", async () => {
    const harness = createConfinedMemoryFs(
      {
        "/root/a/b/c/d/file.txt": "deep value",
      },
      { confined: true, extraDirs: ["/root"] }
    );
    const workspaces = new Workspaces({ observe: false }).extend(
      directory({ filesystem: harness.fs })
    );
    const workspace = await workspaces.load({ path: "/root" });
    const [file] = await workspace.files();
    if (!file) {
      throw new Error("expected file");
    }

    harness.counts.lstat = 0;
    harness.counts.realpath = 0;
    harness.counts.readFile = 0;

    const read = await workspace.read(file.id);
    expect(read).toMatchObject({ kind: "text", text: "deep value" });
    expect(harness.counts.realpath).toBe(0);
    expect(harness.counts.lstat).toBe(1);
    expect(harness.counts.readFile).toBe(1);
  });

  it("injects deterministic clock/id and drains async listeners via drain() and waitUntil", async () => {
    let tick = 1_700_000_000_000;
    let seq = 0;
    const tracked: Promise<unknown>[] = [];
    const { fs } = createConfinedMemoryFs(
      { "/det/readme.md": "hi" },
      { extraDirs: ["/det"] }
    );
    const workspaces = new Workspaces({
      clock: () => {
        tick += 1000;
        return new Date(tick);
      },
      id: () => {
        seq += 1;
        return `det-${seq}`;
      },
      observe: false,
      waitUntil: (promise) => {
        tracked.push(promise);
      },
    }).extend(directory({ filesystem: fs }));

    const gate = Promise.withResolvers<void>();
    let finished = false;
    workspaces.on("change", async () => {
      await gate.promise;
      finished = true;
    });

    const workspace = await workspaces.load({ path: "/det" });
    expect(workspace.id).toBe("det-1");
    expect((await workspace.registration()).createdAt).toEqual(
      new Date(1_700_000_001_000)
    );
    expect(tracked.length).toBeGreaterThan(0);
    expect(finished).toBe(false);

    const draining = workspaces.drain();
    gate.resolve();
    await draining;
    expect(finished).toBe(true);
    await workspaces.closeAll();
  });

  it("propagates AbortSignal through Workspaces and Workspace operations", async () => {
    const { fs } = createConfinedMemoryFs(
      { "/abort/a.txt": "hello" },
      { extraDirs: ["/abort"], readDelayMs: 50 }
    );
    const workspaces = new Workspaces({ observe: false }).extend(
      directory({ filesystem: fs })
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
      workspaces.open(workspace.id, { signal: controller.signal })
    ).rejects.toBe(reason);
    await expect(
      workspace.read(file.id, { signal: controller.signal })
    ).rejects.toBe(reason);
    await expect(workspace.refresh({ signal: controller.signal })).rejects.toBe(
      reason
    );
    await expect(
      workspace.save(
        { expectedDigest: file.digest, fileId: file.id, text: "next" },
        { signal: controller.signal }
      )
    ).rejects.toBe(reason);

    expect(await workspace.read(file.id)).toMatchObject({
      kind: "text",
      text: "hello",
    });

    const mid = new AbortController();
    const midReason = new Error("mid-flight");
    const pending = workspace.refresh({ signal: mid.signal });
    setTimeout(() => mid.abort(midReason), 5);
    await expect(pending).rejects.toBe(midReason);

    const missingFs = createConfinedMemoryFs({}, { extraDirs: [] });
    await expect(scanDirectory(missingFs.fs, "/gone")).rejects.toBeInstanceOf(
      WorkspaceSourceUnavailableError
    );
  });

  it("blocks symlink traversal on non-confined storage without realpath and normalizes confined root slashes", async () => {
    const written = new Map<string, Uint8Array>();
    const nonConfinedNoRealpath: WorkspaceFileSystem = {
      async createFile(path, bytes) {
        written.set(path, new Uint8Array(bytes));
      },
      async lstat(path) {
        if (path === "/ws" || path === "/outside" || path === "/outside/sub") {
          return { type: "directory" };
        }
        if (path === "/ws/link") {
          return { type: "symlink" };
        }
        if (path === "/ws/link/sub") {
          return { type: "directory" };
        }
        throw Object.assign(new Error(`missing ${path}`), { code: "ENOENT" });
      },
      async readDirectory(path) {
        if (path === "/ws") {
          return [{ name: "link", type: "symlink" }];
        }
        return [];
      },
      readFile: () => Promise.reject(new Error("unexpected read")),
      readLink: () => Promise.resolve("/outside"),
      replaceFile: () => Promise.reject(new Error("unexpected replace")),
      separator: "/",
    };

    const workspaces = new Workspaces().extend(
      directory({ filesystem: nonConfinedNoRealpath })
    );
    const workspace = await workspaces.load({ path: "/ws" });
    const outcome = await workspace.createFile({
      path: "link/sub/evil.txt",
      text: "escape",
    });
    expect(outcome).toMatchObject({ kind: "failed" });
    if (outcome.kind === "failed") {
      expect(outcome.reason.toLowerCase()).toContain("symlink");
    }
    expect(written.size).toBe(0);

    const confined = createConfinedMemoryFs(
      { "/ws/a.txt": "hello" },
      { confined: true, extraDirs: ["/ws"], omitRealpath: true }
    );
    const confinedRuntime = new Workspaces().extend(
      directory({ filesystem: confined.fs })
    );
    const first = await confinedRuntime.load({ path: "/ws" });
    const second = await confinedRuntime.load({ path: "/ws/" });
    expect(second.id).toBe(first.id);
    expect((await confinedRuntime.listRegistrations()).items).toHaveLength(1);
  });

  it("advances updatedAt strictly across fixed-clock saves and rejects stale scans after concurrent saves", async () => {
    const fixedClock = () => new Date("2026-10-15T12:00:00.000Z");
    const store = new MemoryWorkspaceStore();
    const { fs } = createConfinedMemoryFs(
      { "/ws/note.txt": "v0" },
      { extraDirs: ["/ws"], omitRealpath: true }
    );
    const runtime = new Workspaces({ clock: fixedClock, store }).extend(
      directory({ filesystem: fs })
    );
    const workspace = await runtime.load({ path: "/ws" });
    const [file] = await workspace.files();
    if (!file) {
      throw new Error("expected file");
    }

    const timestamps: number[] = [
      (await workspace.registration()).updatedAt.getTime(),
    ];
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
      timestamps.push((await workspace.registration()).updatedAt.getTime());
    }
    expect(timestamps[1]).toBeGreaterThan(timestamps[0] as number);
    expect(timestamps[2]).toBeGreaterThan(timestamps[1] as number);
    expect(timestamps[3]).toBeGreaterThan(timestamps[2] as number);

    const renamed = await workspace.rename("fixed-clock-rename");
    expect(renamed.updatedAt.getTime()).toBeGreaterThan(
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
    }).extend(directory({ filesystem: raceFs.fs }));
    const readerRuntime = new Workspaces({
      clock: fixedClock,
      store: raceStore,
    }).extend(directory({ filesystem: pausedFs }));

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
    expect(concurrentSave).toMatchObject({ catalog: "current", kind: "saved" });

    resumeScan.resolve();
    await expect(staleRefresh).rejects.toBeInstanceOf(WorkspaceConflictError);

    const stored = await raceStore.getEntry(writer.id, raceFile.id);
    expect(stored).toMatchObject({
      bytes: 3,
      digest: await sha256Hex(new TextEncoder().encode("new")),
      type: "file",
    });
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
    await expect(opening).rejects.toBe(abortReason);

    releaseAttach.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect({ closed, watches }).toEqual({ closed: 0, watches: 0 });

    const observed = await runtime.open(seeded.id, { observe: true });
    expect(watches).toBe(1);
    const scansBefore = scans;
    triggerWatch?.();
    await runtime.drain();
    expect(scans).toBeGreaterThan(scansBefore);

    const wedged = Promise.withResolvers<void>();
    runtime.on("change", () => wedged.promise);
    await runtime.closeAll({ timeoutMs: 25 });
    expect(closed).toBe(1);
    expect(observed.id).toBe(seeded.id);
    wedged.resolve();
  });

  it("packs workspace.entries.changed events within a strict UTF-8 byte budget under 1 MiB", async () => {
    const store = new MemoryWorkspaceStore();
    const { intercept } = interceptCommits(store);
    const catalog = new WorkspaceCatalog(store, () => undefined);
    const workspace = hostWorkspace({ path: newRoot("byte-budget") });
    await catalog.create({ entries: [], workspace });
    intercept.mockClear();

    const inserted = Array.from({ length: 1000 }, (_, index) => {
      const id =
        `${String(index).padStart(4, "0")}-${"x".repeat(1095)}` as WorkspaceEntryId;
      return fileRecord(workspace.id, { id, path: `f-${index}.txt` });
    });
    const result = await catalog.applyChange({
      change: { deleted: [], inserted, updated: [] },
      updatedAt: new Date("2026-10-15T12:00:05.000Z"),
      workspaceId: workspace.id,
    });
    expect(result).toEqual({ kind: "committed" });

    const events = intercept.mock.calls[0]?.[0]?.events ?? [];
    expect(events.length).toBeGreaterThan(1);
    const encoder = new TextEncoder();
    for (const event of events) {
      expect(workspaceEventSchema.parse(event)).toEqual(event);
      expect(encoder.encode(JSON.stringify(event)).byteLength).toBeLessThan(
        1024 * 1024
      );
    }
    const delivered = events.flatMap((event) =>
      event.type === "workspace.entries.changed" ? event.added : []
    );
    expect(delivered).toEqual(inserted.map((entry) => entry.id));

    const tinyBudget = new WorkspaceCatalog(store, () => undefined, {
      maxEventBytes: 64,
    });
    await expect(
      tinyBudget.applyChange({
        change: {
          deleted: [],
          inserted: [fileRecord(workspace.id, { path: "too-big-event.txt" })],
          updated: [],
        },
        workspaceId: workspace.id,
      })
    ).rejects.toBeInstanceOf(InvalidWorkspaceInputError);
  });

  it("enforces maxFileBytes before calling readFile when EntryStats.bytes is reported", async () => {
    const readFile = vi.fn(() => {
      throw new Error("readFile must not be called for oversized file");
    });
    const fs: WorkspaceFileSystem = {
      capabilities: { confined: true },
      async lstat(path) {
        if (path === "/sized") {
          return { type: "directory" };
        }
        return { bytes: 10_000, type: "file" };
      },
      async readDirectory(path) {
        if (path === "/sized") {
          return [{ name: "huge.bin", type: "file" }];
        }
        return [];
      },
      readFile,
      replaceFile: () => Promise.reject(new Error("unused")),
      separator: "/",
    };

    await expect(
      scanDirectory(fs, "/sized", { maxFileBytes: 100 })
    ).rejects.toMatchObject({ issue: "scan-failed" });
    expect(readFile).not.toHaveBeenCalled();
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
      directory({ filesystem: abortingFs })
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
