import { type FSWatcher, watch } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { isMissingPath } from "./atomic-file";
import { hashHandleSha256, openRegularFileRead, SafeFsError } from "./safe-fs";

const DEFAULT_DEBOUNCE_MS = 50;
const DEFAULT_POLL_MS = 1000;

interface StatCacheEntry {
  readonly bytes: number;
  readonly ctimeMs: number;
  readonly digest: string;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly size: number;
}

export type InspectedFile =
  | {
      readonly bytes: number;
      readonly digest: string;
      readonly kind: "present";
    }
  | { readonly kind: "removed" };

export class StatDigestCache {
  readonly #cache = new Map<string, StatCacheEntry>();

  clear(): void {
    this.#cache.clear();
  }

  invalidate(filePath: string): void {
    this.#cache.delete(resolve(filePath));
  }

  async inspect(filePath: string): Promise<InspectedFile> {
    const resolved = resolve(filePath);
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(resolved);
    } catch (error) {
      if (isMissingPath(error)) {
        this.#cache.delete(resolved);
        return { kind: "removed" };
      }
      throw error;
    }
    if (!info.isFile()) {
      this.#cache.delete(resolved);
      return { kind: "removed" };
    }
    const cached = this.#cache.get(resolved);
    if (
      cached !== undefined &&
      cached.mtimeMs === info.mtimeMs &&
      cached.ctimeMs === info.ctimeMs &&
      cached.ino === info.ino &&
      cached.size === info.size
    ) {
      return { bytes: cached.bytes, digest: cached.digest, kind: "present" };
    }
    return await this.#hashFile(resolved);
  }

  async #hashFile(resolved: string): Promise<InspectedFile> {
    let opened: Awaited<ReturnType<typeof openRegularFileRead>>;
    try {
      opened = await openRegularFileRead(resolved);
    } catch (error) {
      if (
        isMissingPath(error) ||
        (error instanceof SafeFsError && error.code === "not_regular_file")
      ) {
        this.#cache.delete(resolved);
        return { kind: "removed" };
      }
      throw error;
    }
    try {
      const info = await opened.handle.stat();
      if (!info.isFile()) {
        this.#cache.delete(resolved);
        return { kind: "removed" };
      }
      const { bytes, digest } = await hashHandleSha256(opened.handle);
      this.#cache.set(resolved, {
        bytes,
        ctimeMs: info.ctimeMs,
        digest,
        ino: info.ino,
        mtimeMs: info.mtimeMs,
        size: info.size,
      });
      return { bytes, digest, kind: "present" };
    } finally {
      await opened.handle.close();
    }
  }
}

export interface WatchedFileTarget {
  readonly bytes: number;
  readonly digest: string;
  readonly file: string;
}

export type WatchedFileChange =
  | {
      readonly bytes: number;
      readonly digest: string;
      readonly file: string;
      readonly kind: "changed";
    }
  | {
      readonly file: string;
      readonly kind: "removed";
    };

export interface FileSubscription {
  close(): Promise<void>;
}

export interface FileWatcher {
  check(target: WatchedFileTarget): Promise<WatchedFileChange | null>;
  close(): Promise<void>;
  subscribe(
    targets: readonly WatchedFileTarget[],
    onChange: (changes: readonly WatchedFileChange[]) => void
  ): FileSubscription;
  watchedDirectories(): readonly string[];
  [Symbol.asyncDispose](): Promise<void>;
}

export interface WatchFilesOptions {
  readonly cache?: StatDigestCache;
  readonly debounceMs?: number;
  readonly onError?: (error: unknown, directory: string) => void;
}

interface TrackedTargetState {
  bytes: number;
  digest: string;
  readonly file: string;
  removed: boolean;
}

interface Subscription {
  active: boolean;
  readonly onChange: (changes: readonly WatchedFileChange[]) => void;
  readonly targets: Map<string, TrackedTargetState>;
}

interface DirectoryWatcher {
  readonly dirty: Set<string>;
  flush: Promise<void>;
  timer: ReturnType<typeof setTimeout> | undefined;
  readonly tracked: Map<string, Set<Subscription>>;
  readonly watcher: FSWatcher;
}

function validateDebounceMs(value: number | undefined): number {
  const resolved = value ?? DEFAULT_DEBOUNCE_MS;
  if (!Number.isFinite(resolved) || resolved < 0) {
    throw new RangeError("debounceMs must be a finite number >= 0");
  }
  return resolved;
}

function pushChange(
  pendingBySub: Map<Subscription, WatchedFileChange[]>,
  subscription: Subscription,
  change: WatchedFileChange
): void {
  const list = pendingBySub.get(subscription);
  if (list === undefined) {
    pendingBySub.set(subscription, [change]);
  } else {
    list.push(change);
  }
}

export function watchFiles(options: WatchFilesOptions = {}): FileWatcher {
  const debounceMs = validateDebounceMs(options.debounceMs);
  const cache = options.cache ?? new StatDigestCache();
  const directories = new Map<string, DirectoryWatcher>();
  const subscriptions = new Set<Subscription>();
  let closed = false;

  async function check(
    target: WatchedFileTarget
  ): Promise<WatchedFileChange | null> {
    const inspected = await cache.inspect(target.file);
    if (inspected.kind === "removed") {
      return { file: target.file, kind: "removed" };
    }
    if (
      inspected.bytes === target.bytes &&
      inspected.digest === target.digest
    ) {
      return null;
    }
    return {
      bytes: inspected.bytes,
      digest: inspected.digest,
      file: target.file,
      kind: "changed",
    };
  }

  function scheduleFlush(dir: string, entry: DirectoryWatcher): void {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
    }
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      entry.flush = entry.flush
        .then(() => flushDirectory(dir, entry))
        .catch((error: unknown) => {
          options.onError?.(error, dir);
        });
    }, debounceMs);
    entry.timer.unref();
  }

  function diffTarget(
    target: TrackedTargetState,
    inspected: InspectedFile
  ): WatchedFileChange | undefined {
    if (inspected.kind === "removed") {
      if (target.removed) {
        return undefined;
      }
      target.removed = true;
      return { file: target.file, kind: "removed" };
    }
    const changed =
      target.removed ||
      inspected.bytes !== target.bytes ||
      inspected.digest !== target.digest;
    if (!changed) {
      return undefined;
    }
    target.removed = false;
    target.bytes = inspected.bytes;
    target.digest = inspected.digest;
    return {
      bytes: inspected.bytes,
      digest: inspected.digest,
      file: target.file,
      kind: "changed",
    };
  }

  function recordInspection(
    resolved: string,
    inspected: InspectedFile,
    subscribers: ReadonlySet<Subscription>,
    pendingBySub: Map<Subscription, WatchedFileChange[]>
  ): void {
    for (const subscription of [...subscribers]) {
      const target = subscription.active
        ? subscription.targets.get(resolved)
        : undefined;
      if (target === undefined) {
        continue;
      }
      const change = diffTarget(target, inspected);
      if (change !== undefined) {
        pushChange(pendingBySub, subscription, change);
      }
    }
  }

  function deliverChanges(
    dir: string,
    pendingBySub: ReadonlyMap<Subscription, readonly WatchedFileChange[]>
  ): void {
    for (const [subscription, changes] of pendingBySub) {
      if (!subscription.active || changes.length === 0) {
        continue;
      }
      try {
        subscription.onChange(changes);
      } catch (error) {
        options.onError?.(error, dir);
      }
    }
  }

  async function flushDirectory(
    dir: string,
    entry: DirectoryWatcher
  ): Promise<void> {
    if (closed || entry.dirty.size === 0) {
      return;
    }
    const names = [...entry.dirty];
    entry.dirty.clear();
    const pendingBySub = new Map<Subscription, WatchedFileChange[]>();
    for (const name of names) {
      const subscribers = entry.tracked.get(name);
      if (!subscribers || subscribers.size === 0) {
        continue;
      }
      const resolved = resolve(dir, name);
      try {
        const inspected = await cache.inspect(resolved);
        recordInspection(resolved, inspected, subscribers, pendingBySub);
      } catch (error) {
        options.onError?.(error, dir);
      }
    }
    deliverChanges(dir, pendingBySub);
  }

  function ensureDirectoryWatcher(dir: string): DirectoryWatcher {
    const existing = directories.get(dir);
    if (existing !== undefined) {
      return existing;
    }
    const tracked = new Map<string, Set<Subscription>>();
    const dirty = new Set<string>();
    const watcher = watch(dir, (_eventType, rawFilename) => {
      if (closed) {
        return;
      }
      if (rawFilename === null || rawFilename === undefined) {
        for (const name of tracked.keys()) {
          dirty.add(name);
        }
      } else {
        const name = String(rawFilename);
        if (!tracked.has(name)) {
          return;
        }
        dirty.add(name);
      }
      if (dirty.size > 0) {
        scheduleFlush(dir, entry);
      }
    });
    watcher.on("error", (error) => {
      options.onError?.(error, dir);
    });
    const entry: DirectoryWatcher = {
      dirty,
      flush: Promise.resolve(),
      timer: undefined,
      tracked,
      watcher,
    };
    directories.set(dir, entry);
    return entry;
  }

  function releaseDirectory(dir: string, entry: DirectoryWatcher): void {
    if (entry.tracked.size > 0) {
      return;
    }
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    entry.dirty.clear();
    entry.watcher.close();
    directories.delete(dir);
  }

  function detachSubscription(subscription: Subscription): Promise<void> {
    if (!subscription.active) {
      return Promise.resolve();
    }
    subscription.active = false;
    subscriptions.delete(subscription);
    const flushes: Promise<void>[] = [];
    for (const resolved of subscription.targets.keys()) {
      const dir = dirname(resolved);
      const name = basename(resolved);
      const entry = directories.get(dir);
      if (entry === undefined) {
        continue;
      }
      flushes.push(entry.flush);
      const subscribers = entry.tracked.get(name);
      if (subscribers !== undefined) {
        subscribers.delete(subscription);
        if (subscribers.size === 0) {
          entry.tracked.delete(name);
          entry.dirty.delete(name);
        }
      }
      releaseDirectory(dir, entry);
    }
    return Promise.all(flushes).then(() => undefined);
  }

  async function close(): Promise<void> {
    if (closed) {
      return;
    }
    closed = true;
    for (const subscription of subscriptions) {
      subscription.active = false;
    }
    subscriptions.clear();
    const flushes: Promise<void>[] = [];
    for (const entry of directories.values()) {
      if (entry.timer !== undefined) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
      entry.dirty.clear();
      entry.watcher.close();
      flushes.push(entry.flush);
    }
    directories.clear();
    cache.clear();
    await Promise.all(flushes);
  }

  function rollbackAttached(
    subscription: Subscription,
    attached: readonly {
      readonly dir: string;
      readonly entry: DirectoryWatcher;
      readonly name: string;
    }[]
  ): void {
    subscription.active = false;
    subscriptions.delete(subscription);
    for (const item of attached) {
      const subscribers = item.entry.tracked.get(item.name);
      if (subscribers !== undefined) {
        subscribers.delete(subscription);
        if (subscribers.size === 0) {
          item.entry.tracked.delete(item.name);
        }
      }
      releaseDirectory(item.dir, item.entry);
    }
  }

  function subscribe(
    targets: readonly WatchedFileTarget[],
    onChange: (changes: readonly WatchedFileChange[]) => void
  ): FileSubscription {
    if (closed) {
      throw new Error("File watcher is closed");
    }
    const map = new Map<string, TrackedTargetState>();
    for (const target of targets) {
      const resolved = resolve(target.file);
      map.set(resolved, {
        bytes: target.bytes,
        digest: target.digest,
        file: target.file,
        removed: false,
      });
    }
    const subscription: Subscription = {
      active: true,
      onChange,
      targets: map,
    };
    subscriptions.add(subscription);
    const attached: {
      readonly dir: string;
      readonly entry: DirectoryWatcher;
      readonly name: string;
    }[] = [];
    try {
      for (const resolved of map.keys()) {
        const dir = dirname(resolved);
        const name = basename(resolved);
        const entry = ensureDirectoryWatcher(dir);
        let subscribers = entry.tracked.get(name);
        if (subscribers === undefined) {
          subscribers = new Set();
          entry.tracked.set(name, subscribers);
        }
        subscribers.add(subscription);
        attached.push({ dir, entry, name });
      }
    } catch (error) {
      rollbackAttached(subscription, attached);
      throw error;
    }
    return {
      close: () => detachSubscription(subscription),
    };
  }

  return {
    [Symbol.asyncDispose]: close,
    check,
    close,
    subscribe,
    watchedDirectories: () => [...directories.keys()].sort(),
  };
}

export interface WatchDirectoryOptions {
  readonly fallbackPoll?: (
    root: string,
    changed: () => void,
    failed: (error: unknown) => void
  ) => Promise<FileSubscription>;
  readonly ignore?: (filename: string) => boolean;
  readonly pollIntervalMs?: number;
}

function defaultPollingFallback(
  intervalMs: number
): NonNullable<WatchDirectoryOptions["fallbackPoll"]> {
  return (_root, changed) => {
    const timer = setInterval(changed, intervalMs);
    timer.unref();
    return Promise.resolve({
      close() {
        clearInterval(timer);
        return Promise.resolve();
      },
    });
  };
}

export async function watchDirectory(
  root: string,
  changed: () => void,
  failed: (error: unknown) => void,
  options: WatchDirectoryOptions = {}
): Promise<FileSubscription> {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_MS;
  const fallbackPoll =
    options.fallbackPoll ?? defaultPollingFallback(pollIntervalMs);
  const { ignore } = options;
  let stopped = false;
  let subscription: FileSubscription | undefined;
  let fallback: Promise<void> | undefined;
  const notify = () => {
    if (!stopped) {
      changed();
    }
  };
  const recover = (error: unknown) => {
    if (stopped || fallback) {
      return;
    }
    failed(error);
    fallback = (async () => {
      await subscription?.close().catch(failed);
      if (!stopped) {
        subscription = await fallbackPoll(root, notify, failed);
      }
    })();
  };
  try {
    const handle = watch(root, { recursive: true }, (_event, filename) => {
      const name = filename ? String(filename) : "";
      if (!ignore?.(name)) {
        notify();
      }
    });
    handle.on("error", recover);
    subscription = {
      close() {
        handle.close();
        return Promise.resolve();
      },
    };
  } catch (error) {
    failed(error);
    subscription = await fallbackPoll(root, notify, failed);
  }
  return {
    async close() {
      stopped = true;
      await fallback;
      await subscription?.close();
    },
  };
}
