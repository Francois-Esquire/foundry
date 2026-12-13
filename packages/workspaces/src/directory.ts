import type {
  DirectoryEntry,
  EntryStats,
  StorageObserver,
  StorageReader,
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
  isPermissionError,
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
        throwLocateFailure(read);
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
    if (isSignalAbort(error, signal) || isPermissionError(error)) {
      throw error;
    }
  }
  let entries: readonly DirectoryEntry[];
  try {
    entries = await awaitWithSignal(filesystem.readDirectory(parent), signal);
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
  const resolved = joinFilesystemPath(
    parent,
    spelled.name,
    filesystem.separator
  );
  try {
    const stats = await awaitWithSignal(filesystem.lstat(resolved), signal);
    return { absolute: resolved, stats };
  } catch (error) {
    if (isSignalAbort(error, signal) || isPermissionError(error)) {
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

function inspectFailure(
  error: unknown,
  relativePath: string,
  missingReason: string
): ResolveFailure {
  if (isPermissionError(error)) {
    return failure(
      "read-error",
      `Could not inspect ${relativePath || "."} (${errorCode(error)})`
    );
  }
  return failure("missing", missingReason);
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
    return inspectFailure(error, "", expect.missingReason);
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
    let step: { readonly absolute: string; readonly stats: EntryStats } | null;
    try {
      step = await statSegment(
        filesystem,
        current,
        segments[index] as string,
        signal
      );
    } catch (error) {
      if (isSignalAbort(error, signal)) {
        throw error;
      }
      return failure(
        "read-error",
        `Could not inspect ${relativePath} (${errorCode(error)})`
      );
    }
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
    return (
      rootFailure ?? inspectFailure(error, relativePath, expect.missingReason)
    );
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

  let absolute: string | null;
  try {
    absolute =
      relativePath === ""
        ? root
        : await resolveStoredPath(filesystem, root, relativePath, signal);
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    return failure(
      "read-error",
      `Could not inspect ${relativePath} (${errorCode(error)})`
    );
  }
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
    return inspectFailure(error, relativePath, expect.missingReason);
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
    return inspectFailure(error, relativePath, expect.missingReason);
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

function throwLocateFailure(issue: ResolveFailure): never {
  if (issue.issue === "root-unavailable") {
    throw new WorkspaceSourceUnavailableError(issue.reason, {
      issue: "unavailable",
    });
  }
  if (issue.issue === "root-unreadable" || issue.issue === "read-error") {
    throw new WorkspaceSourceUnavailableError(issue.reason, {
      issue: "unreadable",
    });
  }
  throw new InvalidWorkspaceInputError(issue.reason);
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
      throw error;
    }
    throw new WorkspaceSourceUnavailableError(
      `Could not write ${path} (${errorCode(error)})`,
      { cause: error }
    );
  }
}

async function createConfinedSegment<Ref extends object>(
  filesystem: WorkspaceFileSystem<Ref>,
  parentDir: string,
  segment: string,
  prefix: string,
  sourceKind: string,
  signal: AbortSignal | undefined
): Promise<void> {
  if (!filesystem.createDirectory) {
    throw new WorkspaceSourceUnsupportedError(
      sourceKind,
      "creating directories"
    );
  }
  const nextDir = joinFilesystemPath(parentDir, segment, filesystem.separator);
  try {
    signal?.throwIfAborted();
    await awaitWithSignal(filesystem.createDirectory(nextDir), signal);
  } catch (error) {
    if (isSignalAbort(error, signal)) {
      throw error;
    }
    if (errorCode(error) !== "EEXIST") {
      throw new WorkspaceSourceUnavailableError(
        `Could not create directory ${prefix} (${errorCode(error)})`,
        { cause: error }
      );
    }
  }
}

async function ensureConfinedDirectory<Ref extends object>(
  filesystem: WorkspaceFileSystem<Ref>,
  root: string,
  parentPath: string,
  sourceKind: string,
  signal: AbortSignal | undefined
): Promise<string> {
  const locatedRoot = await locateConfined(
    filesystem,
    root,
    "",
    {
      expectedType: "directory",
      missingReason: "Workspace root is unavailable",
      nonMatchingReason: "Workspace root is not a directory",
    },
    signal
  );
  if (locatedRoot.kind === "failure") {
    throwLocateFailure(locatedRoot);
  }
  if (parentPath === "") {
    return locatedRoot.resolved;
  }

  let current = locatedRoot.resolved;
  const segments = parentPath.split("/");
  for (let index = 0; index < segments.length; index += 1) {
    signal?.throwIfAborted();
    const segment = segments[index] as string;
    const prefix = segments.slice(0, index + 1).join("/");
    const expect: LocateExpectation = {
      expectedType: "directory",
      missingReason: `Parent directory ${prefix} does not exist`,
      nonMatchingReason: `Parent ${prefix} is not a directory`,
    };
    let located = await locateConfined(
      filesystem,
      root,
      prefix,
      expect,
      signal
    );
    if (located.kind === "failure") {
      if (located.issue !== "missing") {
        throwLocateFailure(located);
      }
      await createConfinedSegment(
        filesystem,
        current,
        segment,
        prefix,
        sourceKind,
        signal
      );
      located = await locateConfined(filesystem, root, prefix, expect, signal);
      if (located.kind === "failure") {
        throwLocateFailure(located);
      }
    }
    current = located.resolved;
  }
  return current;
}

async function writeConfinedBytes<Ref extends object>(
  filesystem: WorkspaceFileSystem<Ref>,
  root: string,
  path: string,
  bytes: Uint8Array,
  sourceKind: string,
  signal: AbortSignal | undefined
): Promise<void> {
  const slash = path.lastIndexOf("/");
  const parentPath = slash < 0 ? "" : path.slice(0, slash);
  const fileName = path.slice(slash + 1);
  const parentDir = await ensureConfinedDirectory(
    filesystem,
    root,
    parentPath,
    sourceKind,
    signal
  );

  const located = await locateConfined(
    filesystem,
    root,
    path,
    {
      expectedType: "file",
      missingReason: `${path} does not exist`,
      nonMatchingReason: `${path} is not a regular file`,
    },
    signal
  );
  if (located.kind === "ok") {
    await runWriteOp(
      path,
      () => filesystem.replaceFile(located.resolved, bytes),
      signal
    );
    return;
  }
  if (located.issue !== "missing") {
    throwLocateFailure(located);
  }

  const { createFile } = filesystem;
  if (!createFile) {
    throw new WorkspaceSourceUnsupportedError(sourceKind, "creating files");
  }
  const destination = joinFilesystemPath(
    parentDir,
    fileName,
    filesystem.separator
  );
  await runWriteOp(
    path,
    () => createFile.call(filesystem, destination, bytes),
    signal
  );
}
