import type { StorageObserver } from "@foundry/core/storage";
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
