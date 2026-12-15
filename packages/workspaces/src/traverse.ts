import type {
  DirectoryEntry,
  StorageNode,
  StorageReader,
} from "@foundry/core/storage";
import { byCodeUnit } from "@foundry/lib/ordering";
import {
  joinFilesystemPath,
  lastPathSegment,
  normalizeStoragePath,
} from "@foundry/lib/paths";
import type { Ignore } from "ignore";
import ignore from "ignore";
import { awaitWithSignal, isSignalAbort } from "./abort";
import { sourceIssueFor, WorkspaceSourceUnavailableError } from "./errors";

const HARD_IGNORED_SEGMENTS: ReadonlySet<string> = new Set([
  ".git",
  ".foundry",
]);

const RESERVED_WORKSPACE_SEGMENTS: ReadonlySet<string> = new Set([".git"]);

const BASELINE_IGNORE_PATTERNS: readonly string[] = [
  ".git/",
  ".foundry/",
  ".turbo/",
  "node_modules/",
  ".DS_Store",
  "Thumbs.db",
];

const TRAILING_DOTS_AND_SPACES = /[. ]+$/u;

function isHardIgnoredPath(relativePath: string): boolean {
  return relativePath
    .split("/")
    .some((segment) =>
      HARD_IGNORED_SEGMENTS.has(
        segment.replace(TRAILING_DOTS_AND_SPACES, "").toLowerCase()
      )
    );
}

export function isReservedWorkspacePath(relativePath: string): boolean {
  return relativePath
    .split("/")
    .some((segment) =>
      RESERVED_WORKSPACE_SEGMENTS.has(
        segment.replace(TRAILING_DOTS_AND_SPACES, "").toLowerCase()
      )
    );
}

interface IgnoreScope {
  readonly base: string;
  readonly matcher: Ignore;
}

export interface WalkedEntry {
  readonly absolutePath: string;
  readonly bytes?: number;
  readonly relativePath: string;
  readonly type: StorageNode["type"];
}

export interface WalkOptions {
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  readonly maxFileBytes?: number;
  readonly signal?: AbortSignal;
}

type WalkFileSystem = Pick<
  StorageReader,
  "readDirectory" | "readFile" | "separator"
> &
  Partial<Pick<StorageReader, "lstat">>;

function baselineIgnoreScope(): IgnoreScope {
  return {
    base: "",
    matcher: ignore().add([...BASELINE_IGNORE_PATTERNS]),
  };
}

function gitignoreScope(base: string, contents: string): IgnoreScope {
  return { base, matcher: ignore().add(contents) };
}

function isIgnored(
  scopes: readonly IgnoreScope[],
  relativePath: string,
  isDirectory: boolean
): boolean {
  if (isHardIgnoredPath(relativePath)) {
    return true;
  }
  let verdict = false;
  for (const scope of scopes) {
    const scoped = scopedPath(scope.base, relativePath);
    if (scoped === null) {
      continue;
    }
    const result = scope.matcher.test(isDirectory ? `${scoped}/` : scoped);
    if (result.ignored) {
      verdict = true;
    } else if (result.unignored) {
      verdict = false;
    }
  }
  return verdict;
}

function scopedPath(base: string, relativePath: string): string | null {
  if (base === "") {
    return relativePath;
  }
  const prefix = `${base}/`;
  return relativePath.startsWith(prefix)
    ? relativePath.slice(prefix.length)
    : null;
}

export async function walkValidatedEntries(
  filesystem: WalkFileSystem,
  root: string,
  options: WalkOptions = {}
): Promise<readonly WalkedEntry[]> {
  options.signal?.throwIfAborted();

  const collected: WalkedEntry[] = [];
  await walkDirectory(
    filesystem,
    root,
    "",
    0,
    [baselineIgnoreScope()],
    collected,
    options
  );
  collected.sort(byCodeUnit((file: WalkedEntry) => file.relativePath));
  assertDistinctPaths(collected, filesystem.separator);
  return collected;
}

function assertDistinctPaths(
  walked: readonly WalkedEntry[],
  separator: string
): void {
  for (const [index, file] of walked.entries()) {
    const previous = walked[index - 1];
    if (previous?.relativePath === file.relativePath) {
      throw new WorkspaceSourceUnavailableError(
        `Two source entries normalize to one Workspace path (${file.relativePath}). ` +
          `Rename one of them; their raw names are ${JSON.stringify(lastPathSegment(previous.absolutePath, separator))} ` +
          `and ${JSON.stringify(lastPathSegment(file.absolutePath, separator))}.`
      );
    }
  }
}

function assertWalkEntryLimits(
  entry: DirectoryEntry,
  relativePath: string,
  childDepth: number,
  collectedCount: number,
  options: WalkOptions
): void {
  if (options.maxDepth !== undefined && childDepth > options.maxDepth) {
    throw new WorkspaceSourceUnavailableError(
      `Workspace exceeds maximum directory depth (${options.maxDepth})`,
      { issue: "scan-failed" }
    );
  }
  if (
    options.maxEntries !== undefined &&
    collectedCount >= options.maxEntries
  ) {
    throw new WorkspaceSourceUnavailableError(
      `Workspace exceeds maximum entry limit (${options.maxEntries})`,
      { issue: "scan-failed" }
    );
  }
  if (
    entry.type === "file" &&
    options.maxFileBytes !== undefined &&
    entry.bytes !== undefined &&
    entry.bytes > options.maxFileBytes
  ) {
    throw new WorkspaceSourceUnavailableError(
      `File ${relativePath} exceeds maximum size limit (${options.maxFileBytes} bytes)`,
      { issue: "scan-failed" }
    );
  }
}

async function walkDirectory(
  filesystem: WalkFileSystem,
  absoluteDirectory: string,
  relativeDirectory: string,
  depth: number,
  inheritedScopes: readonly IgnoreScope[],
  collected: WalkedEntry[],
  options: WalkOptions
): Promise<void> {
  const { maxFileBytes, signal } = options;
  signal?.throwIfAborted();

  let entries: readonly DirectoryEntry[];
  try {
    entries = await awaitWithSignal(
      filesystem.readDirectory(absoluteDirectory),
      signal
    );
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    throw new WorkspaceSourceUnavailableError(
      `Could not read directory ${relativeDirectory === "" ? "." : relativeDirectory}`,
      { cause: error, issue: sourceIssueFor(error) }
    );
  }

  const ordered = [...entries].sort((a, b) => (a.name < b.name ? -1 : 1));
  const scopes = await extendScopes(
    filesystem,
    absoluteDirectory,
    relativeDirectory,
    ordered,
    inheritedScopes,
    maxFileBytes,
    signal
  );

  for (const entry of ordered) {
    signal?.throwIfAborted();
    if (entry.type === "unknown") {
      continue;
    }
    const relativePath = normalizeStoragePath(
      joinFilesystemPath(relativeDirectory, entry.name)
    );
    if (isIgnored(scopes, relativePath, entry.type === "directory")) {
      continue;
    }
    const absolutePath = joinFilesystemPath(
      absoluteDirectory,
      entry.name,
      filesystem.separator
    );
    const childDepth = depth + 1;
    assertWalkEntryLimits(
      entry,
      relativePath,
      childDepth,
      collected.length,
      options
    );

    collected.push({
      absolutePath,
      ...(entry.bytes === undefined ? {} : { bytes: entry.bytes }),
      relativePath,
      type: entry.type,
    });
    if (entry.type === "directory") {
      await walkDirectory(
        filesystem,
        absolutePath,
        relativePath,
        childDepth,
        scopes,
        collected,
        options
      );
    }
  }
}

async function assertGitignoreSize(
  filesystem: Partial<Pick<StorageReader, "lstat">>,
  declaration: DirectoryEntry,
  absolutePath: string,
  displayPath: string,
  maxFileBytes: number,
  signal: AbortSignal | undefined
): Promise<void> {
  let knownBytes = declaration.bytes;
  if (knownBytes === undefined && filesystem.lstat !== undefined) {
    try {
      knownBytes = (
        await awaitWithSignal(filesystem.lstat(absolutePath), signal)
      ).bytes;
    } catch (error) {
      if (isSignalAbort(error, signal)) {
        throw error;
      }
      throw new WorkspaceSourceUnavailableError(
        `Could not read ${displayPath}`,
        { cause: error, issue: sourceIssueFor(error) }
      );
    }
  }
  if (knownBytes !== undefined && knownBytes > maxFileBytes) {
    throw new WorkspaceSourceUnavailableError(
      `File ${displayPath} exceeds maximum size limit (${maxFileBytes} bytes)`,
      { issue: "scan-failed" }
    );
  }
}

async function extendScopes(
  filesystem: Pick<StorageReader, "readFile" | "separator"> &
    Partial<Pick<StorageReader, "lstat">>,
  absoluteDirectory: string,
  relativeDirectory: string,
  entries: readonly DirectoryEntry[],
  inherited: readonly IgnoreScope[],
  maxFileBytes: number | undefined,
  signal: AbortSignal | undefined
): Promise<readonly IgnoreScope[]> {
  const declaration = entries.find(
    (entry) => entry.name === ".gitignore" && entry.type === "file"
  );
  if (!declaration) {
    return inherited;
  }

  signal?.throwIfAborted();
  const displayPath = `${relativeDirectory === "" ? "" : `${relativeDirectory}/`}.gitignore`;
  const absolutePath = joinFilesystemPath(
    absoluteDirectory,
    ".gitignore",
    filesystem.separator
  );
  if (maxFileBytes !== undefined) {
    await assertGitignoreSize(
      filesystem,
      declaration,
      absolutePath,
      displayPath,
      maxFileBytes,
      signal
    );
  }
  let bytes: Uint8Array;
  try {
    bytes = await awaitWithSignal(filesystem.readFile(absolutePath), signal);
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    throw new WorkspaceSourceUnavailableError(`Could not read ${displayPath}`, {
      cause: error,
      issue: sourceIssueFor(error),
    });
  }
  if (maxFileBytes !== undefined && bytes.byteLength > maxFileBytes) {
    throw new WorkspaceSourceUnavailableError(
      `File ${displayPath} exceeds maximum size limit (${maxFileBytes} bytes)`,
      { issue: "scan-failed" }
    );
  }
  return [
    ...inherited,
    gitignoreScope(relativeDirectory, new TextDecoder().decode(bytes)),
  ];
}
