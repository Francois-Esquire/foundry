import type {
  DirectoryEntry,
  EntryStats,
  StorageObserver,
  StorageReader,
  StorageWriter,
} from "@foundry/core/storage";
import {
  isStoragePath,
  StorageApplicationError,
  StorageConflictError,
} from "@foundry/core/storage";
import { sha256Hex } from "@foundry/lib/digest";
import { decodeText, decodeUtf8 } from "@foundry/lib/encoding";
import { isTextMime } from "@foundry/lib/mime";
import {
  isFilesystemPathWithin,
  joinFilesystemPath,
  lastPathSegment,
} from "@foundry/lib/paths";
import { awaitWithSignal, isSignalAbort } from "./abort";
import {
  errorCode,
  InvalidWorkspaceInputError,
  WorkspaceSourceUnavailableError,
  WorkspaceSourceUnsupportedError,
} from "./errors";
import type { WorkspaceExtension } from "./extension";
import type { ResolvedSource, WorkspaceFileSystem } from "./file-system";
import {
  canonicalizeRoot,
  isConfinedFileSystem,
  resolveStoredPath,
  type ScanLimits,
  scanSource,
  verifyRoot,
} from "./scanner";
import type { WorkspaceFile } from "./schema";
import type {
  FileContentResult,
  SourceOperationOptions,
  WorkspaceSourceAdapter,
  WriteOutcome,
} from "./source-adapter";

export const DIRECTORY_SOURCE = "host";

export interface DirectoryOptions<Ref extends object = DirectoryRef> {
  readonly filesystem: WorkspaceFileSystem<Ref>;
  readonly observer?: StorageObserver;
  readonly scan?: ScanLimits;
  readonly source?: string;
}

export interface DirectoryCapabilities {
  readonly root: string;
}

export interface DirectoryRef {
  readonly path: string;
}

export function directorySource<Ref extends object = DirectoryRef>(
  root: string,
  options: DirectoryOptions<Ref>
): WorkspaceSourceAdapter {
  const { filesystem } = options;
  const watcher = options.observer ?? filesystem;

  return {
    async insertFile(
      path: string,
      bytes: Uint8Array,
      opOptions?: SourceOperationOptions
    ): Promise<WriteOutcome> {
      const signal = opOptions?.signal;
      signal?.throwIfAborted();
      if (!isStoragePath(path)) {
        return { kind: "failed", reason: "Invalid relative storage path" };
      }
      if (!filesystem.createFile) {
        return {
          kind: "failed",
          reason: "This storage does not support file creation",
        };
      }
      const slash = path.lastIndexOf("/");
      const parentPath = slash < 0 ? "" : path.slice(0, slash);
      const located = await locateConfined(
        filesystem,
        root,
        parentPath,
        {
          expectedType: "directory",
          missingReason: "Parent directory does not exist",
          nonMatchingReason: "Parent must be an existing regular directory",
        },
        signal
      );
      if (located.kind === "failure") {
        return { kind: "failed", reason: located.reason };
      }
      const destination = joinFilesystemPath(
        located.resolved,
        path.slice(slash + 1),
        filesystem.separator
      );
      try {
        signal?.throwIfAborted();
        await awaitWithSignal(
          filesystem.createFile(destination, bytes),
          signal
        );
      } catch (error) {
        if (isSignalAbort(error, signal)) {
          throw error;
        }
        if (error instanceof StorageApplicationError) {
          return { application: "pending", kind: "written" };
        }
        return {
          kind: "failed",
          reason: `Could not create ${path} (${errorCode(error)})`,
        };
      }
      return { kind: "written" };
    },

    async readBytes(
      path: string,
      opOptions?: SourceOperationOptions
    ): Promise<Uint8Array | null> {
      const signal = opOptions?.signal;
      signal?.throwIfAborted();
      if (!isStoragePath(path)) {
        throw new InvalidWorkspaceInputError(
          `Invalid relative workspace path: ${path}`
        );
      }
      const read = await resolvePathBytes(filesystem, root, path, signal);
      if (read.kind === "failure") {
        if (read.issue === "missing") {
          return null;
        }
        if (
          read.issue === "root-unavailable" ||
          read.issue === "root-unreadable"
        ) {
          throw new WorkspaceSourceUnavailableError(read.reason, {
            issue:
              read.issue === "root-unavailable" ? "unavailable" : "unreadable",
          });
        }
        throw new InvalidWorkspaceInputError(read.reason);
      }
      return read.bytes;
    },

    async readFile(
      file: WorkspaceFile,
      opOptions?: SourceOperationOptions
    ): Promise<FileContentResult> {
      const signal = opOptions?.signal;
      signal?.throwIfAborted();
      const read = await resolvePathBytes(filesystem, root, file.path, signal);
      if (read.kind === "failure") {
        return { kind: contentKindFor(read.issue), reason: read.reason };
      }
      const text = decodeFileBytes(file, read.bytes);
      const digest = await sha256Hex(read.bytes);
      return text === null
        ? {
            bytes: read.bytes.byteLength,
            digest,
            kind: "binary",
            mime: file.mime,
            type: "file",
          }
        : {
            bytes: read.bytes.byteLength,
            digest,
            kind: "text",
            mime: file.mime,
            text,
            type: "file",
          };
    },

    scan: (opOptions?: SourceOperationOptions) =>
      scanSource(filesystem, root, {
        ...options.scan,
        ...(opOptions?.signal === undefined
          ? {}
          : { signal: opOptions.signal }),
      }),

    ...(watcher.watch
      ? {
          watch: (changed: () => void, failed: (error: unknown) => void) =>
            watcher.watch?.(root, changed, failed) ??
            Promise.resolve(undefined),
        }
      : {}),

    async writeBytes(
      path: string,
      bytes: Uint8Array,
      opOptions?: SourceOperationOptions
    ): Promise<void> {
      const signal = opOptions?.signal;
      signal?.throwIfAborted();
      if (!isStoragePath(path)) {
        throw new InvalidWorkspaceInputError(
          `Invalid relative workspace path: ${path}`
        );
      }
      await writeConfinedBytes(
        filesystem,
        root,
        path,
        bytes,
        options.source ?? DIRECTORY_SOURCE,
        signal
      );
    },

    async writeFile(
      file: WorkspaceFile,
      bytes: Uint8Array,
      expectedDigest: string,
      opOptions?: SourceOperationOptions
    ): Promise<WriteOutcome> {
      const signal = opOptions?.signal;
      signal?.throwIfAborted();
      const read = await resolvePathBytes(filesystem, root, file.path, signal);
      if (read.kind === "failure") {
        return { kind: saveKindFor(read.issue), reason: read.reason };
      }

      const currentText = decodeFileBytes(file, read.bytes);
      if (currentText === null) {
        return {
          kind: "stale",
          reason: `${file.path} is no longer UTF-8 text`,
        };
      }

      const currentDigest = await sha256Hex(read.bytes);
      if (currentDigest !== expectedDigest) {
        return {
          current: {
            bytes: read.bytes.byteLength,
            digest: currentDigest,
            text: currentText,
          },
          kind: "conflict",
        };
      }

      try {
        signal?.throwIfAborted();
        await awaitWithSignal(
          filesystem.replaceFile(read.resolved, bytes, expectedDigest),
          signal
        );
      } catch (error) {
        return replaceFailureOutcome(file.path, error, signal);
      }
      return { kind: "written" };
    },
  };
}

export function directory<Ref extends object = DirectoryRef>(
  options: DirectoryOptions<Ref>
): WorkspaceExtension<Ref, DirectoryCapabilities> {
  const { filesystem } = options;
  const kind = options.source ?? DIRECTORY_SOURCE;
  return {
    applies: (registration) => registration.source.kind === kind,
    attach: ({ registration }) => ({
      capabilities: { root: registration.source.path },
    }),
    async identify(ref) {
      const resolved = await resolveSource(filesystem, ref);
      const root = await canonicalizeRoot(filesystem, resolved.path);
      return {
        name: resolved.name ?? lastPathSegment(root, filesystem.separator),
        source: { kind, path: root, sourceId: resolved.sourceId ?? null },
      };
    },
    name: "directory",
    ref: filesystem.reference ?? "path",
    source: (registration) =>
      directorySource(registration.source.path, options),
  };
}

function decodeFileBytes(
  file: WorkspaceFile,
  bytes: Uint8Array
): string | null {
  return isTextMime(file.mime) ? decodeUtf8(bytes) : decodeText(bytes);
}

function resolveSource<Ref extends object>(
  filesystem: WorkspaceFileSystem<Ref>,
  ref: Ref
): Promise<ResolvedSource> | ResolvedSource {
  if (filesystem.resolve) {
    return filesystem.resolve(ref);
  }
  if ("path" in ref && typeof ref.path === "string") {
    return { path: ref.path };
  }
  throw new InvalidWorkspaceInputError(
    "A directory ref needs a path or a filesystem resolver"
  );
}

interface ResolveFailure {
  readonly issue:
    | "escape"
    | "root-unavailable"
    | "root-unreadable"
    | "missing"
    | "symlink"
    | "not-regular"
    | "read-error";
  readonly kind: "failure";
  readonly reason: string;
}

function failure(
  issue: ResolveFailure["issue"],
  reason: string
): ResolveFailure {
  return { issue, kind: "failure", reason };
}

async function checkRootFailure(
  filesystem: Pick<StorageReader, "lstat" | "realpath" | "separator"> &
    Pick<WorkspaceFileSystem, "capabilities">,
  root: string,
  signal: AbortSignal | undefined
): Promise<ResolveFailure | undefined> {
  try {
    await verifyRoot(filesystem, root, signal);
    return undefined;
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    if (!(error instanceof WorkspaceSourceUnavailableError)) {
      throw error;
    }
    return failure(
      error.issue === "unavailable" ? "root-unavailable" : "root-unreadable",
      error.message
    );
  }
}

async function replaceFailureOutcome(
  path: string,
  error: unknown,
  signal: AbortSignal | undefined
): Promise<WriteOutcome> {
  if (isSignalAbort(error, signal)) {
    throw error;
  }
  if (error instanceof StorageApplicationError) {
    return { application: "pending", kind: "written" };
  }
  if (error instanceof StorageConflictError) {
    return storageConflictOutcome(path, error);
  }
  return {
    kind: "failed",
    reason: `Could not save ${path} (${errorCode(error)})`,
  };
}

async function storageConflictOutcome(
  path: string,
  error: StorageConflictError
): Promise<WriteOutcome> {
  if (error.current === undefined) {
    return { kind: "stale", reason: `${path} changed before replacement` };
  }
  const text = decodeText(error.current);
  if (text === null) {
    return { kind: "stale", reason: "File is no longer UTF-8 text" };
  }
  return {
    current: {
      bytes: error.current.byteLength,
      digest: error.currentDigest ?? (await sha256Hex(error.current)),
      text,
    },
    kind: "conflict",
  };
}

interface LocateExpectation {
  readonly expectedType: "directory" | "file";
  readonly missingReason: string;
  readonly nonMatchingReason: string;
}

type ConfinedLocation =
  | { readonly kind: "ok"; readonly resolved: string }
  | ResolveFailure;

function validateEntryStats(
  stats: EntryStats,
  relativePath: string,
  expect: LocateExpectation
): ResolveFailure | undefined {
  if (stats.type === "symlink") {
    return failure(
      "symlink",
      `Refusing to follow a symlink at ${relativePath || "."}`
    );
  }
  if (stats.type !== expect.expectedType) {
    return failure("not-regular", expect.nonMatchingReason);
  }
  return undefined;
}

async function statSegment(
  filesystem: Pick<StorageReader, "lstat" | "readDirectory" | "separator">,
  parent: string,
  segment: string,
  signal: AbortSignal | undefined
): Promise<{ readonly absolute: string; readonly stats: EntryStats } | null> {
  const direct = joinFilesystemPath(parent, segment, filesystem.separator);
  try {
    const stats = await awaitWithSignal(filesystem.lstat(direct), signal);
    return { absolute: direct, stats };
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
  }
  let entries: readonly DirectoryEntry[];
  try {
    entries = await awaitWithSignal(filesystem.readDirectory(parent), signal);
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
  const resolved = joinFilesystemPath(
    parent,
    spelled.name,
    filesystem.separator
  );
  try {
    const stats = await awaitWithSignal(filesystem.lstat(resolved), signal);
    return { absolute: resolved, stats };
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    return null;
  }
}

function validateIntermediateSegment(
  stats: EntryStats,
  prefixRelative: string,
  missingReason: string
): ResolveFailure | undefined {
  if (stats.type === "symlink") {
    return failure(
      "symlink",
      `Refusing to follow a symlink at ${prefixRelative}`
    );
  }
  return stats.type === "directory"
    ? undefined
    : failure("missing", missingReason);
}

async function locateRootEntry(
  filesystem: Pick<StorageReader, "lstat">,
  root: string,
  expect: LocateExpectation,
  signal: AbortSignal | undefined
): Promise<ConfinedLocation> {
  try {
    const stats = await awaitWithSignal(filesystem.lstat(root), signal);
    return (
      validateEntryStats(stats, "", expect) ?? { kind: "ok", resolved: root }
    );
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    return failure("missing", expect.missingReason);
  }
}

async function locateWithoutRealpath(
  filesystem: Pick<StorageReader, "lstat" | "readDirectory" | "separator">,
  root: string,
  relativePath: string,
  expect: LocateExpectation,
  signal: AbortSignal | undefined
): Promise<ConfinedLocation> {
  if (relativePath === "") {
    return locateRootEntry(filesystem, root, expect, signal);
  }
  const segments = relativePath.split("/");
  let current = root;
  for (let index = 0; index < segments.length; index += 1) {
    signal?.throwIfAborted();
    const step = await statSegment(
      filesystem,
      current,
      segments[index] as string,
      signal
    );
    if (step === null) {
      return failure("missing", expect.missingReason);
    }
    const invalid =
      index < segments.length - 1
        ? validateIntermediateSegment(
            step.stats,
            segments.slice(0, index + 1).join("/"),
            expect.missingReason
          )
        : validateEntryStats(step.stats, relativePath, expect);
    if (invalid !== undefined) {
      return invalid;
    }
    current = step.absolute;
  }
  return { kind: "ok", resolved: current };
}

async function locateFastConfined(
  filesystem: Pick<StorageReader, "lstat" | "realpath" | "separator"> &
    Pick<WorkspaceFileSystem, "capabilities">,
  root: string,
  relativePath: string,
  expect: LocateExpectation,
  signal: AbortSignal | undefined
): Promise<ConfinedLocation> {
  const absolute =
    relativePath === ""
      ? root
      : joinFilesystemPath(root, relativePath, filesystem.separator);
  let stats: EntryStats;
  try {
    stats = await awaitWithSignal(filesystem.lstat(absolute), signal);
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    const rootFailure = await checkRootFailure(filesystem, root, signal);
    return rootFailure ?? failure("missing", expect.missingReason);
  }
  const invalid = validateEntryStats(stats, relativePath, expect);
  return invalid ?? { kind: "ok", resolved: absolute };
}

async function locateConfined(
  filesystem: Pick<
    StorageReader,
    "lstat" | "readDirectory" | "realpath" | "separator"
  > &
    Pick<WorkspaceFileSystem, "capabilities">,
  root: string,
  relativePath: string,
  expect: LocateExpectation,
  signal?: AbortSignal
): Promise<ConfinedLocation> {
  signal?.throwIfAborted();
  const target = expect.expectedType === "directory" ? "directory" : "File";
  if (relativePath !== "" && !isStoragePath(relativePath)) {
    return failure(
      "escape",
      `Refusing a ${target} path that escapes its Workspace root: ${relativePath}`
    );
  }

  if (isConfinedFileSystem(filesystem)) {
    return locateFastConfined(filesystem, root, relativePath, expect, signal);
  }

  const rootFailure = await checkRootFailure(filesystem, root, signal);
  if (rootFailure !== undefined) {
    return rootFailure;
  }

  if (filesystem.realpath === undefined) {
    return locateWithoutRealpath(
      filesystem,
      root,
      relativePath,
      expect,
      signal
    );
  }

  const absolute =
    relativePath === ""
      ? root
      : await resolveStoredPath(filesystem, root, relativePath, signal);
  if (absolute === null) {
    return failure("missing", expect.missingReason);
  }

  let stats: EntryStats;
  try {
    stats = await awaitWithSignal(filesystem.lstat(absolute), signal);
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    return failure("missing", expect.missingReason);
  }
  const invalid = validateEntryStats(stats, relativePath, expect);
  if (invalid !== undefined) {
    return invalid;
  }

  let resolved: string;
  try {
    resolved = await awaitWithSignal(filesystem.realpath(absolute), signal);
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    return failure("missing", expect.missingReason);
  }
  if (!isFilesystemPathWithin(root, resolved, filesystem.separator)) {
    return failure(
      "escape",
      `Refusing a ${target} that resolves outside its Workspace root: ${relativePath}`
    );
  }
  return { kind: "ok", resolved };
}

async function resolvePathBytes(
  filesystem: StorageReader & Pick<WorkspaceFileSystem, "capabilities">,
  root: string,
  path: string,
  signal?: AbortSignal
): Promise<
  | {
      readonly bytes: Uint8Array;
      readonly kind: "bytes";
      readonly resolved: string;
    }
  | ResolveFailure
> {
  const located = await locateConfined(
    filesystem,
    root,
    path,
    {
      expectedType: "file",
      missingReason: `${path} is no longer present in the Workspace source`,
      nonMatchingReason: `${path} is no longer a regular file`,
    },
    signal
  );
  if (located.kind === "failure") {
    return located;
  }
  try {
    return {
      bytes: await awaitWithSignal(
        filesystem.readFile(located.resolved),
        signal
      ),
      kind: "bytes",
      resolved: located.resolved,
    };
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    return failure(
      "read-error",
      `Could not read ${path} (${errorCode(error)})`
    );
  }
}

function contentKindFor(
  issue: ResolveFailure["issue"]
): "stale" | "unavailable" | "unreadable" {
  // biome-ignore lint/style/useDefaultSwitchClause: All members of the discriminated union are handled; keep TypeScript exhaustiveness checking.
  switch (issue) {
    case "missing":
    case "not-regular":
      return "stale";
    case "root-unavailable":
      return "unavailable";
    case "escape":
    case "root-unreadable":
    case "symlink":
    case "read-error":
      return "unreadable";
  }
}

function saveKindFor(issue: ResolveFailure["issue"]): "stale" | "failed" {
  // biome-ignore lint/style/useDefaultSwitchClause: All members of the discriminated union are handled; keep TypeScript exhaustiveness checking.
  switch (issue) {
    case "missing":
    case "not-regular":
    case "symlink":
      return "stale";
    case "escape":
    case "root-unavailable":
    case "root-unreadable":
    case "read-error":
      return "failed";
  }
}

async function resolveConfinedRealpath(
  filesystem: Pick<StorageReader, "realpath" | "separator"> &
    Pick<WorkspaceFileSystem, "capabilities">,
  root: string,
  absolute: string,
  label: string,
  relativePath: string,
  signal: AbortSignal | undefined
): Promise<string> {
  if (isConfinedFileSystem(filesystem) || filesystem.realpath === undefined) {
    return absolute;
  }
  const resolved = await awaitWithSignal(filesystem.realpath(absolute), signal);
  if (!isFilesystemPathWithin(root, resolved, filesystem.separator)) {
    throw new InvalidWorkspaceInputError(
      `Refusing a ${label} that resolves outside its Workspace root: ${relativePath}`
    );
  }
  return resolved;
}

async function runWriteOp(
  path: string,
  operation: () => Promise<void>,
  signal: AbortSignal | undefined
): Promise<void> {
  try {
    signal?.throwIfAborted();
    await awaitWithSignal(operation(), signal);
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    if (error instanceof StorageApplicationError) {
      return;
    }
    throw new WorkspaceSourceUnavailableError(
      `Could not write ${path} (${errorCode(error)})`,
      { cause: error }
    );
  }
}

async function walkWriteParent<Ref extends object>(
  filesystem: WorkspaceFileSystem<Ref>,
  root: string,
  parentSegments: readonly string[],
  signal: AbortSignal | undefined
): Promise<{ readonly current: string; readonly missingFrom: number }> {
  let current = root;
  for (let index = 0; index < parentSegments.length; index += 1) {
    signal?.throwIfAborted();
    const segment = parentSegments[index] as string;
    const prefix = parentSegments.slice(0, index + 1).join("/");
    const step = await statSegment(filesystem, current, segment, signal);
    if (step === null) {
      return { current, missingFrom: index };
    }
    if (step.stats.type === "symlink") {
      throw new InvalidWorkspaceInputError(
        `Refusing to follow a symlink at ${prefix}`
      );
    }
    if (step.stats.type !== "directory") {
      throw new InvalidWorkspaceInputError(
        `Parent ${prefix} is not a directory`
      );
    }
    current = await resolveConfinedRealpath(
      filesystem,
      root,
      step.absolute,
      "directory",
      prefix,
      signal
    );
  }
  return { current, missingFrom: parentSegments.length };
}

function storageWriterOf<Ref extends object>(
  filesystem: WorkspaceFileSystem<Ref>
): StorageWriter["writeFile"] | undefined {
  const candidate = (filesystem as Partial<StorageWriter>).writeFile;
  return typeof candidate === "function"
    ? candidate.bind(filesystem)
    : undefined;
}

async function writeConfinedBytes<Ref extends object>(
  filesystem: WorkspaceFileSystem<Ref>,
  root: string,
  path: string,
  bytes: Uint8Array,
  sourceKind: string,
  signal: AbortSignal | undefined
): Promise<void> {
  const rootFailure = await checkRootFailure(filesystem, root, signal);
  if (rootFailure !== undefined) {
    throw new WorkspaceSourceUnavailableError(rootFailure.reason, {
      issue:
        rootFailure.issue === "root-unavailable" ? "unavailable" : "unreadable",
    });
  }

  const segments = path.split("/");
  const fileName = segments.at(-1) as string;
  const parentSegments = segments.slice(0, -1);
  const { current, missingFrom } = await walkWriteParent(
    filesystem,
    root,
    parentSegments,
    signal
  );

  const writeFile = storageWriterOf(filesystem);

  if (missingFrom < parentSegments.length) {
    if (!writeFile) {
      throw new InvalidWorkspaceInputError(
        `Parent directory does not exist for ${path}`
      );
    }
    let destination = current;
    for (let index = missingFrom; index < parentSegments.length; index += 1) {
      destination = joinFilesystemPath(
        destination,
        parentSegments[index] as string,
        filesystem.separator
      );
    }
    destination = joinFilesystemPath(
      destination,
      fileName,
      filesystem.separator
    );
    await runWriteOp(path, () => writeFile(destination, bytes), signal);
    return;
  }

  const existing = await statSegment(filesystem, current, fileName, signal);
  if (existing !== null) {
    if (existing.stats.type === "symlink") {
      throw new InvalidWorkspaceInputError(
        `Refusing to follow a symlink at ${path}`
      );
    }
    if (existing.stats.type !== "file") {
      throw new InvalidWorkspaceInputError(`${path} is not a regular file`);
    }
    const target = await resolveConfinedRealpath(
      filesystem,
      root,
      existing.absolute,
      "File",
      path,
      signal
    );
    await runWriteOp(path, () => filesystem.replaceFile(target, bytes), signal);
    return;
  }

  const destination = joinFilesystemPath(
    current,
    fileName,
    filesystem.separator
  );
  if (filesystem.createFile) {
    const { createFile } = filesystem;
    await runWriteOp(path, () => createFile(destination, bytes), signal);
    return;
  }
  if (writeFile) {
    await runWriteOp(path, () => writeFile(destination, bytes), signal);
    return;
  }
  throw new WorkspaceSourceUnsupportedError(sourceKind, "writing files");
}
