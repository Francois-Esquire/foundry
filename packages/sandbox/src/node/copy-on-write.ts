import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  realpath,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { SandboxError } from "../errors";
import { assertNotAborted } from "../sandbox-adapter";
import {
  assertPositiveLimit,
  assertSafeRelativePath,
  type CopyOnWriteDiff,
  type CopyOnWriteDiffOptions,
  type CopyOnWriteExtractOptions,
  type CopyOnWriteStageOptions,
  type CopyOnWriteStrategy,
  compileExclusions,
  DEFAULT_TRANSFER_CONCURRENCY,
  runBoundedPool,
  type StagedCopyOnWrite,
} from "../transfer";
import {
  couldMatchIncludePrefixes,
  hasAnyGitignore,
  type IgnoreScope,
  isManifestPathExcluded,
  matchesIncludePrefixes,
  readRootIgnoreScopes,
  resolveChildScopes,
  shouldSkipFilteredEntry,
} from "./cow-ignore";
import {
  compareHandlesByContent,
  hashHandleSha256,
  isWithin,
  openContainedFile,
  readContainedDirectory,
  readContainedLink,
  readHandleBounded,
  writeHandleBytes,
} from "./safe-fs";

const execFileAsync = promisify(execFile);

async function resolveCanonicalPath(target: string): Promise<string> {
  const resolved = resolve(target);
  const walkUp = async (current: string): Promise<string> => {
    try {
      const realAncestor = await realpath(current);
      const tail = relative(current, resolved);
      return tail === "" ? realAncestor : join(realAncestor, tail);
    } catch {
      const parent = dirname(current);
      if (parent === current) {
        return resolved;
      }
      return walkUp(parent);
    }
  };
  return walkUp(resolved);
}

function defaultCopyOnWriteStrategy(): CopyOnWriteStrategy {
  if (process.platform === "darwin") {
    return "clonefile";
  }
  if (process.platform === "linux") {
    return "reflink";
  }
  return "copy";
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function runCp(
  args: readonly string[],
  signal?: AbortSignal
): Promise<void> {
  await execFileAsync("cp", [...args], {
    ...(signal === undefined ? {} : { signal }),
  });
}

function nativeClonePlan(
  source: string,
  destination: string
):
  | { readonly args: readonly string[]; readonly strategy: CopyOnWriteStrategy }
  | undefined {
  if (process.platform === "darwin") {
    return {
      args: ["-c", "-R", source, destination],
      strategy: "clonefile",
    };
  }
  if (process.platform === "linux") {
    return {
      args: ["--reflink=always", "-a", source, destination],
      strategy: "reflink",
    };
  }
  return undefined;
}

async function tryNativeCloneDirectory(
  source: string,
  destination: string,
  signal?: AbortSignal
): Promise<CopyOnWriteStrategy | undefined> {
  const plan = nativeClonePlan(source, destination);
  if (plan === undefined) {
    return undefined;
  }
  try {
    await runCp(plan.args, signal);
    return plan.strategy;
  } catch (error: unknown) {
    assertNotAborted(signal, "copy-on-write staging was cancelled");
    await rm(destination, { force: true, recursive: true }).catch(
      () => undefined
    );
    if (isAbortError(error)) {
      // biome-ignore lint/style/useErrorCause: SandboxError accepts ErrorOptions as its third argument.
      throw new SandboxError(
        "cancelled",
        "copy-on-write staging was cancelled",
        { cause: error }
      );
    }
    return undefined;
  }
}

async function cloneDirectory(
  source: string,
  destination: string,
  signal?: AbortSignal
): Promise<CopyOnWriteStrategy> {
  assertNotAborted(signal, "copy-on-write staging was cancelled");
  const native = await tryNativeCloneDirectory(source, destination, signal);
  if (native !== undefined) {
    return native;
  }
  await cp(source, destination, {
    preserveTimestamps: true,
    recursive: true,
    verbatimSymlinks: true,
  });
  return "copy";
}

const COPY_CHUNK_BYTES = 64 * 1024;

async function cloneSingleFile(
  sourceRoot: string,
  rel: string,
  destination: string,
  isSymlink: boolean,
  signal?: AbortSignal
): Promise<CopyOnWriteStrategy | undefined> {
  assertNotAborted(signal, "copy-on-write staging was cancelled");
  if (isSymlink) {
    const target = await readContainedLink(sourceRoot, rel);
    await symlink(target, destination);
    return undefined;
  }
  const srcHandle = await openContainedFile(sourceRoot, rel);
  let dstHandle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const srcStat = await srcHandle.stat();
    dstHandle = await open(
      destination,
      // biome-ignore lint/suspicious/noBitwiseOperators: POSIX open flags require a bitmask to create a fresh regular file without following symlinks.
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        fsConstants.O_NOFOLLOW,
      0o600
    );
    const buffer = new Uint8Array(COPY_CHUNK_BYTES);
    let reading = true;
    while (reading) {
      assertNotAborted(signal, "copy-on-write staging was cancelled");
      const { bytesRead } = await srcHandle.read(
        buffer,
        0,
        buffer.byteLength,
        null
      );
      if (bytesRead === 0) {
        reading = false;
      } else {
        await writeHandleBytes(dstHandle, buffer.subarray(0, bytesRead), rel);
      }
    }
    if (process.platform !== "win32") {
      // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode mask preserves source file permission bits.
      await dstHandle.chmod(srcStat.mode & 0o777);
    }
    await dstHandle.utimes(srcStat.atime, srcStat.mtime).catch(() => undefined);
    return "copy";
  } catch (error: unknown) {
    await dstHandle?.close().catch(() => undefined);
    dstHandle = undefined;
    await rm(destination, { force: true }).catch(() => undefined);
    throw error;
  } finally {
    await dstHandle?.close().catch(() => undefined);
    await srcHandle.close().catch(() => undefined);
  }
}

interface PendingCopyTask {
  readonly dstPath: string;
  readonly isSymlink: boolean;
  readonly rel: string;
}

async function cloneFiltered(
  sourceRoot: string,
  destRoot: string,
  isExcluded: (relativePath: string) => boolean,
  options: {
    readonly hasExclusions: boolean;
    readonly respectGitignore: boolean;
    readonly rootScopes: readonly IgnoreScope[];
    readonly signal?: AbortSignal;
  }
): Promise<{
  readonly scopes: readonly IgnoreScope[];
  readonly strategy: CopyOnWriteStrategy;
}> {
  await mkdir(destRoot, { recursive: true });
  let strategy: CopyOnWriteStrategy = defaultCopyOnWriteStrategy();
  const discoveredScopes: IgnoreScope[] = [...options.rootScopes];
  const fileTasks: PendingCopyTask[] = [];

  const recordStrategy = (used: CopyOnWriteStrategy | undefined): void => {
    if (used === "copy") {
      strategy = "copy";
    }
  };

  const copyDirFiltered = async (
    currentRel: string,
    srcDir: string,
    dstDir: string,
    scopes: readonly IgnoreScope[],
    applyGitignore: boolean
  ): Promise<void> => {
    assertNotAborted(options.signal, "copy-on-write staging was cancelled");
    const entries = await readContainedDirectory(sourceRoot, srcDir);
    for (const entry of entries) {
      const rel =
        currentRel === "" ? entry.name : `${currentRel}/${entry.name}`;
      const isDir = entry.isDirectory();
      if (
        shouldSkipFilteredEntry(rel, isDir, isExcluded, applyGitignore, scopes)
      ) {
        continue;
      }
      const srcPath = join(srcDir, entry.name);
      const dstPath = join(dstDir, entry.name);
      if (isDir) {
        await copySubdirFiltered(
          entry.name,
          rel,
          srcPath,
          dstPath,
          scopes,
          applyGitignore
        );
        continue;
      }
      if (entry.isSymbolicLink()) {
        fileTasks.push({ dstPath, isSymlink: true, rel });
      } else if (entry.isFile()) {
        fileTasks.push({ dstPath, isSymlink: false, rel });
      }
    }
  };

  const copySubdirFiltered = async (
    name: string,
    rel: string,
    srcPath: string,
    dstPath: string,
    scopes: readonly IgnoreScope[],
    applyGitignore: boolean
  ): Promise<void> => {
    if (name === ".git") {
      if (!options.hasExclusions) {
        recordStrategy(await cloneDirectory(srcPath, dstPath, options.signal));
        return;
      }
      await mkdir(dstPath, { recursive: true });
      await copyDirFiltered(rel, srcPath, dstPath, [], false);
      return;
    }
    await mkdir(dstPath, { recursive: true });
    const nextScopes = await resolveChildScopes(
      sourceRoot,
      rel,
      scopes,
      applyGitignore,
      discoveredScopes,
      options.signal
    );
    await copyDirFiltered(rel, srcPath, dstPath, nextScopes, applyGitignore);
  };

  await copyDirFiltered(
    "",
    sourceRoot,
    destRoot,
    options.rootScopes,
    options.respectGitignore
  );

  await runBoundedPool(
    fileTasks,
    {
      concurrency: DEFAULT_TRANSFER_CONCURRENCY,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
    async (task) => {
      recordStrategy(
        await cloneSingleFile(
          sourceRoot,
          task.rel,
          task.dstPath,
          task.isSymlink,
          options.signal
        )
      );
    }
  );

  return { scopes: discoveredScopes, strategy };
}

interface WalkedEntry {
  readonly kind: "file" | "symlink";
  readonly size: bigint;
}

type ManifestEntry =
  | { readonly kind: "file"; readonly sha256: string; readonly size: bigint }
  | { readonly kind: "symlink"; readonly target: string };

type StageBaseline =
  | { readonly kind: "directory"; readonly path: string }
  | {
      readonly entries: ReadonlyMap<string, ManifestEntry>;
      readonly kind: "manifest";
    };

async function walkTree(
  root: string,
  options: {
    readonly isExcluded: (relativePath: string, isDir: boolean) => boolean;
    readonly includePrefixes?: readonly string[];
    readonly signal?: AbortSignal;
  }
): Promise<Map<string, WalkedEntry>> {
  const result = new Map<string, WalkedEntry>();

  const recordEntry = async (rel: string, fullPath: string): Promise<void> => {
    if (!matchesIncludePrefixes(rel, options.includePrefixes)) {
      return;
    }
    const info = await lstat(fullPath, { bigint: true });
    if (info.isSymbolicLink()) {
      result.set(rel, { kind: "symlink", size: info.size });
    } else if (info.isFile()) {
      result.set(rel, { kind: "file", size: info.size });
    }
  };

  const visit = async (currentRel: string, dirPath: string): Promise<void> => {
    assertNotAborted(options.signal, "copy-on-write diff was cancelled");
    const entries = await readContainedDirectory(root, dirPath);
    for (const entry of entries) {
      const rel =
        currentRel === "" ? entry.name : `${currentRel}/${entry.name}`;
      const isDir = entry.isDirectory();
      if (options.isExcluded(rel, isDir)) {
        continue;
      }
      const fullPath = join(dirPath, entry.name);
      if (isDir) {
        if (couldMatchIncludePrefixes(rel, options.includePrefixes)) {
          await visit(rel, fullPath);
        }
      } else {
        await recordEntry(rel, fullPath);
      }
    }
  };

  await visit("", root);
  return result;
}

async function captureBaselineManifest(
  workPath: string,
  signal?: AbortSignal
): Promise<ReadonlyMap<string, ManifestEntry>> {
  const entries = await walkTree(workPath, {
    isExcluded: () => false,
    ...(signal === undefined ? {} : { signal }),
  });
  const manifest = new Map<string, ManifestEntry>();
  for (const [rel, entry] of entries) {
    assertNotAborted(signal, "copy-on-write staging was cancelled");
    if (entry.kind === "symlink") {
      manifest.set(rel, {
        kind: "symlink",
        target: await readContainedLink(workPath, rel),
      });
    } else {
      const handle = await openContainedFile(workPath, rel);
      try {
        manifest.set(rel, {
          kind: "file",
          sha256: await hashHandleSha256(handle, signal),
          size: entry.size,
        });
      } finally {
        await handle.close().catch(() => undefined);
      }
    }
  }
  return manifest;
}

async function captureStageBaseline(
  workPath: string,
  basePath: string,
  strategy: CopyOnWriteStrategy,
  signal?: AbortSignal
): Promise<StageBaseline> {
  if (strategy === "clonefile" || strategy === "reflink") {
    const native = await tryNativeCloneDirectory(workPath, basePath, signal);
    if (native !== undefined) {
      return { kind: "directory", path: basePath };
    }
  }
  return {
    entries: await captureBaselineManifest(workPath, signal),
    kind: "manifest",
  };
}

async function directoryEntryModified(
  rel: string,
  baseRoot: string,
  workRoot: string,
  baseEntry: WalkedEntry,
  workEntry: WalkedEntry,
  signal?: AbortSignal
): Promise<boolean> {
  if (baseEntry.kind !== workEntry.kind) {
    return true;
  }
  if (baseEntry.kind === "symlink") {
    const [a, b] = await Promise.all([
      readContainedLink(baseRoot, rel),
      readContainedLink(workRoot, rel),
    ]);
    return a !== b;
  }
  if (baseEntry.size !== workEntry.size) {
    return true;
  }
  const baseHandle = await openContainedFile(baseRoot, rel);
  let workHandle: Awaited<ReturnType<typeof openContainedFile>> | undefined;
  try {
    workHandle = await openContainedFile(workRoot, rel);
    return !(await compareHandlesByContent(baseHandle, workHandle, signal));
  } finally {
    await Promise.all([
      baseHandle.close().catch(() => undefined),
      workHandle?.close().catch(() => undefined),
    ]);
  }
}

async function manifestEntryModified(
  rel: string,
  workRoot: string,
  baseEntry: ManifestEntry,
  workEntry: WalkedEntry,
  signal?: AbortSignal
): Promise<boolean> {
  if (baseEntry.kind !== workEntry.kind) {
    return true;
  }
  if (baseEntry.kind === "symlink") {
    return (await readContainedLink(workRoot, rel)) !== baseEntry.target;
  }
  if (baseEntry.size !== workEntry.size) {
    return true;
  }
  const handle = await openContainedFile(workRoot, rel);
  try {
    return (await hashHandleSha256(handle, signal)) !== baseEntry.sha256;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

interface DiffWalkOptions {
  readonly includePrefixes?: readonly string[];
  readonly isExcluded: (relativePath: string, isDir: boolean) => boolean;
  readonly signal?: AbortSignal;
}

interface DiffSets {
  readonly added: string[];
  readonly deleted: string[];
  readonly modified: string[];
  readonly stagedEntries: ReadonlyMap<string, WalkedEntry>;
}

async function diffAgainstDirectory(
  baseRoot: string,
  workPath: string,
  options: DiffWalkOptions
): Promise<DiffSets> {
  const [baseEntries, stagedEntries] = await Promise.all([
    walkTree(baseRoot, options),
    walkTree(workPath, options),
  ]);
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const [rel, stagedEntry] of stagedEntries) {
    assertNotAborted(options.signal, "copy-on-write diff was cancelled");
    const baseEntry = baseEntries.get(rel);
    if (baseEntry === undefined) {
      added.push(rel);
    } else if (
      await directoryEntryModified(
        rel,
        baseRoot,
        workPath,
        baseEntry,
        stagedEntry,
        options.signal
      )
    ) {
      modified.push(rel);
    }
  }
  for (const rel of baseEntries.keys()) {
    if (!stagedEntries.has(rel)) {
      deleted.push(rel);
    }
  }
  return { added, deleted, modified, stagedEntries };
}

async function diffAgainstManifest(
  manifest: ReadonlyMap<string, ManifestEntry>,
  workPath: string,
  options: DiffWalkOptions
): Promise<DiffSets> {
  const stagedEntries = await walkTree(workPath, options);
  const baseEntries = new Map<string, ManifestEntry>();
  for (const [rel, entry] of manifest) {
    if (
      !isManifestPathExcluded(rel, options.isExcluded) &&
      matchesIncludePrefixes(rel, options.includePrefixes)
    ) {
      baseEntries.set(rel, entry);
    }
  }
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  for (const [rel, stagedEntry] of stagedEntries) {
    assertNotAborted(options.signal, "copy-on-write diff was cancelled");
    const baseEntry = baseEntries.get(rel);
    if (baseEntry === undefined) {
      added.push(rel);
    } else if (
      await manifestEntryModified(
        rel,
        workPath,
        baseEntry,
        stagedEntry,
        options.signal
      )
    ) {
      modified.push(rel);
    }
  }
  for (const rel of baseEntries.keys()) {
    if (!stagedEntries.has(rel)) {
      deleted.push(rel);
    }
  }
  return { added, deleted, modified, stagedEntries };
}

function computeDiffSets(
  baseline: StageBaseline,
  workPath: string,
  options: DiffWalkOptions
): Promise<DiffSets> {
  return baseline.kind === "directory"
    ? diffAgainstDirectory(baseline.path, workPath, options)
    : diffAgainstManifest(baseline.entries, workPath, options);
}

const PRIVATE_DIR_MODE = 0o700;
const STICKY_BIT_MASK = 0o1000;
const GROUP_OR_WORLD_WRITE_MASK = 0o022;

async function assertSafeStagingRoot(stagingRoot: string): Promise<void> {
  const info = await lstat(stagingRoot);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new SandboxError(
      "invalid_contract",
      `copy-on-write stagingRoot must be a real directory: ${stagingRoot}`
    );
  }
  if (typeof process.getuid !== "function") {
    return;
  }
  // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode bitmask checks sticky bit.
  const isSticky = (info.mode & STICKY_BIT_MASK) !== 0;
  // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode bitmask checks group-writable and world-writable bits.
  const isGroupOrWorldWritable = (info.mode & GROUP_OR_WORLD_WRITE_MASK) !== 0;
  const isRootSticky = info.uid === 0 && isSticky;
  const isOwnedPrivate =
    info.uid === process.getuid() && !isGroupOrWorldWritable;
  if (!(isRootSticky || isOwnedPrivate)) {
    throw new SandboxError(
      "invalid_contract",
      `copy-on-write stagingRoot must be owned by the current user and not group- or world-writable: ${stagingRoot}`
    );
  }
}

export async function stageCopyOnWrite(
  sourcePath: string,
  options?: CopyOnWriteStageOptions
): Promise<StagedCopyOnWrite> {
  assertNotAborted(options?.signal, "copy-on-write staging was cancelled");
  const source = await realpath(resolve(sourcePath));
  const sourceStats = await stat(source);
  if (!sourceStats.isDirectory()) {
    throw new SandboxError(
      "invalid_contract",
      `copy-on-write source must be a directory: ${sourcePath}`
    );
  }

  const baseStagingRoot =
    options?.stagingRoot === undefined
      ? tmpdir()
      : resolve(options.stagingRoot);
  const canonicalStagingRoot = await resolveCanonicalPath(baseStagingRoot);
  if (isWithin(source, canonicalStagingRoot)) {
    throw new SandboxError(
      "invalid_contract",
      "copy-on-write stagingRoot cannot be inside the source directory"
    );
  }
  await mkdir(baseStagingRoot, { mode: PRIVATE_DIR_MODE, recursive: true });
  const resolvedStagingRoot = await realpath(baseStagingRoot);
  if (isWithin(source, resolvedStagingRoot)) {
    throw new SandboxError(
      "invalid_contract",
      "copy-on-write stagingRoot cannot be inside the source directory"
    );
  }
  await assertSafeStagingRoot(resolvedStagingRoot);
  const stageContainerDir = await mkdtemp(join(resolvedStagingRoot, "cow-"));
  const workPath = join(stageContainerDir, "work");
  const basePath = join(stageContainerDir, "base");

  const exclude = options?.exclude;
  const hasExclusions = exclude !== undefined && exclude.length > 0;
  const respectGitignore = options?.respectGitignore ?? true;
  let strategy: CopyOnWriteStrategy;
  let baseline: StageBaseline;
  let stagedIgnoreScopes: readonly IgnoreScope[] = [];
  try {
    await chmod(stageContainerDir, PRIVATE_DIR_MODE);
    const rootScopes = respectGitignore
      ? await readRootIgnoreScopes(source, options?.signal)
      : [];
    const needsFilter =
      hasExclusions ||
      rootScopes.length > 0 ||
      (respectGitignore && (await hasAnyGitignore(source, options?.signal)));
    if (needsFilter) {
      ({ scopes: stagedIgnoreScopes, strategy } = await cloneFiltered(
        source,
        workPath,
        compileExclusions(exclude),
        {
          hasExclusions,
          respectGitignore,
          rootScopes,
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        }
      ));
    } else {
      strategy = await cloneDirectory(source, workPath, options?.signal);
    }
    baseline = await captureStageBaseline(
      workPath,
      basePath,
      strategy,
      options?.signal
    );
  } catch (error: unknown) {
    await rm(stageContainerDir, { force: true, recursive: true }).catch(
      () => undefined
    );
    throw error;
  }

  let disposed = false;
  let disposePromise: Promise<void> | undefined;
  const assertNotDisposed = (): void => {
    if (disposed || disposePromise !== undefined) {
      throw new SandboxError(
        "invalid_transition",
        "copy-on-write mount has already been disposed"
      );
    }
  };

  const readStagedFile = async (
    relativePath: string,
    readOptions?: {
      readonly maxBytes?: number;
      readonly onLimitExceeded?: (bytes: number) => SandboxError;
      readonly signal?: AbortSignal;
    }
  ): Promise<Uint8Array> => {
    assertNotDisposed();
    const handle = await openContainedFile(workPath, relativePath);
    try {
      return await readHandleBounded(handle, {
        cancelMessage: "copy-on-write read was cancelled",
        ...(readOptions?.maxBytes === undefined
          ? {}
          : { maxBytes: readOptions.maxBytes }),
        onLimitExceeded:
          readOptions?.onLimitExceeded ??
          ((bytes) =>
            new SandboxError(
              "invalid_contract",
              `copy-on-write read size (${String(bytes)} bytes) exceeds maxBytes limit (${String(readOptions?.maxBytes)})`
            )),
        ...(readOptions?.signal === undefined
          ? {}
          : { signal: readOptions.signal }),
      });
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

  return Object.freeze({
    async diff(diffOptions?: CopyOnWriteDiffOptions): Promise<CopyOnWriteDiff> {
      assertNotDisposed();
      assertNotAborted(diffOptions?.signal, "copy-on-write diff was cancelled");
      const combinedExcludes = [
        ...(exclude ?? []),
        ...(diffOptions?.exclude ?? []),
      ];
      const isPatternExcluded = compileExclusions(combinedExcludes);
      const isExcluded = (relativePath: string, isDir: boolean): boolean =>
        shouldSkipFilteredEntry(
          relativePath,
          isDir,
          isPatternExcluded,
          respectGitignore,
          stagedIgnoreScopes
        );
      const includePrefixes = diffOptions?.include?.map(assertSafeRelativePath);
      const { added, deleted, modified, stagedEntries } = await computeDiffSets(
        baseline,
        workPath,
        {
          ...(includePrefixes === undefined ? {} : { includePrefixes }),
          isExcluded,
          ...(diffOptions?.signal === undefined
            ? {}
            : { signal: diffOptions.signal }),
        }
      );

      added.sort();
      modified.sort();
      deleted.sort();

      const changed = [...added, ...modified].sort();
      const filesToExtract = changed.filter(
        (rel) => stagedEntries.get(rel)?.kind === "file"
      );
      const extractChanged = async (
        extractOptions?: CopyOnWriteExtractOptions
      ): Promise<Readonly<Record<string, Uint8Array>>> => {
        assertNotDisposed();
        assertPositiveLimit("maxFiles", extractOptions?.maxFiles);
        assertPositiveLimit("maxBytes", extractOptions?.maxBytes);
        assertNotAborted(
          extractOptions?.signal,
          "copy-on-write extract was cancelled"
        );
        const maxFiles = extractOptions?.maxFiles;
        if (maxFiles !== undefined && filesToExtract.length > maxFiles) {
          throw new SandboxError(
            "invalid_contract",
            `copy-on-write extract file count (${String(filesToExtract.length)}) exceeds maxFiles limit (${String(maxFiles)})`,
            { details: { count: filesToExtract.length, maxFiles } }
          );
        }
        const extracted: Record<string, Uint8Array> = {};
        let totalBytes = 0;
        const maxBytes = extractOptions?.maxBytes;
        for (const rel of filesToExtract) {
          assertNotAborted(
            extractOptions?.signal,
            "copy-on-write extract was cancelled"
          );
          const remaining =
            maxBytes === undefined ? undefined : maxBytes - totalBytes;
          const bytes = await readStagedFile(rel, {
            ...(remaining === undefined ? {} : { maxBytes: remaining }),
            onLimitExceeded: (fileBytes) =>
              new SandboxError(
                "invalid_contract",
                `copy-on-write extract size (${String(totalBytes + fileBytes)} bytes) exceeds maxBytes limit (${String(maxBytes)})`,
                {
                  details: { maxBytes, totalBytes: totalBytes + fileBytes },
                }
              ),
            ...(extractOptions?.signal === undefined
              ? {}
              : { signal: extractOptions.signal }),
          });
          totalBytes += bytes.byteLength;
          extracted[rel] = bytes;
        }
        return Object.freeze(extracted);
      };
      return Object.freeze({
        added: Object.freeze(added),
        deleted: Object.freeze(deleted),
        extract: extractChanged,
        modified: Object.freeze(modified),
        read: (relativePath: string) => readStagedFile(relativePath),
      });
    },
    dispose(): Promise<void> {
      if (disposed) {
        return Promise.resolve();
      }
      if (disposePromise === undefined) {
        const pending = rm(stageContainerDir, {
          force: true,
          recursive: true,
        }).then(
          () => {
            disposed = true;
          },
          (error: unknown) => {
            if (disposePromise === pending) {
              disposePromise = undefined;
            }
            throw error;
          }
        );
        disposePromise = pending;
      }
      return disposePromise;
    },
    path: workPath,
    source,
    strategy,
  });
}
