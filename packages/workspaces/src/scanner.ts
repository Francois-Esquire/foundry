import type {
  DirectoryEntry,
  StorageNode,
  StorageReader,
  StorageTree,
} from "@foundry/core/storage";
import { validateStorageTree } from "@foundry/core/storage";
import { withAbort } from "@foundry/lib/abort";
import { sha256Hex } from "@foundry/lib/digest";
import { classifyFile } from "@foundry/lib/file-classification";
import { byCodeUnit } from "@foundry/lib/ordering";
import { joinFilesystemPath, lastPathSegment } from "@foundry/lib/paths";
import {
  InvalidWorkspaceInputError,
  rootIssueFor,
  sourceIssueFor,
  WorkspaceSourceUnavailableError,
} from "./errors";
import type { WorkspaceFileSystem } from "./file-system";
import type { ObservedFacts } from "./source-adapter";
import type { WalkedEntry } from "./traverse";
import { walkEntries } from "./traverse";

const DEFAULT_SCAN_CONCURRENCY = 16;

export interface ScanLimits {
  readonly concurrency?: number;
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  readonly maxFileBytes?: number;
}

export interface ScanOptions extends ScanLimits {
  readonly signal?: AbortSignal;
}

type ConfinedHint = Pick<WorkspaceFileSystem, "capabilities">;

export function isConfinedFileSystem(
  filesystem: ConfinedHint | undefined
): boolean {
  return filesystem?.capabilities?.confined === true;
}

function assertPositiveLimit(
  name: string,
  value: number | undefined
): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new InvalidWorkspaceInputError(
      `${name} must be a positive safe integer`
    );
  }
  return value;
}

function awaitWithSignal<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T> {
  return signal === undefined ? work : withAbort(work, signal);
}

function isSignalAbort(
  error: unknown,
  signal: AbortSignal | undefined
): boolean {
  return signal?.aborted === true && error === signal.reason;
}

export async function canonicalizeRoot(
  filesystem: Pick<StorageReader, "lstat" | "realpath"> & ConfinedHint,
  selected: string,
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted();

  let canonical = selected;
  if (!isConfinedFileSystem(filesystem) && filesystem.realpath !== undefined) {
    try {
      canonical = await awaitWithSignal(filesystem.realpath(selected), signal);
    } catch (error) {
      if (
        isSignalAbort(error, signal) ||
        error instanceof WorkspaceSourceUnavailableError
      ) {
        throw error;
      }
      throw new InvalidWorkspaceInputError("Selected root does not resolve", {
        cause: error,
      });
    }
  }

  let stats: Awaited<ReturnType<typeof filesystem.lstat>>;
  try {
    stats = await awaitWithSignal(filesystem.lstat(canonical), signal);
  } catch (error) {
    if (
      isSignalAbort(error, signal) ||
      error instanceof WorkspaceSourceUnavailableError
    ) {
      throw error;
    }
    throw new InvalidWorkspaceInputError("Selected root is not readable", {
      cause: error,
    });
  }
  if (stats.type !== "directory") {
    throw new InvalidWorkspaceInputError("Selected root is not a directory");
  }
  return canonical;
}

export async function verifyRoot(
  filesystem: Pick<StorageReader, "lstat" | "realpath"> & ConfinedHint,
  canonicalRoot: string,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();

  if (!isConfinedFileSystem(filesystem) && filesystem.realpath !== undefined) {
    let resolved: string;
    try {
      resolved = await awaitWithSignal(
        filesystem.realpath(canonicalRoot),
        signal
      );
    } catch (error) {
      if (isSignalAbort(error, signal)) {
        throw error;
      }
      throw new WorkspaceSourceUnavailableError(
        "The Workspace source directory could not be resolved",
        { cause: error, issue: rootIssueFor(error) }
      );
    }
    if (resolved !== canonicalRoot) {
      throw new WorkspaceSourceUnavailableError(
        "The Workspace source directory no longer resolves to its own root",
        { issue: "unavailable" }
      );
    }
  }

  let stats: Awaited<ReturnType<typeof filesystem.lstat>>;
  try {
    stats = await awaitWithSignal(filesystem.lstat(canonicalRoot), signal);
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    throw new WorkspaceSourceUnavailableError(
      "The Workspace source directory could not be inspected",
      { cause: error, issue: rootIssueFor(error) }
    );
  }
  if (stats.type !== "directory") {
    throw new WorkspaceSourceUnavailableError(
      "The Workspace source is no longer a directory",
      { issue: "unavailable" }
    );
  }
}

export async function resolveStoredPath(
  filesystem: Pick<StorageReader, "readDirectory" | "lstat" | "separator">,
  canonicalRoot: string,
  relativePath: string,
  signal?: AbortSignal
): Promise<string | null> {
  let absolute = canonicalRoot;
  for (const segment of relativePath.split("/")) {
    signal?.throwIfAborted();
    const direct = joinFilesystemPath(absolute, segment, filesystem.separator);
    if (await exists(filesystem, direct, signal)) {
      absolute = direct;
      continue;
    }

    let entries: readonly DirectoryEntry[];
    try {
      entries = await awaitWithSignal(
        filesystem.readDirectory(absolute),
        signal
      );
    } catch (error) {
      if (isSignalAbort(error, signal)) {
        throw error;
      }
      return null;
    }
    const spelled = entries.find(
      (entry) => entry.name.normalize("NFC") === segment
    );
    if (!spelled) {
      return null;
    }
    absolute = joinFilesystemPath(absolute, spelled.name, filesystem.separator);
  }
  return absolute;
}

async function exists(
  filesystem: Pick<StorageReader, "lstat">,
  path: string,
  signal?: AbortSignal
): Promise<boolean> {
  try {
    await awaitWithSignal(filesystem.lstat(path), signal);
    return true;
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    return false;
  }
}

export async function scanSource(
  filesystem: StorageReader &
    Pick<WorkspaceFileSystem, "capabilities" | "tree">,
  canonicalRoot: string,
  options: ScanOptions = {}
): Promise<readonly ObservedFacts[]> {
  options.signal?.throwIfAborted();
  if (!filesystem.tree) {
    return scanDirectory(filesystem, canonicalRoot, options);
  }
  const maxDepth = assertPositiveLimit("maxDepth", options.maxDepth);
  const maxEntries = assertPositiveLimit("maxEntries", options.maxEntries);
  const maxFileBytes = assertPositiveLimit(
    "maxFileBytes",
    options.maxFileBytes
  );
  let tree: StorageTree;
  try {
    tree = await awaitWithSignal(
      filesystem.tree(canonicalRoot),
      options.signal
    );
  } catch (cause) {
    if (
      isSignalAbort(cause, options.signal) ||
      cause instanceof WorkspaceSourceUnavailableError
    ) {
      throw cause;
    }
    throw new WorkspaceSourceUnavailableError(
      "Could not read the Workspace tree",
      { cause, issue: "scan-failed" }
    );
  }
  assertTreeLimits(tree, { maxDepth, maxEntries, maxFileBytes });
  return factsOf(tree);
}

export async function scanDirectory(
  filesystem: StorageReader & ConfinedHint,
  canonicalRoot: string,
  options: ScanOptions = {}
): Promise<readonly ObservedFacts[]> {
  const concurrency =
    assertPositiveLimit("concurrency", options.concurrency) ??
    DEFAULT_SCAN_CONCURRENCY;
  const maxDepth = assertPositiveLimit("maxDepth", options.maxDepth);
  const maxEntries = assertPositiveLimit("maxEntries", options.maxEntries);
  const maxFileBytes = assertPositiveLimit(
    "maxFileBytes",
    options.maxFileBytes
  );
  const { signal } = options;
  signal?.throwIfAborted();

  await verifyRoot(filesystem, canonicalRoot, signal);
  const walked = await walkEntries(filesystem, canonicalRoot, {
    ...(maxDepth === undefined ? {} : { maxDepth }),
    ...(maxEntries === undefined ? {} : { maxEntries }),
    ...(maxFileBytes === undefined ? {} : { maxFileBytes }),
    ...(signal === undefined ? {} : { signal }),
  });

  const nodes = await mapConcurrent(
    walked,
    concurrency,
    signal,
    async (entry, workerSignal): Promise<[string, StorageNode]> => [
      entry.relativePath,
      await readNode(filesystem, entry, maxFileBytes, workerSignal),
    ]
  );
  return factsOf(Object.fromEntries(nodes));
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  concurrency: number,
  outerSignal: AbortSignal | undefined,
  work: (item: T, signal: AbortSignal) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  const results = new Array<R>(items.length);
  const controller = new AbortController();
  const signal =
    outerSignal === undefined
      ? controller.signal
      : AbortSignal.any([outerSignal, controller.signal]);
  let cursor = 0;
  let failure: unknown;
  let failed = false;

  const worker = async (): Promise<void> => {
    while (!failed) {
      if (signal.aborted) {
        if (!failed) {
          failed = true;
          failure = signal.reason;
        }
        return;
      }
      const index = cursor;
      if (index >= items.length) {
        return;
      }
      cursor += 1;
      const item = items[index] as T;
      try {
        results[index] = await work(item, signal);
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
          controller.abort(error);
        }
        return;
      }
    }
  };

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  if (failed) {
    throw failure;
  }
  return results;
}

async function readNode(
  filesystem: StorageReader,
  entry: WalkedEntry,
  maxFileBytes: number | undefined,
  signal: AbortSignal | undefined
): Promise<StorageNode> {
  signal?.throwIfAborted();
  const path = entry.relativePath;
  if (entry.type === "symlink") {
    if (filesystem.readLink === undefined) {
      throw new WorkspaceSourceUnavailableError(
        `Storage does not support reading symbolic link ${path}`,
        { issue: "unreadable" }
      );
    }
    try {
      const target = await awaitWithSignal(
        filesystem.readLink(entry.absolutePath),
        signal
      );
      return { target, type: "symlink" };
    } catch (cause) {
      if (isSignalAbort(cause, signal)) {
        throw cause;
      }
      throw new WorkspaceSourceUnavailableError(`Could not read link ${path}`, {
        cause,
      });
    }
  }
  if (entry.type !== "file") {
    return { type: entry.type };
  }
  let bytes: Uint8Array;
  try {
    bytes = await awaitWithSignal(
      filesystem.readFile(entry.absolutePath),
      signal
    );
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    throw new WorkspaceSourceUnavailableError(`Could not read ${path}`, {
      cause: error,
      issue: sourceIssueFor(error),
    });
  }
  if (maxFileBytes !== undefined && bytes.byteLength > maxFileBytes) {
    throw new WorkspaceSourceUnavailableError(
      `File ${path} exceeds maximum size limit (${maxFileBytes} bytes)`,
      { issue: "scan-failed" }
    );
  }
  return {
    bytes: bytes.byteLength,
    digest: await sha256Hex(bytes),
    mime: null,
    type: "file",
  };
}

function assertTreeLimits(
  tree: StorageTree,
  limits: {
    readonly maxDepth?: number;
    readonly maxEntries?: number;
    readonly maxFileBytes?: number;
  }
): void {
  const entries = Object.entries(tree);
  if (limits.maxEntries !== undefined && entries.length > limits.maxEntries) {
    throw new WorkspaceSourceUnavailableError(
      `Workspace exceeds maximum entry limit (${limits.maxEntries})`,
      { issue: "scan-failed" }
    );
  }
  for (const [path, node] of entries) {
    if (limits.maxDepth !== undefined) {
      const depth = path.split("/").length;
      if (depth > limits.maxDepth) {
        throw new WorkspaceSourceUnavailableError(
          `Workspace exceeds maximum directory depth (${limits.maxDepth})`,
          { issue: "scan-failed" }
        );
      }
    }
    if (
      limits.maxFileBytes !== undefined &&
      node.type === "file" &&
      node.bytes > limits.maxFileBytes
    ) {
      throw new WorkspaceSourceUnavailableError(
        `File ${path} exceeds maximum size limit (${limits.maxFileBytes} bytes)`,
        { issue: "scan-failed" }
      );
    }
  }
}

function factsOf(tree: StorageTree): ObservedFacts[] {
  try {
    validateStorageTree(tree);
  } catch (cause) {
    throw new WorkspaceSourceUnavailableError("Invalid source tree", { cause });
  }
  return Object.entries(tree)
    .sort(byCodeUnit(([path]) => path))
    .map(([path, node]): ObservedFacts => {
      if (node.type !== "file") {
        return { ...node, name: lastPathSegment(path), path };
      }
      const classification = classifyFile(path);
      return {
        ...classification,
        bytes: node.bytes,
        digest: node.digest,
        mime: node.mime ?? classification.mime,
        path,
        type: "file",
      };
    });
}
