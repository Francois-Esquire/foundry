import { constants, type FSWatcher, watch } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { hasErrorCode } from "@foundry/lib/node/atomic-file";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { ContentTree } from "../schema";

const DEFAULT_DEBOUNCE_MS = 50;
const HASH_CHUNK_BYTES = 64 * 1024;
// biome-ignore lint/suspicious/noBitwiseOperators: POSIX open flags combine bitmasks.
const OPEN_READ_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK;

export interface TrackedArtifactFile {
  readonly bytes: number;
  readonly digest: string;
  readonly file: string;
}

export type ArtifactFileChange =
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

export interface ArtifactFileWatcherOptions {
  readonly debounceMs?: number;
  readonly onError?: (error: unknown, directory: string) => void;
}

export interface ArtifactFileWatcher {
  check(target: TrackedArtifactFile): Promise<ArtifactFileChange | null>;
  close(): Promise<void>;
  subscribe(
    targets: readonly TrackedArtifactFile[],
    onChange: (changes: readonly ArtifactFileChange[]) => void
  ): () => void;
  watchedDirectories(): readonly string[];
}

interface StatCacheEntry {
  readonly bytes: number;
  readonly ctimeMs: number;
  readonly digest: string;
  readonly ino: number;
  readonly mtimeMs: number;
  readonly size: number;
}

interface TrackedTargetState {
  bytes: number;
  digest: string;
  readonly file: string;
  removed: boolean;
  readonly resolved: string;
}

interface Subscription {
  active: boolean;
  readonly onChange: (changes: readonly ArtifactFileChange[]) => void;
  readonly targets: Map<string, TrackedTargetState>;
}

interface DirectoryWatcher {
  readonly dirty: Set<string>;
  flush: Promise<void>;
  timer: ReturnType<typeof setTimeout> | undefined;
  readonly tracked: Map<string, Set<Subscription>>;
  readonly watcher: FSWatcher;
}

export function trackedArtifactFiles(tree: ContentTree): TrackedArtifactFile[] {
  const tracked: TrackedArtifactFile[] = [];
  for (const node of Object.values(tree)) {
    if (node.type === "file" && node.file !== undefined) {
      tracked.push({
        bytes: node.bytes,
        digest: node.digest,
        file: node.file,
      });
    }
  }
  return tracked;
}

export function artifactFileWatcher(
  options: ArtifactFileWatcherOptions = {}
): ArtifactFileWatcher {
  const debounceMs = validateDebounceMs(
    options.debounceMs ?? DEFAULT_DEBOUNCE_MS
  );
  const statCache = new Map<string, StatCacheEntry>();
  const directories = new Map<string, DirectoryWatcher>();
  const subscriptions = new Set<Subscription>();
  let closed = false;

  async function inspect(resolved: string): Promise<
    | {
        readonly bytes: number;
        readonly digest: string;
        readonly kind: "present";
      }
    | { readonly kind: "removed" }
  > {
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(resolved);
    } catch (error) {
      if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) {
        statCache.delete(resolved);
        return { kind: "removed" };
      }
      throw error;
    }
    if (!info.isFile()) {
      statCache.delete(resolved);
      return { kind: "removed" };
    }
    const cached = statCache.get(resolved);
    if (
      cached !== undefined &&
      cached.ctimeMs === info.ctimeMs &&
      cached.ino === info.ino &&
      cached.mtimeMs === info.mtimeMs &&
      cached.size === info.size
    ) {
      return { bytes: cached.bytes, digest: cached.digest, kind: "present" };
    }
    return await hashFile(resolved);
  }

  async function hashFile(resolved: string): Promise<
    | {
        readonly bytes: number;
        readonly digest: string;
        readonly kind: "present";
      }
    | { readonly kind: "removed" }
  > {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(resolved, OPEN_READ_FLAGS);
    } catch (error) {
      if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) {
        statCache.delete(resolved);
        return { kind: "removed" };
      }
      throw error;
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) {
        statCache.delete(resolved);
        return { kind: "removed" };
      }
      const hash = sha256.create();
      const buffer = new Uint8Array(HASH_CHUNK_BYTES);
      let total = 0;
      for (;;) {
        const { bytesRead } = await handle.read(
          buffer,
          0,
          buffer.length,
          total
        );
        if (bytesRead === 0) {
          break;
        }
        hash.update(buffer.subarray(0, bytesRead));
        total += bytesRead;
      }
      const digest = bytesToHex(hash.digest());
      statCache.set(resolved, {
        bytes: total,
        ctimeMs: info.ctimeMs,
        digest,
        ino: info.ino,
        mtimeMs: info.mtimeMs,
        size: info.size,
      });
      return { bytes: total, digest, kind: "present" };
    } finally {
      await handle.close();
    }
  }

  async function check(
    target: TrackedArtifactFile
  ): Promise<ArtifactFileChange | null> {
    const resolved = resolve(target.file);
    const inspected = await inspect(resolved);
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
    inspected: Awaited<ReturnType<typeof inspect>>
  ): ArtifactFileChange | undefined {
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
    inspected: Awaited<ReturnType<typeof inspect>>,
    subscribers: ReadonlySet<Subscription>,
    pendingBySub: Map<Subscription, ArtifactFileChange[]>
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
    pendingBySub: ReadonlyMap<Subscription, readonly ArtifactFileChange[]>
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
    const pendingBySub = new Map<Subscription, ArtifactFileChange[]>();
    for (const name of names) {
      const subscribers = entry.tracked.get(name);
      if (!subscribers || subscribers.size === 0) {
        continue;
      }
      const resolved = resolve(dir, name);
      try {
        const inspected = await inspect(resolved);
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

  function unsubscribe(subscription: Subscription): void {
    if (!subscription.active) {
      return;
    }
    subscription.active = false;
    subscriptions.delete(subscription);
    for (const resolved of subscription.targets.keys()) {
      const dir = dirname(resolved);
      const name = basename(resolved);
      const entry = directories.get(dir);
      if (entry === undefined) {
        continue;
      }
      const subs = entry.tracked.get(name);
      subs?.delete(subscription);
      if (subs !== undefined && subs.size === 0) {
        entry.tracked.delete(name);
      }
      releaseDirectory(dir, entry);
    }
  }

  return {
    check,
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      const flushes = [...directories.values()].map((entry) => entry.flush);
      for (const subscription of [...subscriptions]) {
        unsubscribe(subscription);
      }
      for (const entry of directories.values()) {
        if (entry.timer !== undefined) {
          clearTimeout(entry.timer);
          entry.timer = undefined;
        }
        entry.dirty.clear();
        entry.watcher.close();
      }
      directories.clear();
      statCache.clear();
      await Promise.allSettled(flushes);
    },
    subscribe(targets, onChange) {
      if (closed) {
        throw new Error("Artifact file watcher is closed");
      }
      const state = new Map<string, TrackedTargetState>();
      for (const target of targets) {
        const resolved = resolve(target.file);
        state.set(resolved, {
          bytes: target.bytes,
          digest: target.digest,
          file: target.file,
          removed: false,
          resolved,
        });
      }
      const subscription: Subscription = {
        active: true,
        onChange,
        targets: state,
      };
      if (state.size === 0) {
        return () => {
          subscription.active = false;
        };
      }
      subscriptions.add(subscription);
      try {
        for (const resolved of state.keys()) {
          const dir = dirname(resolved);
          const name = basename(resolved);
          const entry = ensureDirectoryWatcher(dir);
          let subs = entry.tracked.get(name);
          if (subs === undefined) {
            subs = new Set();
            entry.tracked.set(name, subs);
          }
          subs.add(subscription);
        }
      } catch (error) {
        unsubscribe(subscription);
        throw error;
      }
      return () => unsubscribe(subscription);
    },
    watchedDirectories() {
      return [...directories.keys()];
    },
  };
}

function pushChange(
  pending: Map<Subscription, ArtifactFileChange[]>,
  subscription: Subscription,
  change: ArtifactFileChange
): void {
  let list = pending.get(subscription);
  if (list === undefined) {
    list = [];
    pending.set(subscription, list);
  }
  list.push(change);
}

function validateDebounceMs(value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError("debounceMs must be a finite number >= 0");
  }
  return value;
}
