import type {
  DirectoryEntry,
  StorageNode,
  StorageReader,
} from "@foundry/core/storage";
import { withAbort } from "@foundry/lib/abort";
import { byCodeUnit } from "@foundry/lib/ordering";
import {
  joinFilesystemPath,
  lastPathSegment,
  normalizeStoragePath,
} from "@foundry/lib/paths";
import type { Ignore } from "ignore";
import ignore from "ignore";
import {
  InvalidWorkspaceInputError,
  sourceIssueFor,
  WorkspaceSourceUnavailableError,
} from "./errors";

const BASELINE_IGNORE_PATTERNS: readonly string[] = [
  ".git/",
  ".foundry/",
  ".turbo/",
  "node_modules/",
  ".DS_Store",
  "Thumbs.db",
];

interface IgnoreScope {
  readonly base: string;
  readonly matcher: Ignore;
}

export interface WalkedEntry {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly type: StorageNode["type"];
}

export interface WalkOptions {
  readonly maxDepth?: number;
  readonly maxEntries?: number;
  readonly maxFileBytes?: number;
  readonly signal?: AbortSignal;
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

export async function walkEntries(
  filesystem: Pick<StorageReader, "readDirectory" | "readFile" | "separator">,
  root: string,
  options: WalkOptions = {}
): Promise<readonly WalkedEntry[]> {
  const maxDepth = assertPositiveLimit("maxDepth", options.maxDepth);
  const maxEntries = assertPositiveLimit("maxEntries", options.maxEntries);
  const maxFileBytes = assertPositiveLimit(
    "maxFileBytes",
    options.maxFileBytes
  );
  const { signal } = options;
  signal?.throwIfAborted();

  const collected: WalkedEntry[] = [];
  await walkDirectory(
    filesystem,
    root,
    "",
    0,
    [baselineIgnoreScope()],
    collected,
    { maxDepth, maxEntries, maxFileBytes, signal }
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

async function walkDirectory(
  filesystem: Pick<StorageReader, "readDirectory" | "readFile" | "separator">,
  absoluteDirectory: string,
  relativeDirectory: string,
  depth: number,
  inheritedScopes: readonly IgnoreScope[],
  collected: WalkedEntry[],
  options: WalkOptions
): Promise<void> {
  const { maxDepth, maxEntries, maxFileBytes, signal } = options;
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
    const relativePath = normalizeStoragePath(
      joinFilesystemPath(relativeDirectory, entry.name)
    );
    const absolutePath = joinFilesystemPath(
      absoluteDirectory,
      entry.name,
      filesystem.separator
    );
    if (entry.type === "unknown") {
      continue;
    }
    if (isIgnored(scopes, relativePath, entry.type === "directory")) {
      continue;
    }

    const childDepth = depth + 1;
    if (maxDepth !== undefined && childDepth > maxDepth) {
      throw new WorkspaceSourceUnavailableError(
        `Workspace exceeds maximum directory depth (${maxDepth})`,
        { issue: "scan-failed" }
      );
    }
    if (maxEntries !== undefined && collected.length >= maxEntries) {
      throw new WorkspaceSourceUnavailableError(
        `Workspace exceeds maximum entry limit (${maxEntries})`,
        { issue: "scan-failed" }
      );
    }

    collected.push({ absolutePath, relativePath, type: entry.type });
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

async function extendScopes(
  filesystem: Pick<StorageReader, "readFile" | "separator">,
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
  let bytes: Uint8Array;
  try {
    bytes = await awaitWithSignal(
      filesystem.readFile(
        joinFilesystemPath(
          absoluteDirectory,
          ".gitignore",
          filesystem.separator
        )
      ),
      signal
    );
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    throw new WorkspaceSourceUnavailableError(
      `Could not read ${relativeDirectory === "" ? "" : `${relativeDirectory}/`}.gitignore`,
      { cause: error, issue: sourceIssueFor(error) }
    );
  }
  if (maxFileBytes !== undefined && bytes.byteLength > maxFileBytes) {
    throw new WorkspaceSourceUnavailableError(
      `File ${relativeDirectory === "" ? "" : `${relativeDirectory}/`}.gitignore exceeds maximum size limit (${maxFileBytes} bytes)`,
      { issue: "scan-failed" }
    );
  }
  return [
    ...inherited,
    gitignoreScope(relativeDirectory, new TextDecoder().decode(bytes)),
  ];
}
