import type {
  DirectoryEntry,
  EntryStats,
  StorageNode,
  StorageReader,
  StorageTree,
} from "@foundry/core/storage";
import { validateStorageTree } from "@foundry/core/storage";
import { sha256Hex } from "@foundry/lib/digest";
import { classifyFile } from "@foundry/lib/file-classification";
import { byCodeUnit } from "@foundry/lib/ordering";
import { joinFilesystemPath, lastPathSegment } from "@foundry/lib/paths";
import { assertPositiveLimit, awaitWithSignal, isSignalAbort } from "./abort";
import {
  InvalidWorkspaceInputError,
  isPermissionError,
  rootIssueFor,
  sourceIssueFor,
  WorkspaceSourceUnavailableError,
} from "./errors";
import type { WorkspaceFileSystem } from "./file-system";
import type { ObservedFacts } from "./source-adapter";
import type { WalkedEntry } from "./traverse";
import { walkValidatedEntries } from "./traverse";

const DEFAULT_SCAN_CONCURRENCY = 16;
const MULTIPLE_SLASHES = /\/+/g;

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
type RootFileSystem = Pick<StorageReader, "lstat" | "realpath"> &
  Partial<Pick<StorageReader, "separator">> &
  ConfinedHint;

export function isConfinedFileSystem(
  filesystem: ConfinedHint | undefined
): boolean {
  return filesystem?.capabilities?.confined === true;
}

function normalizeRootPath(selected: string, separator: "/" | "\\"): string {
  if (selected === "") {
    return "";
  }
  const collapsed =
    separator === "/" ? selected.replace(MULTIPLE_SLASHES, "/") : selected;
  let end = collapsed.length;
  while (end > 1 && collapsed[end - 1] === separator) {
    if (separator === "\\" && end === 3 && collapsed[1] === ":") {
      break;
    }
    end -= 1;
  }
  return collapsed.slice(0, end);
}

function ancestorPrefixes(path: string, separator: "/" | "\\"): string[] {
  if (path === "" || path === separator) {
    return [];
  }
  if (separator === "\\" && path.length >= 2 && path[1] === ":") {
    const drive = `${path.slice(0, 2)}\\`;
    const rest = path.slice(2).split("\\").filter(Boolean);
    const prefixes: string[] = [];
    for (let index = 0; index < rest.length - 1; index += 1) {
      prefixes.push(`${drive}${rest.slice(0, index + 1).join("\\")}`);
    }
    return prefixes;
  }
  const absolute = path.startsWith(separator);
  const parts = path.split(separator).filter(Boolean);
  const prefixes: string[] = [];
  for (let index = 0; index < parts.length - 1; index += 1) {
    const joined = parts.slice(0, index + 1).join(separator);
    prefixes.push(absolute ? `${separator}${joined}` : joined);
  }
  return prefixes;
}

async function assertNoSymlinkAncestors(
  filesystem: Pick<StorageReader, "lstat">,
  canonical: string,
  separator: "/" | "\\",
  signal: AbortSignal | undefined,
  mode: "invalid-input" | "unavailable"
): Promise<void> {
  for (const prefix of ancestorPrefixes(canonical, separator)) {
    signal?.throwIfAborted();
    let stats: EntryStats;
    try {
      stats = await awaitWithSignal(filesystem.lstat(prefix), signal);
    } catch (error) {
      if (isSignalAbort(error, signal)) {
        throw error;
      }
      if (mode === "invalid-input") {
        throw new InvalidWorkspaceInputError("Selected root is not readable", {
          cause: error,
        });
      }
      throw new WorkspaceSourceUnavailableError(
        "The Workspace source directory could not be inspected",
        { cause: error, issue: rootIssueFor(error) }
      );
    }
    if (stats.type === "symlink") {
      if (mode === "invalid-input") {
        throw new InvalidWorkspaceInputError(
          "Selected root contains a symbolic link"
        );
      }
      throw new WorkspaceSourceUnavailableError(
        "The Workspace source directory contains a symbolic link",
        { issue: "unavailable" }
      );
    }
    if (stats.type !== "directory") {
      if (mode === "invalid-input") {
        throw new InvalidWorkspaceInputError(
          "Selected root is not a directory"
        );
      }
      throw new WorkspaceSourceUnavailableError(
        "The Workspace source is no longer a directory",
        { issue: "unavailable" }
      );
    }
  }
}

interface ValidatedLimits {
  readonly concurrency: number;
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  readonly maxFileBytes?: number;
}

function validateScanLimits(options: ScanLimits): ValidatedLimits {
  const concurrency =
    assertPositiveLimit("concurrency", options.concurrency) ??
    DEFAULT_SCAN_CONCURRENCY;
  const maxDepth = assertPositiveLimit("maxDepth", options.maxDepth);
  const maxEntries = assertPositiveLimit("maxEntries", options.maxEntries);
  const maxFileBytes = assertPositiveLimit(
    "maxFileBytes",
    options.maxFileBytes
  );
  return {
    concurrency,
    ...(maxDepth === undefined ? {} : { maxDepth }),
    ...(maxEntries === undefined ? {} : { maxEntries }),
    ...(maxFileBytes === undefined ? {} : { maxFileBytes }),
  };
}

export async function canonicalizeRoot(
  filesystem: RootFileSystem,
  selected: string,
  signal?: AbortSignal
): Promise<string> {
  signal?.throwIfAborted();

  const separator = filesystem.separator ?? "/";
  let canonical = selected;
  if (isConfinedFileSystem(filesystem)) {
    canonical = normalizeRootPath(selected, separator);
  } else if (filesystem.realpath === undefined) {
    canonical = normalizeRootPath(selected, separator);
    await assertNoSymlinkAncestors(
      filesystem,
      canonical,
      separator,
      signal,
      "invalid-input"
    );
  } else {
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

  let stats: EntryStats;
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
  if (stats.type === "symlink") {
    throw new InvalidWorkspaceInputError(
      "Selected root contains a symbolic link"
    );
  }
  if (stats.type !== "directory") {
    throw new InvalidWorkspaceInputError("Selected root is not a directory");
  }
  return canonical;
}

export async function verifyRoot(
  filesystem: RootFileSystem,
  canonicalRoot: string,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();

  const separator = filesystem.separator ?? "/";
  if (!isConfinedFileSystem(filesystem)) {
    if (filesystem.realpath === undefined) {
      await assertNoSymlinkAncestors(
        filesystem,
        canonicalRoot,
        separator,
        signal,
        "unavailable"
      );
    } else {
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
  }

  let stats: EntryStats;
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
  if (stats.type === "symlink") {
    throw new WorkspaceSourceUnavailableError(
      "The Workspace source directory contains a symbolic link",
      { issue: "unavailable" }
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
      if (isSignalAbort(error, signal) || isPermissionError(error)) {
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
    if (isSignalAbort(error, signal) || isPermissionError(error)) {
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
  const limits = validateScanLimits(options);
  if (!filesystem.tree) {
    return scanDirectoryWithLimits(
      filesystem,
      canonicalRoot,
      limits,
      options.signal
    );
  }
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
  assertTreeLimits(tree, limits);
  return factsOf(tree);
}

export function scanDirectory(
  filesystem: StorageReader & ConfinedHint,
  canonicalRoot: string,
  options: ScanOptions = {}
): Promise<readonly ObservedFacts[]> {
  const limits = validateScanLimits(options);
  return scanDirectoryWithLimits(
    filesystem,
    canonicalRoot,
    limits,
    options.signal
  );
}

async function scanDirectoryWithLimits(
  filesystem: StorageReader & ConfinedHint,
  canonicalRoot: string,
  limits: ValidatedLimits,
  signal: AbortSignal | undefined
): Promise<readonly ObservedFacts[]> {
  signal?.throwIfAborted();

  await verifyRoot(filesystem, canonicalRoot, signal);
  const walked = await walkValidatedEntries(filesystem, canonicalRoot, {
    ...(limits.maxDepth === undefined ? {} : { maxDepth: limits.maxDepth }),
    ...(limits.maxEntries === undefined
      ? {}
      : { maxEntries: limits.maxEntries }),
    ...(limits.maxFileBytes === undefined
      ? {}
      : { maxFileBytes: limits.maxFileBytes }),
    ...(signal === undefined ? {} : { signal }),
  });

  const nodes = await mapConcurrent(
    walked,
    limits.concurrency,
    signal,
    async (entry, workerSignal): Promise<[string, StorageNode]> => [
      entry.relativePath,
      await readNode(filesystem, entry, limits.maxFileBytes, workerSignal),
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

async function readSymlinkNode(
  filesystem: StorageReader,
  entry: WalkedEntry,
  signal: AbortSignal | undefined
): Promise<StorageNode> {
  if (filesystem.readLink === undefined) {
    throw new WorkspaceSourceUnavailableError(
      `Storage does not support reading symbolic link ${entry.relativePath}`,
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
    throw new WorkspaceSourceUnavailableError(
      `Could not read link ${entry.relativePath}`,
      { cause }
    );
  }
}

async function assertPreReadFileSize(
  filesystem: Pick<StorageReader, "lstat">,
  entry: WalkedEntry,
  maxFileBytes: number,
  signal: AbortSignal | undefined
): Promise<void> {
  let knownBytes = entry.bytes;
  if (knownBytes === undefined) {
    try {
      knownBytes = (
        await awaitWithSignal(filesystem.lstat(entry.absolutePath), signal)
      ).bytes;
    } catch (error) {
      if (isSignalAbort(error, signal)) {
        throw error;
      }
      throw new WorkspaceSourceUnavailableError(
        `Could not read ${entry.relativePath}`,
        { cause: error, issue: sourceIssueFor(error) }
      );
    }
  }
  if (knownBytes !== undefined && knownBytes > maxFileBytes) {
    throw new WorkspaceSourceUnavailableError(
      `File ${entry.relativePath} exceeds maximum size limit (${maxFileBytes} bytes)`,
      { issue: "scan-failed" }
    );
  }
}

async function readNode(
  filesystem: StorageReader,
  entry: WalkedEntry,
  maxFileBytes: number | undefined,
  signal: AbortSignal | undefined
): Promise<StorageNode> {
  signal?.throwIfAborted();
  if (entry.type === "symlink") {
    return readSymlinkNode(filesystem, entry, signal);
  }
  if (entry.type !== "file") {
    return { type: entry.type };
  }
  if (maxFileBytes !== undefined) {
    await assertPreReadFileSize(filesystem, entry, maxFileBytes, signal);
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
    throw new WorkspaceSourceUnavailableError(
      `Could not read ${entry.relativePath}`,
      { cause: error, issue: sourceIssueFor(error) }
    );
  }
  if (maxFileBytes !== undefined && bytes.byteLength > maxFileBytes) {
    throw new WorkspaceSourceUnavailableError(
      `File ${entry.relativePath} exceeds maximum size limit (${maxFileBytes} bytes)`,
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
