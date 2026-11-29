import { AsyncLocalStorage } from "node:async_hooks";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Storage,
  StorageApplicationError,
  StorageConflictError,
  type StorageObserver,
  type StorageReader,
  type StorageSubscription,
} from "@foundry/core/storage";
import { sha256Hex } from "@foundry/lib/digest";
import { ReentrantCallError } from "@foundry/lib/turns";
import {
  type CapabilitiesOf,
  InvalidWorkspaceInputError,
  type ObservedFacts,
  polling,
  directory as portableDirectory,
  type SaveFileResult,
  scanDirectory,
  WorkspaceCatalog,
  type WorkspaceCatalogChange,
  type WorkspaceChange,
  WorkspaceConflictError,
  type WorkspaceEntry,
  type WorkspaceEntryId,
  type WorkspaceExtension,
  type WorkspaceFile,
  type WorkspaceFileSystem,
  type WorkspaceId,
  WorkspaceNotFoundError,
  WorkspacePersistenceError,
  type WorkspaceRegistration,
  type WorkspaceSourceAdapter,
  WorkspaceSourceUnavailableError,
  WorkspaceSourceUnsupportedError,
  type WorkspaceStore,
  type WorkspaceStoreWrite,
  Workspaces,
  type WriteOutcome,
} from "@foundry/workspaces";
import { directory, nodeFileSystem } from "@foundry/workspaces/node";
import { nodeObserver } from "@foundry/workspaces/node/watch";
import { workspaceEventSchema } from "@foundry/workspaces/schema";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { makeRoot, type Tree, tempDirectory } from "./helpers/disk";
import {
  directoryEntry,
  fileEntry,
  newRoot,
  registration,
  seed,
} from "./helpers/records";

afterEach(() => {
  vi.useRealTimers();
});

interface Gate {
  readonly entered: ReturnType<typeof Promise.withResolvers<void>>;
  readonly release: ReturnType<typeof Promise.withResolvers<void>>;
}

function gate(): Gate {
  return {
    entered: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  };
}

async function pass(held: Gate | undefined): Promise<void> {
  if (held) {
    held.entered.resolve();
    await held.release.promise;
  }
}

interface HostOptions {
  readonly clock?: () => number;
  readonly filesystem?: WorkspaceFileSystem;
  readonly observe?: boolean;
  readonly observer?: StorageObserver;
  readonly onError?: (error: unknown) => void;
  readonly store?: WorkspaceStore;
}

function host(options: HostOptions = {}) {
  const { filesystem, observer, ...rest } = options;
  return new Workspaces(rest).extend(
    directory({
      ...(filesystem ? { filesystem } : {}),
      ...(observer ? { observer } : {}),
    })
  );
}

async function hosted(tree: Tree, options: HostOptions = {}) {
  const root = await makeRoot(tree);
  const store = options.store ?? new MemoryWorkspaceStore();
  const workspaces = host({ ...options, store });
  const workspace = await workspaces.load({ path: root });
  return {
    before: await workspace.entries(),
    files: await workspace.files(),
    root,
    store,
    workspace,
    workspaces,
  };
}

function delegate(
  inner: WorkspaceStore,
  overrides: Partial<WorkspaceStore> = {}
): WorkspaceStore {
  return {
    commit: (write) => inner.commit(write),
    getEntry: (workspaceId, entryId) => inner.getEntry(workspaceId, entryId),
    getWorkspace: (selector) => inner.getWorkspace(selector),
    listEntries: (workspaceId) => inner.listEntries(workspaceId),
    listWorkspaces: (input) => inner.listWorkspaces(input),
    ...overrides,
  };
}

function fsError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

function failingRead(
  suffix: string,
  code: string,
  base: WorkspaceFileSystem = nodeFileSystem
): WorkspaceFileSystem {
  return {
    ...base,
    readFile: (path) =>
      path.endsWith(suffix)
        ? Promise.reject(fsError(code))
        : base.readFile(path),
  };
}

function idAt(
  entries: readonly WorkspaceEntry[],
  path: string
): string | undefined {
  return entries.find((entry) => entry.path === path)?.id;
}

function filePaths(entries: readonly WorkspaceEntry[]): string[] {
  return entries
    .filter((entry) => entry.type === "file")
    .map((entry) => entry.path);
}

function one<T>(items: readonly T[]): T {
  const [item] = items;
  if (item === undefined) {
    throw new Error("expected an item");
  }
  return item;
}

function digestOf(text: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(text));
}

interface ChangeSource {
  on(event: "change", listener: (change: WorkspaceChange) => void): () => void;
}

function nextChange(
  source: ChangeSource,
  matches: (change: WorkspaceChange) => boolean = () => true
): Promise<WorkspaceChange> {
  const { promise, resolve } = Promise.withResolvers<WorkspaceChange>();
  const stop = source.on("change", (change) => {
    if (matches(change)) {
      stop();
      resolve(change);
    }
  });
  return promise;
}

function recordChanges(source: ChangeSource): WorkspaceChange[] {
  const changes: WorkspaceChange[] = [];
  source.on("change", (change) => {
    changes.push(change);
  });
  return changes;
}

function memory(adapter: () => WorkspaceSourceAdapter = emptySource) {
  return {
    applies: () => true,
    identify: ({ memory: name }: { readonly memory: string }) => ({
      name,
      source: { kind: "memory", path: `memory:${name}`, sourceId: null },
    }),
    name: "memory",
    ref: "memory",
    source: adapter,
  };
}

function emptySource(): WorkspaceSourceAdapter {
  return { scan: () => Promise.resolve([]) };
}

interface MemoryFsHarness {
  readonly counts: {
    lstat: number;
    readDirectory: number;
    readFile: number;
    realpath: number;
  };
  readonly fs: WorkspaceFileSystem & Storage;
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

  return { counts, fs };
}

function lifecycle(
  name: string,
  events: string[],
  hooks: {
    readonly start?: (workspace: {
      readonly id: WorkspaceId;
      close(): Promise<void>;
      remove(): Promise<void>;
    }) => Promise<void> | void;
    readonly stop?: () => void;
  } = {}
) {
  return {
    applies: () => true,
    attach: () => ({
      async start(workspace: {
        readonly id: WorkspaceId;
        close(): Promise<void>;
        remove(): Promise<void>;
      }) {
        events.push(`${name}:start`);
        await hooks.start?.(workspace);
      },
      stop() {
        events.push(`${name}:stop`);
        hooks.stop?.();
      },
    }),
    name,
  };
}

describe("identity across a refresh", () => {
  it("keeps the id and birth of a File through a move only one story explains", async () => {
    const { root, workspace, files } = await hosted({
      "src/notes.md": "unique content",
    });
    await mkdir(join(root, "docs"));
    await rename(join(root, "src/notes.md"), join(root, "docs/notes.txt"));

    const view = await workspace.refresh();
    const moved = one(view.entries.filter((entry) => entry.type === "file"));

    expect(moved).toMatchObject({
      createdAt: one(files).createdAt,
      id: one(files).id,
      mime: "text/plain",
      name: "notes.txt",
      path: "docs/notes.txt",
    });
  });

  it("gives new ids when two Files sharing one fingerprint both move", async () => {
    const { root, workspace, files } = await hosted({
      "a.md": "identical",
      "b.md": "identical",
    });
    await mkdir(join(root, "moved"));
    await rename(join(root, "a.md"), join(root, "moved/a.md"));
    await rename(join(root, "b.md"), join(root, "moved/b.md"));

    const view = await workspace.refresh();

    expect(filePaths(view.entries)).toEqual(["moved/a.md", "moved/b.md"]);
    for (const entry of view.entries) {
      expect(files.map((file) => file.id)).not.toContain(entry.id);
    }
  });

  it("treats a copy, a one-to-many and a many-to-one group as arrivals, not moves", async () => {
    const copied = await hosted({ "a.md": "shared bytes" });
    await writeFile(join(copied.root, "copy.md"), "shared bytes");
    const afterCopy = (await copied.workspace.refresh()).entries;
    expect(idAt(afterCopy, "a.md"), "copy keeps the original").toBe(
      idAt(copied.before, "a.md")
    );
    expect(idAt(afterCopy, "copy.md"), "copy is new").not.toBe(
      idAt(copied.before, "a.md")
    );

    const split = await hosted({ "single.md": "same" });
    await rm(join(split.root, "single.md"));
    await writeFile(join(split.root, "x.md"), "same");
    await writeFile(join(split.root, "y.md"), "same");
    const afterSplit = (await split.workspace.refresh()).entries;
    expect(
      afterSplit.map((entry) => entry.id),
      "one-to-many"
    ).not.toContain(idAt(split.before, "single.md"));

    const merged = await hosted({ "a.md": "same", "b.md": "same" });
    await rm(join(merged.root, "a.md"));
    await rm(join(merged.root, "b.md"));
    await writeFile(join(merged.root, "x.md"), "same");
    const afterMerge = (await merged.workspace.refresh()).entries;
    expect(
      [idAt(merged.before, "a.md"), idAt(merged.before, "b.md")],
      "many-to-one"
    ).not.toContain(idAt(afterMerge, "x.md"));
  });

  it("never hands an empty File's identity to another empty File", async () => {
    const { root, workspace, before } = await hosted({ ".gitkeep": "" });
    await rm(join(root, ".gitkeep"));
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/index.ts"), "");

    const view = await workspace.refresh();

    expect(filePaths(view.entries)).toEqual(["src/index.ts"]);
    expect(idAt(view.entries, "src/index.ts")).not.toBe(
      idAt(before, ".gitkeep")
    );
  });

  it("loses identity when a File is moved and edited in one observation", async () => {
    const { root, workspace, before } = await hosted({
      "src/notes.md": "before",
    });
    await rm(join(root, "src/notes.md"));
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs/notes.md"), "after edit");

    const view = await workspace.refresh();

    expect(idAt(view.entries, "docs/notes.md")).not.toBe(
      idAt(before, "src/notes.md")
    );
  });

  it("lets the path decide when another File's bytes land on it", async () => {
    const { root, workspace, before } = await hosted({
      "a.md": "aaaaa",
      "b.md": "bbbb",
    });
    await writeFile(join(root, "a.md"), "bbbb");
    await rm(join(root, "b.md"));

    const view = await workspace.refresh();

    expect(view.entries).toEqual([
      expect.objectContaining({ bytes: 4, id: idAt(before, "a.md") }),
    ]);
  });

  it("keeps an entry's id while its type changes at the same path", async () => {
    const { root, workspace, before } = await hosted({ entry: "file" });
    const id = idAt(before, "entry");

    await rm(join(root, "entry"));
    await mkdir(join(root, "entry"));
    expect((await workspace.refresh()).entries, "directory").toEqual([
      expect.objectContaining({ id, type: "directory" }),
    ]);

    await rm(join(root, "entry"), { recursive: true });
    await symlink("../missing", join(root, "entry"));
    expect((await workspace.refresh()).entries, "symlink").toEqual([
      expect.objectContaining({ id, target: "../missing", type: "symlink" }),
    ]);

    await rm(join(root, "entry"));
    await writeFile(join(root, "entry"), "file again");
    const [entry] = (await workspace.refresh()).entries;
    expect(entry, "file").toMatchObject({ id, type: "file" });
    expect(entry, "no symlink target carried over").not.toHaveProperty(
      "target"
    );
  });

  it("never matches a move across Workspace ownership", async () => {
    const store = new MemoryWorkspaceStore();
    const left = await hosted({ "twin.md": "identical bytes" }, { store });
    const right = await hosted({ "other.md": "unrelated" }, { store });
    await rm(join(left.root, "twin.md"));
    await writeFile(join(right.root, "twin.md"), "identical bytes");

    const view = await right.workspace.refresh();

    expect(view.entries.map((entry) => entry.id)).not.toContain(
      idAt(left.before, "twin.md")
    );
  });

  it("deletes rows a nested ignore rule added later excludes", async () => {
    const { root, workspace } = await hosted({
      "pkg/keep.ts": "1",
      "pkg/local.json": "{}",
    });
    await writeFile(join(root, "pkg/.gitignore"), "local.json\n");

    expect(filePaths((await workspace.refresh()).entries)).toEqual([
      "pkg/.gitignore",
      "pkg/keep.ts",
    ]);
  });
});

describe("a failing or vanished source", () => {
  it("keeps the prior catalog exactly when a scan fails partway", async () => {
    const { root, store, workspace, before } = await hosted({
      "a.md": "first",
      "b.md": "second",
    });
    await writeFile(join(root, "c.md"), "third");
    const failing = host({ filesystem: failingRead("b.md", "EIO"), store });

    const view = await (await failing.open(workspace.id)).refresh();

    expect(view.source).toEqual({
      kind: "scan-failed",
      reason: "Could not read b.md",
    });
    expect(view.entries).toEqual(before);
    expect(await workspace.entries()).toEqual(before);
  });

  it("reports an unavailable root beside the catalog it still knows, naming no path", async () => {
    const { root, workspace, before } = await hosted({ "README.md": "hi" });
    await rm(root, { recursive: true });

    const view = await workspace.refresh();

    expect(view.source).toMatchObject({ kind: "unavailable" });
    expect(view.entries).toEqual(before);
    expect(JSON.stringify(view)).not.toContain(root);
  });

  it("names a refused root or file unreadable, a replaced root unavailable, and any other break a scan failure", async () => {
    const { root, store, workspace } = await hosted({
      "a.md": "one",
      "b.md": "two",
    });
    const refusingRoot: WorkspaceFileSystem = {
      ...nodeFileSystem,
      lstat: (path) =>
        path === root
          ? Promise.reject(fsError("EACCES"))
          : nodeFileSystem.lstat(path),
    };
    const sourceOver = async (filesystem: WorkspaceFileSystem) =>
      (await (await host({ filesystem, store }).open(workspace.id)).refresh())
        .source.kind;

    expect(await sourceOver(refusingRoot), "root lstat EACCES").toBe(
      "unreadable"
    );
    expect(await sourceOver(failingRead("b.md", "EACCES")), "file EACCES").toBe(
      "unreadable"
    );
    expect(await sourceOver(failingRead("b.md", "EIO")), "file EIO").toBe(
      "scan-failed"
    );

    await rm(root, { recursive: true });
    await writeFile(root, "not a directory");
    expect(await sourceOver(nodeFileSystem), "root became a file").toBe(
      "unavailable"
    );
  });

  it("creates nothing when the first scan fails or a directory cannot be listed", async () => {
    const root = await makeRoot({
      "keep.md": "kept",
      "later.md": "bye",
      "locked/inside.md": "hidden",
    });
    const store = new MemoryWorkspaceStore();
    const unlisted: WorkspaceFileSystem = {
      ...nodeFileSystem,
      readDirectory: (path) =>
        path.endsWith("locked")
          ? Promise.reject(fsError("EACCES"))
          : nodeFileSystem.readDirectory(path),
    };

    await expect(
      host({ filesystem: failingRead("later.md", "EIO"), store }).load({
        path: root,
      }),
      "failed read"
    ).rejects.toBeInstanceOf(WorkspaceSourceUnavailableError);
    await expect(
      host({ filesystem: unlisted, store }).load({ path: root }),
      "unlisted directory"
    ).rejects.toBeInstanceOf(WorkspaceSourceUnavailableError);
    expect((await store.listWorkspaces()).items).toEqual([]);
  });

  it("reports a broken source from a re-add the way a first add does, keeping the rows", async () => {
    const { root, store, workspace, before } = await hosted({
      "README.md": "hi",
    });

    await expect(
      host({ filesystem: failingRead("README.md", "EIO"), store }).load({
        path: root,
      })
    ).rejects.toBeInstanceOf(WorkspaceSourceUnavailableError);
    expect(await store.listEntries(workspace.id)).toEqual(before);
  });

  it("raises a persistence error and keeps the catalog when the catalog refuses the commit", async () => {
    const { root, store, workspace, before } = await hosted({
      "README.md": "first",
    });
    await writeFile(join(root, "second.md"), "more");
    const phantom = fileEntry(workspace.id, { path: "second.md" });
    let reads = 0;
    const racing = delegate(store, {
      listEntries: async (workspaceId) => {
        const rows = await store.listEntries(workspaceId);
        reads += 1;
        return reads === 2 ? [...rows, phantom] : rows;
      },
    });

    const failure = await (await host({ store: racing }).open(workspace.id))
      .refresh()
      .then(
        () => null,
        (error: unknown) => error as Error
      );

    expect(failure).toBeInstanceOf(WorkspacePersistenceError);
    expect(failure?.message).toBe(
      `Could not reconcile Workspace ${workspace.id}`
    );
    expect(String(failure?.cause)).toContain("Duplicate storage path");
    expect(await store.listEntries(workspace.id)).toEqual(before);
  });

  it("serves the stored catalog without reaching for the source at all", async () => {
    const { store, workspace, before } = await hosted({
      "README.md": "first",
      "src/app.ts": "1",
    });
    const reached: string[] = [];
    const refuse = (operation: string) => (path: string) => {
      reached.push(`${operation} ${path}`);
      return Promise.reject(new Error("the source must not be touched"));
    };
    const offline = host({
      filesystem: {
        lstat: refuse("lstat"),
        readDirectory: refuse("readDirectory"),
        readFile: refuse("readFile"),
        readLink: refuse("readLink"),
        realpath: refuse("realpath"),
        replaceFile: refuse("replaceFile"),
        separator: nodeFileSystem.separator,
      },
      store,
    });

    const reopened = await offline.open(workspace.id);

    expect(await reopened.entries()).toEqual(before);
    expect(await reopened.summary()).toEqual(await workspace.summary());
    expect((await offline.list()).items.map((item) => item.id)).toEqual([
      workspace.id,
    ]);
    expect(reached).toEqual([]);
  });
});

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
});

function watchedMemory() {
  let signal: () => void = () => undefined;
  let entries: readonly ObservedFacts[] = [];
  const planned: (() => Promise<readonly ObservedFacts[]>)[] = [];
  const scans: string[] = [];
  const log: string[] = [];
  const errors: unknown[] = [];
  let onScan: () => void = () => undefined;
  let onClose: () => void = () => undefined;
  const workspaces = new Workspaces({
    observe: true,
    onError: (error) => {
      errors.push(error);
    },
  }).extend(
    memory(() => ({
      scan() {
        scans.push("scan");
        onScan();
        return planned.shift()?.() ?? Promise.resolve(entries);
      },
      watch(changed: () => void): Promise<StorageSubscription> {
        signal = changed;
        log.push("subscribed");
        return Promise.resolve({
          close: () => {
            log.push("unsubscribed");
            onClose();
            return Promise.resolve();
          },
        });
      },
    }))
  );
  return {
    errors,
    hold() {
      const started = Promise.withResolvers<void>();
      const result = Promise.withResolvers<readonly ObservedFacts[]>();
      planned.push(() => {
        started.resolve();
        return result.promise;
      });
      return { result, started: started.promise };
    },
    load: () => workspaces.load({ memory: "watched" }),
    log,
    plan(scan: () => Promise<readonly ObservedFacts[]>) {
      planned.push(scan);
    },
    scans,
    set: (next: readonly ObservedFacts[]) => {
      entries = next;
    },
    setOnClose(callback: () => void) {
      onClose = callback;
    },
    setOnScan(callback: () => void) {
      onScan = callback;
    },
    signal: () => {
      signal();
    },
    workspaces,
  };
}

function directoryFacts(path: string): ObservedFacts {
  return { name: path, path, type: "directory" };
}

describe("observation", () => {
  it("coalesces a burst of signals into one scan and stops at close", async () => {
    vi.useFakeTimers();
    const watched = watchedMemory();
    const workspace = await watched.load();
    const changes = recordChanges(watched.workspaces);
    watched.scans.length = 0;

    watched.set([directoryFacts("empty")]);
    const added = nextChange(watched.workspaces);
    watched.signal();
    watched.signal();
    watched.signal();
    await vi.advanceTimersByTimeAsync(50);
    await added;
    expect(watched.scans, "one scan for the burst").toEqual(["scan"]);

    watched.signal();
    await vi.advanceTimersByTimeAsync(50);
    await workspace.refresh();
    expect(watched.scans, "watcher pass and barrier").toEqual([
      "scan",
      "scan",
      "scan",
    ]);
    expect(
      changes.map((change) => [change.action, change.entry.path]),
      "only the difference is published"
    ).toEqual([["add", "empty"]]);

    watched.signal();
    await watched.workspaces.closeAll();
    watched.signal();
    await vi.advanceTimersByTimeAsync(100);
    await workspace.refresh();
    expect(watched.scans, "nothing scans after close").toEqual([
      "scan",
      "scan",
      "scan",
      "scan",
    ]);
    expect(watched.log).toEqual(["subscribed", "unsubscribed"]);
  });

  it("rescans when a signal arrives during an external refresh", async () => {
    vi.useFakeTimers();
    const watched = watchedMemory();
    const workspace = await watched.load();
    const held = watched.hold();

    const refreshing = workspace.refresh();
    await held.started;
    watched.set([directoryFacts("late")]);
    const late = nextChange(watched.workspaces);
    watched.signal();
    await vi.advanceTimersByTimeAsync(50);
    held.result.resolve([]);
    await refreshing;
    await late;

    expect(await workspace.entries()).toEqual([
      expect.objectContaining({ path: "late" }),
    ]);
    await watched.workspaces.closeAll();
  });

  it("answers a refresh queued behind an older watcher scan from the current source", async () => {
    vi.useFakeTimers();
    const watched = watchedMemory();
    const workspace = await watched.load();
    const held = watched.hold();

    watched.signal();
    await vi.advanceTimersByTimeAsync(50);
    await held.started;
    watched.set([directoryFacts("late")]);
    const refreshing = workspace.refresh();
    held.result.resolve([]);

    expect((await refreshing).entries).toEqual([
      expect.objectContaining({ path: "late" }),
    ]);
    await watched.workspaces.closeAll();
  });

  it("keeps a signal that lands during its own scan and drains the last scan before close resolves", async () => {
    vi.useFakeTimers();
    const watched = watchedMemory();
    const workspace = await watched.load();
    const first = watched.hold();

    watched.signal();
    await vi.advanceTimersByTimeAsync(50);
    await first.started;
    watched.set([directoryFacts("socket")]);
    const socket = nextChange(watched.workspaces);
    watched.signal();
    first.result.resolve([]);
    await vi.advanceTimersByTimeAsync(50);
    await socket;
    expect(await workspace.entries(), "pending signal drained").toEqual([
      expect.objectContaining({ path: "socket" }),
    ]);

    const last = watched.hold();
    watched.signal();
    await vi.advanceTimersByTimeAsync(50);
    await last.started;
    watched.setOnClose(() => {
      last.result.resolve([directoryFacts("final")]);
    });
    watched.workspaces.on("change", (change) => {
      watched.log.push(`${change.action} ${change.entry.path}`);
    });
    await watched.workspaces.close(workspace.id);
    watched.log.push("closed");

    expect(watched.log).toEqual([
      "subscribed",
      "unsubscribed",
      "delete socket",
      "add final",
      "closed",
    ]);
  });

  it("reports a failed watcher scan and recovers on the next signal", async () => {
    vi.useFakeTimers();
    const watched = watchedMemory();
    watched.plan(() => Promise.resolve([]));
    watched.plan(() => Promise.reject(new Error("offline")));
    const workspace = await watched.load();
    expect(watched.errors, "initial watcher scan failed").toEqual([
      new Error("offline"),
    ]);

    watched.set([directoryFacts("back")]);
    const recovered = nextChange(watched.workspaces);
    watched.signal();
    await vi.advanceTimersByTimeAsync(50);
    await recovered;

    expect(await workspace.entries()).toEqual([
      expect.objectContaining({ path: "back" }),
    ]);
    await watched.workspaces.closeAll();
  });

  it("opens and closes while every scan receives another signal", async () => {
    vi.useFakeTimers();
    const watched = watchedMemory();
    watched.setOnScan(() => {
      watched.signal();
    });
    const workspace = await watched.load();
    watched.scans.length = 0;

    await vi.advanceTimersByTimeAsync(50);
    await workspace.refresh();
    expect(watched.scans, "watcher pass and barrier").toEqual(["scan", "scan"]);

    await watched.workspaces.closeAll();
    const closed = [...watched.scans];
    await vi.advanceTimersByTimeAsync(200);
    await workspace.refresh();
    expect(watched.scans, "stopped").toEqual([...closed, "scan"]);
  });

  it("stops polling at close and refuses an interval that is not positive and finite", async () => {
    vi.useFakeTimers();
    const ticks: string[] = [];
    const subscription = await polling(100).watch(
      "/root",
      () => {
        ticks.push("tick");
      },
      () => undefined
    );
    await vi.advanceTimersByTimeAsync(200);
    await subscription.close();
    await vi.advanceTimersByTimeAsync(200);

    expect(ticks).toEqual(["tick", "tick"]);
    for (const interval of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => polling(interval), String(interval)).toThrow(
        "Polling interval must be positive"
      );
    }
  });

  it("falls back to polling when the node watcher cannot start on its root", async () => {
    vi.useFakeTimers();
    const root = await makeRoot({});
    const ticks: string[] = [];
    const failures: unknown[] = [];

    const subscription = await nodeObserver.watch(
      join(root, "missing"),
      () => {
        ticks.push("tick");
      },
      (error) => {
        failures.push(error);
      }
    );
    await vi.advanceTimersByTimeAsync(1000);
    await subscription.close();
    await vi.advanceTimersByTimeAsync(2000);

    expect(failures).toMatchObject([{ code: "ENOENT" }]);
    expect(ticks).toEqual(["tick"]);
  });

  it("does not publish a save again from the watcher pass that follows it", async () => {
    vi.useFakeTimers();
    let signal: () => void = () => undefined;
    const observer: StorageObserver = {
      watch(_root, changed) {
        signal = changed;
        return Promise.resolve({ close: () => Promise.resolve() });
      },
    };
    const { workspace, workspaces, files } = await hosted(
      { "a.txt": "external" },
      { observe: true, observer }
    );
    const changes = recordChanges(workspaces);

    await workspace.save({
      expectedDigest: one(files).digest,
      fileId: one(files).id,
      text: "saved",
    });
    signal();
    await vi.advanceTimersByTimeAsync(50);
    await workspace.refresh();

    expect(changes.map((change) => change.action)).toEqual(["change"]);
    await workspaces.closeAll();
  });
});

const DECOMPOSED = `cafe${String.fromCodePoint(0x03_01)}.md`;
const COMPOSED = DECOMPOSED.normalize("NFC");

describe("roots, symlinks and names", () => {
  it("resolves a symlinked spelling of a root to the Workspace already registered", async () => {
    const root = await makeRoot({ "README.md": "hi" });
    const alias = join(await tempDirectory("alias"), "alias");
    await symlink(root, alias, "dir");
    const workspaces = host();

    const first = await workspaces.load({ path: root });

    expect((await workspaces.load({ path: alias })).id).toBe(first.id);
    expect((await workspaces.list()).items).toHaveLength(1);
  });

  it("refuses a selected root that is a file or does not resolve, echoing no path", async () => {
    const root = await makeRoot({ "README.md": "hi" });
    const workspaces = host();

    for (const selected of [join(root, "README.md"), join(root, "absent")]) {
      const failure = await workspaces.load({ path: selected }).then(
        () => null,
        (error: unknown) => error as Error
      );
      expect(failure, selected).toBeInstanceOf(InvalidWorkspaceInputError);
      expect(failure?.message, selected).not.toContain(root);
    }
  });

  it("refuses to read through a symlink that replaced a File or its parent", async () => {
    const { root, workspace, files } = await hosted({
      "pkg/notes.md": "inside",
      "README.md": "first",
    });
    const outside = await makeRoot({
      "pkg/notes.md": "classified",
      "secret.txt": "classified",
    });
    const notes = files.find((file) => file.path === "pkg/notes.md");
    const readme = files.find((file) => file.path === "README.md");
    if (!(notes && readme)) {
      throw new Error("expected both Files");
    }

    await rm(join(root, "README.md"));
    await symlink(join(outside, "secret.txt"), join(root, "README.md"));
    await rm(join(root, "pkg"), { recursive: true });
    await symlink(join(outside, "pkg"), join(root, "pkg"), "dir");

    const final = await workspace.read(readme.id);
    const parent = await workspace.read(notes.id);
    expect(final.kind, "final component").toBe("unreadable");
    expect(parent.kind, "parent directory").toBe("unreadable");
    expect(JSON.stringify([final, parent])).not.toContain(outside);
  });

  it("refuses to save through a final symlink or an ancestor that escapes the root", async () => {
    const { root, workspace, files } = await hosted({
      "dir/inner.md": "inside",
      "linked.md": "original",
      "target.md": "safe",
    });
    const outside = await makeRoot({ "inner.md": "outside truth" });
    const linked = files.find((file) => file.path === "linked.md");
    const inner = files.find((file) => file.path === "dir/inner.md");
    if (!(linked && inner)) {
      throw new Error("expected both Files");
    }
    await unlink(join(root, "linked.md"));
    await symlink(join(root, "target.md"), join(root, "linked.md"));
    await rm(join(root, "dir"), { recursive: true });
    await symlink(outside, join(root, "dir"));

    expect(
      await workspace.save({
        expectedDigest: await digestOf("original"),
        fileId: linked.id,
        text: "through the link",
      }),
      "final symlink"
    ).toMatchObject({ kind: "stale" });
    expect(
      await workspace.save({
        expectedDigest: await digestOf("inside"),
        fileId: inner.id,
        text: "escape attempt",
      }),
      "escaping ancestor"
    ).toMatchObject({ kind: "failed" });
    expect(await readFile(join(root, "target.md"), "utf8")).toBe("safe");
    expect(await readFile(join(outside, "inner.md"), "utf8")).toBe(
      "outside truth"
    );
  });

  it("refuses to create under a missing parent, an escaping path or a symlinked parent, and never overwrites", async () => {
    const { root, workspace } = await hosted({ "existing.txt": "keep" });
    const outside = await makeRoot({});
    await symlink(outside, join(root, "link"));

    for (const path of [
      "missing/new.txt",
      "../outside.txt",
      "link/new.txt",
      "existing.txt",
    ]) {
      expect(
        await workspace.createFile({ path, text: "no" }),
        path
      ).toMatchObject({ kind: "failed" });
    }
    expect(await readdir(outside)).toEqual([]);
    expect(await readFile(join(root, "existing.txt"), "utf8")).toBe("keep");
  });

  it("catalogs a decomposed name composed and reads it back from the source", async () => {
    const { workspace, files } = await hosted({ [DECOMPOSED]: "beans" });
    const file = one(files);

    expect(file).toMatchObject({ name: COMPOSED, path: COMPOSED });
    expect(await workspace.read(file.id)).toMatchObject({
      digest: await digestOf("beans"),
      kind: "text",
      text: "beans",
    });
  });

  it("finds a stored composed path on a source that keeps names byte-for-byte", async () => {
    const root = `/byte-exact-${crypto.randomUUID()}`;
    const onDisk = join(root, DECOMPOSED);
    const store = new MemoryWorkspaceStore();
    const record = registration({ path: root });
    const file = fileEntry(record.id, { path: COMPOSED });
    await seed(store, record, [file]);
    const missing = () => Promise.reject(fsError("ENOENT"));
    const byteExact: WorkspaceFileSystem = {
      lstat: (path) => {
        if (path === root) {
          return Promise.resolve({ type: "directory" });
        }
        return path === onDisk ? Promise.resolve({ type: "file" }) : missing();
      },
      readDirectory: (path) =>
        path === root
          ? Promise.resolve([{ name: DECOMPOSED, type: "file" }])
          : missing(),
      readFile: (path) =>
        path === onDisk
          ? Promise.resolve(new TextEncoder().encode("beans"))
          : missing(),
      readLink: missing,
      realpath: (path) =>
        path === root || path === onDisk ? Promise.resolve(path) : missing(),
      replaceFile: () => Promise.reject(new Error("a read never writes")),
      separator: "/",
    };

    const workspace = await host({ filesystem: byteExact, store }).open(
      record.id
    );

    expect(await workspace.read(file.id)).toMatchObject({
      kind: "text",
      text: "beans",
    });
  });

  it("reads a stored path that opens directly without listing any directory", async () => {
    const { store, workspace, files } = await hosted({
      "docs/guide.md": "plain",
    });
    const listed: string[] = [];
    const watching: WorkspaceFileSystem = {
      ...nodeFileSystem,
      readDirectory(path) {
        listed.push(path);
        return nodeFileSystem.readDirectory(path);
      },
    };
    const reader = await host({ filesystem: watching, store }).open(
      workspace.id
    );

    expect(await reader.read(one(files).id)).toMatchObject({ kind: "text" });
    expect(listed).toEqual([]);
  });

  it("tells a vanished root apart from one missing File, naming no path", async () => {
    const { root, workspace, files } = await hosted({
      "other.md": "second",
      "README.md": "first",
    });
    const [readme, other] = files;
    if (!(readme && other)) {
      throw new Error("expected two Files");
    }

    await rm(join(root, "other.md"));
    const missingFile = await workspace.read(other.id);
    await rm(root, { recursive: true });
    const unavailable = await workspace.read(readme.id);

    expect(missingFile).toMatchObject({ kind: "stale" });
    expect(unavailable).toMatchObject({ kind: "unavailable" });
    expect(JSON.stringify(unavailable)).not.toContain(root);
  });

  it("reads bytes that are not UTF-8 as binary, with or without a NUL", async () => {
    const { workspace, files } = await hosted({
      "blob.bin": new Uint8Array([0xff, 0xfe, 0x00, 1]),
      "broken.txt": new Uint8Array([0xc3, 0x28]),
    });
    const byPath = (path: string) =>
      one(files.filter((file) => file.path === path)).id;

    expect(await workspace.read(byPath("broken.txt")), "no NUL").toEqual({
      bytes: 2,
      digest: await sha256Hex(new Uint8Array([0xc3, 0x28])),
      kind: "binary",
      mime: "text/plain",
      type: "file",
    });
    expect(await workspace.read(byPath("blob.bin")), "with NUL").toEqual({
      bytes: 4,
      digest: await sha256Hex(new Uint8Array([0xff, 0xfe, 0x00, 1])),
      kind: "binary",
      mime: null,
      type: "file",
    });
  });

  it("uses the confined FS fast-path to skip O(depth) realpath/lstat RPCs", async () => {
    const harness = createConfinedMemoryFs(
      {
        "/root/a/b/c/d/file.txt": "deep value",
      },
      { confined: true, extraDirs: ["/root"] }
    );
    const workspaces = new Workspaces({ observe: false }).extend(
      portableDirectory({ filesystem: harness.fs })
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
    expect(read, "deep read").toMatchObject({
      kind: "text",
      text: "deep value",
    });
    expect(harness.counts.realpath, "no realpath RPCs").toBe(0);
    expect(harness.counts.lstat, "single lstat RPC").toBe(1);
    expect(harness.counts.readFile, "single readFile RPC").toBe(1);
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
      portableDirectory({ filesystem: nonConfinedNoRealpath })
    );
    const workspace = await workspaces.load({ path: "/ws" });
    const outcome = await workspace.createFile({
      path: "link/sub/evil.txt",
      text: "escape",
    });
    expect(outcome, "symlink traversal refused").toMatchObject({
      kind: "failed",
    });
    if (outcome.kind === "failed") {
      expect(outcome.reason.toLowerCase()).toContain("symlink");
    }
    expect(written.size, "nothing written").toBe(0);

    const confined = createConfinedMemoryFs(
      { "/ws/a.txt": "hello" },
      { confined: true, extraDirs: ["/ws"], omitRealpath: true }
    );
    const confinedRuntime = new Workspaces().extend(
      portableDirectory({ filesystem: confined.fs })
    );
    const first = await confinedRuntime.load({ path: "/ws" });
    const second = await confinedRuntime.load({ path: "/ws/" });
    expect(second.id, "trailing slash normalized").toBe(first.id);
    expect(
      (await confinedRuntime.listRegistrations()).items,
      "single registration"
    ).toHaveLength(1);
  });
});

describe("scanning", () => {
  it("catalogs special entries without opening them and keeps a symlink target verbatim", async () => {
    const opened: string[] = [];
    const filesystem: StorageReader = {
      lstat: () => Promise.resolve({ type: "directory" }),
      readDirectory: () =>
        Promise.resolve([
          { name: "socket", type: "socket" },
          { name: "device", type: "device" },
          { name: "pipe", type: "pipe" },
          { name: "link", type: "symlink" },
          { name: "unsupported", type: "unknown" },
        ]),
      readFile: (path) => {
        opened.push(path);
        return Promise.reject(new Error("special entries are never opened"));
      },
      readLink: () => Promise.resolve("../missing\n"),
      realpath: (path) => Promise.resolve(path),
      separator: "/",
    };

    expect(await scanDirectory(filesystem, "/root")).toEqual([
      { name: "device", path: "device", type: "device" },
      { name: "link", path: "link", target: "../missing\n", type: "symlink" },
      { name: "pipe", path: "pipe", type: "pipe" },
      { name: "socket", path: "socket", type: "socket" },
    ]);
    expect(opened).toEqual([]);
  });

  it("never reads through a file or directory symlink", async () => {
    const root = await makeRoot({ "README.md": "hi" });
    const outside = await makeRoot({ "secret.txt": "classified" });
    await symlink(outside, join(root, "escape"), "dir");
    await symlink(join(outside, "secret.txt"), join(root, "leak.txt"));
    const read: string[] = [];
    const watching: WorkspaceFileSystem = {
      ...nodeFileSystem,
      readFile(path) {
        read.push(path);
        return nodeFileSystem.readFile(path);
      },
    };

    expect(
      (await scanDirectory(watching, root)).map((facts) => [
        facts.path,
        facts.type,
      ])
    ).toEqual([
      ["README.md", "file"],
      ["escape", "symlink"],
      ["leak.txt", "symlink"],
    ]);
    expect(read).toEqual([join(root, "README.md")]);
  });

  it("stats only the root and takes each digest from the one read of its bytes", async () => {
    const root = await makeRoot({ "README.md": "hello", "src/app.ts": "1" });
    const statted: string[] = [];
    const watching: WorkspaceFileSystem = {
      ...nodeFileSystem,
      lstat(path) {
        statted.push(path);
        return nodeFileSystem.lstat(path);
      },
    };

    const [readme] = await scanDirectory(watching, root);

    expect(readme).toMatchObject({ bytes: 5, digest: await digestOf("hello") });
    expect(statted).toEqual([root]);
  });

  it("refuses a listing whose names normalize onto one path", async () => {
    const colliding: StorageReader = {
      lstat: () => Promise.resolve({ type: "directory" }),
      readDirectory: () =>
        Promise.resolve([
          { name: COMPOSED, type: "file" },
          { name: DECOMPOSED, type: "file" },
        ]),
      readFile: () => Promise.resolve(new TextEncoder().encode("x")),
      readLink: () => Promise.reject(new Error("not a link")),
      realpath: (path) => Promise.resolve(path),
      separator: "/",
    };

    await expect(scanDirectory(colliding, "/root")).rejects.toBeInstanceOf(
      WorkspaceSourceUnavailableError
    );
  });

  it("scopes nested ignore rules to their own directory, anchors, negations and the baseline set", async () => {
    const scanned = async (tree: Tree) =>
      (await scanDirectory(nodeFileSystem, await makeRoot(tree))).map(
        (facts) => facts.path
      );

    expect(
      await scanned({
        ".DS_Store": "junk",
        ".git/HEAD": "ref",
        "node_modules/left-pad/index.js": "1",
        "README.md": "hi",
      }),
      "baseline"
    ).toEqual(["README.md"]);
    expect(
      await scanned({
        ".gitignore": "*.log\n",
        "pkg/.gitignore": "!keep.log\n",
        "pkg/keep.log": "wanted",
        "pkg/other.log": "noise",
        "root.log": "noise",
      }),
      "nested negation"
    ).toEqual([".gitignore", "pkg", "pkg/.gitignore", "pkg/keep.log"]);
    expect(
      await scanned({
        "pkg/.gitignore": "/local.json\n",
        "pkg/local.json": "{}",
        "pkg/sub/local.json": "{}",
      }),
      "leading slash anchors to the declaring directory"
    ).toEqual(["pkg", "pkg/.gitignore", "pkg/sub", "pkg/sub/local.json"]);
    expect(
      await scanned({
        "left/.gitignore": "secret.txt\n",
        "left/secret.txt": "x",
        "right/secret.txt": "x",
      }),
      "no leak into a sibling"
    ).toEqual(["left", "left/.gitignore", "right", "right/secret.txt"]);
  });

  it("sorts candidates by code unit so a directory and its dotted sibling interleave", async () => {
    const root = await makeRoot({
      "a/a.txt": "4",
      "a/z.txt": "3",
      "src.md": "2",
      "src/app.ts": "1",
    });

    expect(
      (await scanDirectory(nodeFileSystem, root)).map((facts) => facts.path)
    ).toEqual(["a", "a/a.txt", "a/z.txt", "src", "src.md", "src/app.ts"]);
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
      scanDirectory(harness.fs, "/scan", { maxFileBytes: 4 }),
      "maxFileBytes"
    ).rejects.toMatchObject({ issue: "scan-failed" });

    await expect(
      scanDirectory(harness.fs, "/scan", { maxEntries: 2 }),
      "maxEntries"
    ).rejects.toMatchObject({ issue: "scan-failed" });

    await expect(
      scanDirectory(harness.fs, "/scan", { maxDepth: 2 }),
      "maxDepth"
    ).rejects.toMatchObject({ issue: "scan-failed" });

    const scanned = await scanDirectory(harness.fs, "/scan", {
      concurrency: 2,
      maxDepth: 3,
      maxEntries: 10,
      maxFileBytes: 100,
    });
    expect(
      scanned.map((entry) => entry.path),
      "within limits"
    ).toEqual(["a.txt", "dir", "dir/deep", "dir/deep/file.txt"]);

    const controller = new AbortController();
    const abortReason = new Error("cancelled scan");
    controller.abort(abortReason);
    await expect(
      scanDirectory(harness.fs, "/scan", { signal: controller.signal }),
      "aborted scan"
    ).rejects.toBe(abortReason);
  });

  it("enforces maxFileBytes before calling readFile when EntryStats.bytes is reported", async () => {
    const readFileSpy = vi.fn(() => {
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
      readFile: readFileSpy,
      replaceFile: () => Promise.reject(new Error("unused")),
      separator: "/",
    };

    await expect(
      scanDirectory(fs, "/sized", { maxFileBytes: 100 })
    ).rejects.toMatchObject({ issue: "scan-failed" });
    expect(readFileSpy).not.toHaveBeenCalled();
  });
});

function recordingReplace(base: WorkspaceFileSystem = nodeFileSystem) {
  const replaced: string[] = [];
  const filesystem: WorkspaceFileSystem = {
    ...base,
    replaceFile: (path, bytes) => {
      replaced.push(path);
      return base.replaceFile(path, bytes);
    },
  };
  return { filesystem, replaced };
}

describe("saving and creating against the source", () => {
  it("fails a save whose conflict-check read or replacement fails, naming only the relative path", async () => {
    const { root, store, workspace, files } = await hosted({
      "a.txt": "original",
    });
    const file = one(files);
    const saveOver = async (filesystem: WorkspaceFileSystem) =>
      (await host({ filesystem, store }).open(workspace.id)).save({
        expectedDigest: await digestOf("original"),
        fileId: file.id,
        text: "draft",
      });

    expect(
      await saveOver(failingRead("a.txt", "EACCES")),
      "read refused"
    ).toEqual({ kind: "failed", reason: "Could not read a.txt (EACCES)" });
    expect(
      await saveOver({
        ...nodeFileSystem,
        replaceFile: () => Promise.reject(fsError("EIO")),
      }),
      "replace failed"
    ).toEqual({ kind: "failed", reason: "Could not save a.txt (EIO)" });
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("original");
  });

  it("puts no absolute path in a conflict or a stale outcome", async () => {
    const { root, workspace, files } = await hosted({ "a.txt": "original" });
    const file = one(files);
    const save = async () =>
      workspace.save({
        expectedDigest: await digestOf("original"),
        fileId: file.id,
        text: "draft",
      });
    const results: SaveFileResult[] = [];

    await writeFile(join(root, "a.txt"), "changed");
    results.push(await save());
    await unlink(join(root, "a.txt"));
    results.push(await save());

    expect(results.map((result) => result.kind)).toEqual(["conflict", "stale"]);
    expect(JSON.stringify(results)).not.toContain(root);
    expect(JSON.stringify(results)).not.toContain(tmpdir());
  });

  it("refuses to save over bytes that became binary or a File that became a directory", async () => {
    const { root, workspace, files } = await hosted({
      "doc.md": "text",
      "swap.md": "text",
    });
    const idOf = (path: string) =>
      one(files.filter((file) => file.path === path)).id;
    await writeFile(join(root, "doc.md"), new Uint8Array([0xff, 0x00, 0x01]));
    await unlink(join(root, "swap.md"));
    await mkdir(join(root, "swap.md"));

    for (const path of ["doc.md", "swap.md"]) {
      expect(
        await workspace.save({
          expectedDigest: await digestOf("text"),
          fileId: idOf(path),
          text: "draft",
        }),
        path
      ).toMatchObject({ kind: "stale" });
    }
    expect(new Uint8Array(await readFile(join(root, "doc.md")))).toEqual(
      new Uint8Array([0xff, 0x00, 0x01])
    );
    expect((await lstat(join(root, "swap.md"))).isDirectory()).toBe(true);
  });

  it("refuses a draft that cannot round-trip as UTF-8 text", async () => {
    const { root, workspace, files } = await hosted({ "a.txt": "clean" });

    expect(
      await workspace.save({
        expectedDigest: await digestOf("clean"),
        fileId: one(files).id,
        text: ["nul", "inside"].join(String.fromCodePoint(0)),
      })
    ).toMatchObject({ kind: "failed" });
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("clean");
  });

  it("names no absolute path when a read is refused", async () => {
    const { root, store, workspace, files } = await hosted({
      "README.md": "first",
    });
    const refusing: WorkspaceFileSystem = {
      ...nodeFileSystem,
      readFile: (path) =>
        Promise.reject(
          fsError("EACCES", `EACCES: permission denied, open '${path}'`)
        ),
    };

    const result = await (
      await host({ filesystem: refusing, store }).open(workspace.id)
    ).read(one(files).id);

    expect(result).toEqual({
      kind: "unreadable",
      reason: "Could not read README.md (EACCES)",
    });
    expect(JSON.stringify(result)).not.toContain(root);
  });

  it("returns saved and refresh-required when the catalog commit throws, then a refresh catches up", async () => {
    const root = await makeRoot({ "README.md": "first" });
    const inner = new MemoryWorkspaceStore();
    const armed: string[] = [];
    const store = delegate(inner, {
      commit: (write) =>
        armed.includes("commit")
          ? Promise.reject(new Error("catalog write refused"))
          : inner.commit(write),
    });
    const { filesystem, replaced } = recordingReplace();
    const workspace = await host({ filesystem, store }).load({ path: root });
    const file = one(await workspace.files());
    armed.push("commit");

    expect(
      await workspace.save({
        expectedDigest: file.digest,
        fileId: file.id,
        text: "second",
      })
    ).toEqual({
      catalog: "refresh-required",
      kind: "saved",
      snapshot: { bytes: 6, digest: await digestOf("second"), text: "second" },
    });
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("second");
    expect(one(await inner.listEntries(workspace.id))).toMatchObject({
      digest: file.digest,
    });

    await (
      await host({ filesystem, store: inner }).open(workspace.id)
    ).refresh();
    expect(one(await inner.listEntries(workspace.id))).toMatchObject({
      digest: await digestOf("second"),
    });
    expect(replaced).toEqual([join(root, "README.md")]);
  });

  it("returns saved and refresh-required when the catalog no longer holds the row", async () => {
    const root = await makeRoot({ "README.md": "first" });
    const inner = new MemoryWorkspaceStore();
    const armed: string[] = [];
    let entryReadsAfterHide = 0;
    const store = delegate(inner, {
      getEntry: (workspaceId, entryId) => {
        if (armed.includes("hide")) {
          entryReadsAfterHide += 1;
          if (entryReadsAfterHide > 1) {
            return Promise.resolve(null);
          }
        }
        return inner.getEntry(workspaceId, entryId);
      },
      listEntries: (workspaceId) =>
        armed.includes("hide")
          ? Promise.resolve([])
          : inner.listEntries(workspaceId),
    });
    const workspace = await host({ store }).load({ path: root });
    const file = one(await workspace.files());
    armed.push("hide");

    expect(
      await workspace.save({
        expectedDigest: file.digest,
        fileId: file.id,
        text: "second",
      })
    ).toMatchObject({ catalog: "refresh-required", kind: "saved" });
  });

  it("marks a write the storage accepted but has not applied as pending", async () => {
    const { store, workspace, files } = await hosted({ "a.txt": "first" });
    const deferred = await host({
      filesystem: {
        ...nodeFileSystem,
        createFile: () => Promise.reject(new StorageApplicationError("queued")),
        replaceFile: () =>
          Promise.reject(new StorageApplicationError("queued")),
      },
      store,
    }).open(workspace.id);
    const pending = {
      application: "pending",
      catalog: "refresh-required",
      kind: "saved",
    };

    expect(
      await deferred.save({
        expectedDigest: one(files).digest,
        fileId: one(files).id,
        text: "second",
      }),
      "save"
    ).toMatchObject({
      ...pending,
      snapshot: { digest: await digestOf("second"), text: "second" },
    });
    expect(
      await deferred.createFile({ path: "b.txt", text: "new" }),
      "create"
    ).toMatchObject(pending);
    expect(await store.listEntries(workspace.id)).toEqual(files);
  });

  it("turns a conflict the storage detects at replacement into a conflict or stale outcome", async () => {
    const { store, workspace, files } = await hosted({ "a.txt": "first" });
    const save = async (current: Uint8Array) =>
      (
        await host({
          filesystem: {
            ...nodeFileSystem,
            replaceFile: () =>
              Promise.reject(new StorageConflictError(current)),
          },
          store,
        }).open(workspace.id)
      ).save({
        expectedDigest: one(files).digest,
        fileId: one(files).id,
        text: "mine",
      });

    expect(await save(new TextEncoder().encode("theirs")), "text").toEqual({
      current: { bytes: 6, digest: await digestOf("theirs"), text: "theirs" },
      kind: "conflict",
    });
    expect(await save(new Uint8Array([0xff, 0x00])), "binary").toEqual({
      kind: "stale",
      reason: "File is no longer UTF-8 text",
    });
  });
});

function scriptedMemory(
  store: WorkspaceStore,
  onError: (error: unknown) => void
) {
  let entries: readonly ObservedFacts[] = [directoryFacts("empty")];
  const workspaces = new Workspaces({ onError, store }).extend(
    memory(() => ({ scan: () => Promise.resolve(entries) }))
  );
  return {
    load: () => workspaces.load({ memory: "scripted" }),
    set: (next: readonly ObservedFacts[]) => {
      entries = next;
    },
    workspaces,
  };
}

describe("change delivery", () => {
  it("publishes nothing when the registration commit fails", async () => {
    const store = delegate(new MemoryWorkspaceStore(), {
      commit: () => Promise.reject(new Error("refused")),
    });
    const scripted = scriptedMemory(store, () => undefined);
    const changes = recordChanges(scripted.workspaces);

    await expect(scripted.load()).rejects.toThrow("refused");
    expect(changes).toEqual([]);
  });

  it("isolates listener errors and payload mutation from the catalog and other listeners", async () => {
    const store = new MemoryWorkspaceStore();
    const errors: unknown[] = [];
    const asyncReported = Promise.withResolvers<void>();
    const scripted = scriptedMemory(store, (error) => {
      errors.push(error);
      if ((error as Error).message === "async listener") {
        asyncReported.resolve();
      }
    });
    scripted.workspaces.on("change", () => {
      throw new Error("sync listener");
    });
    scripted.workspaces.on("change", () =>
      Promise.reject(new Error("async listener"))
    );
    scripted.workspaces.on("change", ({ entry }) => {
      Object.assign(entry, { updatedAt: 0 });
    });
    const changes = recordChanges(scripted.workspaces);

    const workspace = await scripted.load();
    await asyncReported.promise;

    expect(changes).toEqual(
      (await store.listEntries(workspace.id)).map((entry) => ({
        action: "add",
        entry,
      }))
    );
    expect(changes[0]?.entry.updatedAt).toBeGreaterThan(0);
    expect(errors).toEqual([
      new Error("sync listener"),
      new Error("async listener"),
    ]);
  });

  it("publishes nothing when the catalog refuses a reconciliation", async () => {
    const scripted = scriptedMemory(
      new MemoryWorkspaceStore(),
      () => undefined
    );
    const workspace = await scripted.load();
    const before = await workspace.entries();
    const changes = recordChanges(scripted.workspaces);
    scripted.set([directoryFacts("missing/child")]);

    await expect(workspace.refresh()).rejects.toThrow("Could not reconcile");
    expect(changes).toEqual([]);
    expect(await workspace.entries()).toEqual(before);
  });

  it("publishes one commit's changes in order and honors an unsubscribe made mid-delivery", async () => {
    const scripted = scriptedMemory(
      new MemoryWorkspaceStore(),
      () => undefined
    );
    const workspace = await scripted.load();
    const seen: string[] = [];
    let stop = (): void => undefined;
    scripted.workspaces.on("change", ({ action, entry }) => {
      seen.push(`${action} ${entry.type}`);
      stop();
    });
    stop = scripted.workspaces.on("change", ({ action }) => {
      seen.push(`removed listener saw ${action}`);
    });
    scripted.set([
      { name: "empty", path: "empty", type: "socket" },
      { name: "pipe", path: "pipe", type: "pipe" },
    ]);

    await workspace.refresh();

    expect(seen).toEqual(["change socket", "add pipe"]);
  });

  it("publishes a save once and nothing for a no-op save, a conflict, a re-load or a failed scan", async () => {
    const { root, workspace, workspaces, files } = await hosted({
      "file.txt": "first",
    });
    const file = one(files);
    const changes = recordChanges(workspaces);

    const saved = await workspace.save({
      expectedDigest: file.digest,
      fileId: file.id,
      text: "second",
    });
    expect(changes, "save").toEqual([
      { action: "change", entry: one(await workspace.files()) },
    ]);
    changes.length = 0;

    const digest = saved.kind === "saved" ? saved.snapshot.digest : "";
    await workspace.save({
      expectedDigest: digest,
      fileId: file.id,
      text: "second",
    });
    expect(
      (
        await workspace.save({
          expectedDigest: file.digest,
          fileId: file.id,
          text: "third",
        })
      ).kind
    ).toBe("conflict");
    await workspaces.load({ path: root });
    await rm(root, { recursive: true });
    expect((await workspace.refresh()).source.kind).toBe("unavailable");
    expect(changes, "quiet operations").toEqual([]);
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
        return tick;
      },
      id: () => {
        seq += 1;
        return `det-${seq}`;
      },
      observe: false,
      waitUntil: (promise) => {
        tracked.push(promise);
      },
    }).extend(portableDirectory({ filesystem: fs }));

    const listenerGate = Promise.withResolvers<void>();
    let finished = false;
    workspaces.on("change", async () => {
      await listenerGate.promise;
      finished = true;
    });

    const workspace = await workspaces.load({ path: "/det" });
    expect(workspace.id, "deterministic id").toBe("det-1");
    expect(
      (await workspace.registration()).createdAt,
      "deterministic clock"
    ).toBe(1_700_000_001_000);
    expect(tracked.length, "waitUntil tracked listener").toBeGreaterThan(0);
    expect(finished, "listener still pending").toBe(false);

    const draining = workspaces.drain();
    listenerGate.resolve();
    await draining;
    expect(finished, "drained async listener").toBe(true);
    await workspaces.closeAll();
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

function catalogChange(
  parts: Partial<WorkspaceCatalogChange>
): WorkspaceCatalogChange {
  return { deleted: [], inserted: [], updated: [], ...parts };
}

function recordingCatalog() {
  const inner = new MemoryWorkspaceStore();
  const writes: WorkspaceStoreWrite[] = [];
  const published: WorkspaceChange[] = [];
  const catalog = new WorkspaceCatalog(
    delegate(inner, {
      commit: (write) => {
        writes.push(write);
        return inner.commit(write);
      },
    }),
    (changes) => {
      published.push(...changes);
    }
  );
  return { catalog, inner, published, writes };
}

describe("the catalog", () => {
  it("moves one File onto a path the same change frees", async () => {
    const { catalog } = recordingCatalog();
    const workspace = registration({ path: newRoot("freed") });
    const target = fileEntry(workspace.id, { path: "README.md" });
    const docs = directoryEntry(workspace.id, "docs");
    const traveller = fileEntry(workspace.id, { path: "docs/README.md" });
    await catalog.create({ entries: [target, docs, traveller], workspace });
    const arrived: WorkspaceFile = { ...traveller, path: "README.md" };

    expect(
      await catalog.applyChange({
        change: catalogChange({ deleted: [target], updated: [arrived] }),
        workspaceId: workspace.id,
      })
    ).toEqual({ kind: "committed" });
    expect(await catalog.listEntries(workspace.id)).toEqual([arrived, docs]);
  });

  it("writes, emits and publishes only what a change really changes", async () => {
    const { catalog, published, writes } = recordingCatalog();
    const workspace = registration({ path: newRoot("effect") });
    const kept = fileEntry(workspace.id, { path: "kept.md" });
    const edited = fileEntry(workspace.id, { path: "edited.md" });
    await catalog.create({ entries: [kept, edited], workspace });
    writes.length = 0;
    published.length = 0;
    const changed = { ...edited, bytes: 9 };

    await catalog.applyChange({
      change: catalogChange({ updated: [{ ...kept }] }),
      updatedAt: 9000,
      workspaceId: workspace.id,
    });
    await catalog.applyChange({
      change: catalogChange({
        deleted: [kept, edited],
        inserted: [{ ...kept }, changed],
      }),
      updatedAt: 9000,
      workspaceId: workspace.id,
    });

    expect(
      writes.map((write) => ({
        deleteEntries: write.deleteEntries,
        events: write.events?.map((event) => event.type),
        putEntries: write.putEntries,
        updatedAt: write.workspace?.updatedAt,
      }))
    ).toEqual([
      {
        deleteEntries: [],
        events: undefined,
        putEntries: [],
        updatedAt: workspace.updatedAt,
      },
      {
        deleteEntries: [],
        events: ["workspace.entries.changed"],
        putEntries: [changed],
        updatedAt: 9000,
      },
    ]);
    expect(published).toEqual([{ action: "change", entry: changed }]);
  });

  it("publishes a delete with the row as stored, not as the caller described it", async () => {
    const { catalog, published } = recordingCatalog();
    const workspace = registration({ path: newRoot("stored") });
    const file = fileEntry(workspace.id, { path: "README.md" });
    await catalog.create({ entries: [file], workspace });
    published.length = 0;

    await catalog.applyChange({
      change: catalogChange({ deleted: [{ ...file, bytes: 99 }] }),
      workspaceId: workspace.id,
    });

    expect(published).toEqual([{ action: "delete", entry: file }]);
  });

  it("refuses at registration a stored path that escapes the root", async () => {
    const root = await makeRoot({ "safe.md": "x" });
    const { catalog, inner } = recordingCatalog();
    const workspace = registration({ path: root });

    await expect(
      catalog.create({
        entries: [fileEntry(workspace.id, { path: "../evil.md" })],
        workspace,
      })
    ).rejects.toThrow("Invalid storage path");
    expect(await inner.getWorkspace(workspace.id)).toBeNull();
  });

  it("names the incumbent for a registration over a taken id, or a root and reference held by two", async () => {
    const { catalog, published, writes } = recordingCatalog();
    const incumbent = registration({ path: newRoot("incumbent") });
    await catalog.create({ entries: [], workspace: incumbent });
    const sourceId = crypto.randomUUID();
    const byReference = registration({
      path: newRoot("by-reference"),
      sourceId,
    });
    const contested = newRoot("contested");
    const byRoot = registration({ path: contested });
    await catalog.create({ entries: [], workspace: byReference });
    await catalog.create({ entries: [], workspace: byRoot });
    writes.length = 0;
    published.length = 0;

    expect(
      await catalog.create({
        entries: [directoryEntry(incumbent.id, "docs")],
        workspace: registration({
          id: incumbent.id,
          name: "elsewhere",
          path: newRoot("elsewhere"),
        }),
      }),
      "taken id"
    ).toEqual({ existingId: incumbent.id, kind: "workspace-exists" });
    expect(
      await catalog.create({
        entries: [],
        workspace: registration({ path: contested, sourceId }),
      }),
      "root wins over reference"
    ).toEqual({ existingId: byRoot.id, kind: "workspace-exists" });
    expect(writes).toEqual([]);
    expect(published).toEqual([]);
  });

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
        if (!raced && write.expectedUpdatedAt !== undefined) {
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

describe("freshness and the clock", () => {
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

  it("stamps a removal event with the injected clock", async () => {
    const inner = new MemoryWorkspaceStore();
    const workspace = registration({ path: newRoot("clocked") });
    await seed(inner, workspace);
    const writes: WorkspaceStoreWrite[] = [];
    const workspaces = host({
      clock: () => 42_000,
      store: delegate(inner, {
        commit: (write) => {
          writes.push(write);
          return inner.commit(write);
        },
      }),
    });

    await workspaces.delete(workspace.id);

    expect(writes.flatMap((write) => write.events ?? [])).toEqual([
      expect.objectContaining({
        at: new Date(42_000).toISOString(),
        type: "workspace.removed",
        workspaceId: workspace.id,
      }),
    ]);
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

describe("store reads", () => {
  function recorded(store: WorkspaceStore) {
    const attached: string[] = [];
    const workspaces = host({ store }).extend({
      applies: () => true,
      attach: ({ registration: record }) => {
        attached.push(record.id);
        return {};
      },
      name: "recorder",
    });
    return { attached, workspaces };
  }

  it("opens only the requested page of a list, and get() opens nothing", async () => {
    const store = new MemoryWorkspaceStore();
    const first = registration({
      createdAt: 1,
      path: newRoot("first"),
      sourceId: "src-first",
    });
    const second = registration({ createdAt: 2, path: newRoot("second") });
    await seed(store, first);
    await seed(store, second);
    const { attached, workspaces } = recorded(store);

    expect(await workspaces.get(first.id), "by id").toEqual(first);
    expect(
      await workspaces.get({ sourceId: "src-first" }),
      "by source"
    ).toEqual(first);
    expect(attached, "get opens nothing").toEqual([]);

    const page = await workspaces.list({ limit: 1 });
    expect([page.total, page.nextCursor], "page").toEqual([2, 1]);
    expect(attached, "first page").toEqual([first.id]);
    await workspaces.list({ cursor: page.nextCursor, limit: 1 });
    expect(attached, "second page").toEqual([first.id, second.id]);
    await workspaces.closeAll();
  });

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

  it("refuses a commit through a transaction view after the transaction ends", async () => {
    const store = new MemoryWorkspaceStore();
    const workspace = registration({ path: newRoot("ended") });
    const view = await store.transaction((inside) => Promise.resolve(inside));

    await expect(view.commit({ workspace })).rejects.toThrow(
      "This transaction has ended"
    );
    expect(await store.getWorkspace(workspace.id)).toBeNull();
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

describe("extension composition", () => {
  it("lets a later extension see earlier capabilities and refuses collisions and class instances", async () => {
    const root = await makeRoot({ "README.md": "hello" });
    const labelled = await host()
      .extend({
        applies: () => true,
        attach: ({ capabilities }) => ({
          capabilities: { label: `dir:${String(capabilities.root)}` },
        }),
        name: "labelled",
      })
      .load({ path: root });
    expect(labelled, "sees root").toHaveProperty("label", `dir:${root}`);

    class Greeter {
      readonly greeting = "hi";
    }
    for (const capabilities of [
      { refresh: "nope" },
      { root: "again" },
      new Greeter(),
    ]) {
      await expect(
        host()
          .extend({
            applies: () => true,
            attach: () => ({ capabilities }),
            name: "colliding",
          })
          .load({ path: await makeRoot({}) }),
        JSON.stringify(capabilities)
      ).rejects.toBeInstanceOf(InvalidWorkspaceInputError);
    }
  });

  it("skips an extension that names a ref it cannot identify", async () => {
    const root = await makeRoot({ "README.md": "hello" });
    const workspaces = new Workspaces()
      .extend({ applies: () => true, name: "lifecycle-only", ref: "path" })
      .extend(directory());

    expect((await workspaces.load({ path: root })).root).toBe(root);
    await workspaces.closeAll();
  });

  it("calls a class-based source adapter with its own receiver", async () => {
    class StatefulAdapter implements WorkspaceSourceAdapter {
      readonly files = new Map<string, string>([["a.txt", "before"]]);
      readonly calls: string[] = [];

      async scan(): Promise<readonly ObservedFacts[]> {
        return Promise.all(
          [...this.files].map(async ([path, text]) => ({
            bytes: new TextEncoder().encode(text).byteLength,
            digest: await digestOf(text),
            extension: "txt",
            kind: "document" as const,
            mime: "text/plain",
            name: path,
            path,
            type: "file" as const,
          }))
        );
      }

      watch(): Promise<StorageSubscription> {
        this.calls.push("watch");
        return Promise.resolve({ close: () => Promise.resolve() });
      }

      writeFile(
        target: WorkspaceFile,
        bytes: Uint8Array
      ): Promise<WriteOutcome> {
        this.files.set(target.path, new TextDecoder().decode(bytes));
        return Promise.resolve({ kind: "written" });
      }

      insertFile(path: string, bytes: Uint8Array): Promise<WriteOutcome> {
        this.files.set(path, new TextDecoder().decode(bytes));
        return Promise.resolve({ kind: "written" });
      }
    }
    const adapter = new StatefulAdapter();
    const workspaces = new Workspaces({ observe: true }).extend(
      memory(() => adapter)
    );

    const workspace = await workspaces.load({ memory: "stateful" });
    const file = one(await workspace.files());
    await workspace.save({
      expectedDigest: file.digest,
      fileId: file.id,
      text: "after",
    });
    await workspace.createFile({ path: "b.txt", text: "created" });

    expect(adapter.calls).toEqual(["watch"]);
    expect(Object.fromEntries(adapter.files)).toEqual({
      "a.txt": "after",
      "b.txt": "created",
    });
    await workspaces.closeAll();
  });

  it("types a conditional extension's capabilities as optional and keeps a capability union intact", async () => {
    const workspaces = new Workspaces().extend(memory()).extend({
      applies: (record: WorkspaceRegistration) => record.source.kind === "x",
      attach: () => ({
        capabilities: { token: "t" } as { readonly token: string },
      }),
      name: "conditional",
    });
    const loaded = await workspaces.load({ memory: "plain" });
    const [listed] = (await workspaces.list()).items;
    expectTypeOf(loaded.token).toEqualTypeOf<string | undefined>();
    expectTypeOf(listed?.token).toEqualTypeOf<string | undefined>();
    expect(loaded.token).toBeUndefined();

    const either: WorkspaceExtension<
      never,
      unknown,
      { readonly alpha: string } | { readonly beta: number },
      true
    > = {
      applies: () => true,
      attach: () => ({ capabilities: { alpha: "a" } }),
      name: "either",
    };
    expectTypeOf<CapabilitiesOf<[typeof either]>>().toEqualTypeOf<
      { readonly alpha: string } | { readonly beta: number }
    >();
    const required: WorkspaceExtension<
      never,
      unknown,
      { readonly token: string }
    > = {
      applies: () => true,
      // @ts-expect-error -- a required capability must be returned by attach()
      attach: () => ({}),
      name: "missing-required",
    };
    expect([either.name, required.name]).toEqual([
      "either",
      "missing-required",
    ]);
    await workspaces.closeAll();
  });
});

describe("the node file system", () => {
  it("keeps permission bits and leaves no temporary file, even when the directory refuses the write", async () => {
    const root = await makeRoot({
      "locked/inner.txt": "original",
      "mode.txt": "before",
    });
    await chmod(join(root, "mode.txt"), 0o640);

    await nodeFileSystem.replaceFile(
      join(root, "mode.txt"),
      new TextEncoder().encode("after")
    );
    expect(await readFile(join(root, "mode.txt"), "utf8")).toBe("after");
    expect((await lstat(join(root, "mode.txt"))).mode % 0o1000).toBe(0o640);

    const locked = join(root, "locked");
    await chmod(locked, 0o500);
    try {
      await expect(
        nodeFileSystem.replaceFile(
          join(locked, "inner.txt"),
          new TextEncoder().encode("draft")
        )
      ).rejects.toMatchObject({ code: "EACCES" });
      expect(await readFile(join(locked, "inner.txt"), "utf8")).toBe(
        "original"
      );
      expect(await readdir(locked)).toEqual(["inner.txt"]);
    } finally {
      await chmod(locked, 0o700);
    }
    expect((await readdir(root)).sort()).toEqual(["locked", "mode.txt"]);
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
