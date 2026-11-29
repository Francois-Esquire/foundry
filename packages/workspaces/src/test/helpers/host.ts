import {
  type Storage,
  StorageConflictError,
  type StorageObserver,
} from "@foundry/core/storage";
import { sha256Hex } from "@foundry/lib/digest";
import {
  type ObservedFacts,
  type WorkspaceChange,
  type WorkspaceEntry,
  type WorkspaceFileSystem,
  type WorkspaceId,
  type WorkspaceSourceAdapter,
  type WorkspaceStore,
  Workspaces,
} from "@foundry/workspaces";
import { directory, nodeFileSystem } from "@foundry/workspaces/node";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { makeRoot, type Tree } from "./disk";

export interface Gate {
  readonly entered: ReturnType<typeof Promise.withResolvers<void>>;
  readonly release: ReturnType<typeof Promise.withResolvers<void>>;
}

export function gate(): Gate {
  return {
    entered: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
  };
}

export async function pass(held: Gate | undefined): Promise<void> {
  if (held) {
    held.entered.resolve();
    await held.release.promise;
  }
}

export interface HostOptions {
  readonly clock?: () => number;
  readonly filesystem?: WorkspaceFileSystem;
  readonly observe?: boolean;
  readonly observer?: StorageObserver;
  readonly onError?: (error: unknown) => void;
  readonly store?: WorkspaceStore;
}

export function host(options: HostOptions = {}) {
  const { filesystem, observer, ...rest } = options;
  return new Workspaces(rest).extend(
    directory({
      ...(filesystem ? { filesystem } : {}),
      ...(observer ? { observer } : {}),
    })
  );
}

export async function hosted(tree: Tree, options: HostOptions = {}) {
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

export function delegate(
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

export function fsError(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

export function failingRead(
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

export function idAt(
  entries: readonly WorkspaceEntry[],
  path: string
): string | undefined {
  return entries.find((entry) => entry.path === path)?.id;
}

export function filePaths(entries: readonly WorkspaceEntry[]): string[] {
  return entries
    .filter((entry) => entry.type === "file")
    .map((entry) => entry.path);
}

export function one<T>(items: readonly T[]): T {
  const [item] = items;
  if (item === undefined) {
    throw new Error("expected an item");
  }
  return item;
}

export function digestOf(text: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(text));
}

export interface ChangeSource {
  on(event: "change", listener: (change: WorkspaceChange) => void): () => void;
}

export function nextChange(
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

export function recordChanges(source: ChangeSource): WorkspaceChange[] {
  const changes: WorkspaceChange[] = [];
  source.on("change", (change) => {
    changes.push(change);
  });
  return changes;
}

export function memory(adapter: () => WorkspaceSourceAdapter = emptySource) {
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

export function emptySource(): WorkspaceSourceAdapter {
  return { scan: () => Promise.resolve([]) };
}

export function lifecycle(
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

export function directoryFacts(path: string): ObservedFacts {
  return { name: path, path, type: "directory" };
}

export function scriptedMemory(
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

export interface MemoryFsHarness {
  readonly counts: {
    lstat: number;
    readDirectory: number;
    readFile: number;
    realpath: number;
  };
  readonly fs: WorkspaceFileSystem & Storage;
}

export function createConfinedMemoryFs(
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

  const directChild = (
    prefix: string,
    candidate: string
  ): string | undefined => {
    if (!candidate.startsWith(prefix)) {
      return undefined;
    }
    const rest = candidate.slice(prefix.length);
    return rest && !rest.includes("/") ? rest : undefined;
  };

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
        const name = dir === path ? undefined : directChild(prefix, dir);
        if (name !== undefined) {
          seen.set(name, "directory");
        }
      }
      for (const file of files.keys()) {
        const name = directChild(prefix, file);
        if (name !== undefined) {
          seen.set(name, "file");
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
