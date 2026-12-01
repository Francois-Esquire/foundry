import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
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
  type StagedCopyOnWrite,
} from "../transfer";

const execFileAsync = promisify(execFile);

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || !(rel.startsWith("..") || isAbsolute(rel));
}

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

async function runCp(
  args: readonly string[],
  signal?: AbortSignal
): Promise<void> {
  await execFileAsync("cp", [...args], {
    ...(signal === undefined ? {} : { signal }),
  });
}

async function cloneDirectory(
  source: string,
  destination: string,
  signal?: AbortSignal
): Promise<CopyOnWriteStrategy> {
  assertNotAborted(signal, "copy-on-write staging was cancelled");
  if (process.platform === "darwin") {
    try {
      await runCp(["-c", "-R", source, destination], signal);
      return "clonefile";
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
          {
            cause: error,
          }
        );
      }
    }
  } else if (process.platform === "linux") {
    try {
      await runCp(["--reflink=always", "-a", source, destination], signal);
      return "reflink";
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
          {
            cause: error,
          }
        );
      }
    }
  }
  await cp(source, destination, {
    preserveTimestamps: true,
    recursive: true,
    verbatimSymlinks: true,
  });
  return "copy";
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function cloneEntry(
  source: string,
  destination: string,
  signal?: AbortSignal
): Promise<CopyOnWriteStrategy> {
  const stats = await lstat(source);
  if (stats.isDirectory()) {
    return await cloneDirectory(source, destination, signal);
  }
  if (process.platform === "darwin") {
    try {
      await runCp(["-c", "-P", source, destination], signal);
      return "clonefile";
    } catch {
      assertNotAborted(signal, "copy-on-write staging was cancelled");
      await rm(destination, { force: true }).catch(() => undefined);
    }
  } else if (process.platform === "linux") {
    try {
      await runCp(["--reflink=always", "-a", source, destination], signal);
      return "reflink";
    } catch {
      assertNotAborted(signal, "copy-on-write staging was cancelled");
      await rm(destination, { force: true }).catch(() => undefined);
    }
  }
  await cp(source, destination, {
    preserveTimestamps: true,
    verbatimSymlinks: true,
  });
  return "copy";
}

async function cloneFiltered(
  sourceRoot: string,
  destRoot: string,
  isExcluded: (relativePath: string) => boolean,
  signal?: AbortSignal
): Promise<CopyOnWriteStrategy> {
  await mkdir(destRoot, { recursive: true });
  let strategy: CopyOnWriteStrategy = defaultCopyOnWriteStrategy();

  const copyDirFiltered = async (
    currentRel: string,
    srcDir: string,
    dstDir: string
  ): Promise<void> => {
    assertNotAborted(signal, "copy-on-write staging was cancelled");
    const entries = await readdir(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      const rel =
        currentRel === "" ? entry.name : `${currentRel}/${entry.name}`;
      if (isExcluded(rel)) {
        continue;
      }
      const srcPath = join(srcDir, entry.name);
      const dstPath = join(dstDir, entry.name);
      if (entry.isDirectory()) {
        await mkdir(dstPath, { recursive: true });
        await copyDirFiltered(rel, srcPath, dstPath);
      } else {
        const used = await cloneEntry(srcPath, dstPath, signal);
        if (used === "copy") {
          strategy = "copy";
        }
      }
    }
  };

  await copyDirFiltered("", sourceRoot, destRoot);
  return strategy;
}

interface WalkedEntry {
  readonly kind: "file" | "symlink";
  readonly mtimeNs: bigint;
  readonly size: bigint;
}

async function walkTree(
  root: string,
  options: {
    readonly isExcluded: (relativePath: string) => boolean;
    readonly includePrefixes?: readonly string[];
    readonly signal?: AbortSignal;
  }
): Promise<Map<string, WalkedEntry>> {
  const result = new Map<string, WalkedEntry>();
  const matchesInclude = (rel: string): boolean => {
    const prefixes = options.includePrefixes;
    if (prefixes === undefined || prefixes.length === 0) {
      return true;
    }
    return prefixes.some(
      (prefix) => rel === prefix || rel.startsWith(`${prefix}/`)
    );
  };
  const couldMatchInclude = (dirRel: string): boolean => {
    const prefixes = options.includePrefixes;
    if (prefixes === undefined || prefixes.length === 0) {
      return true;
    }
    return prefixes.some(
      (prefix) =>
        dirRel === prefix ||
        dirRel.startsWith(`${prefix}/`) ||
        prefix.startsWith(`${dirRel}/`)
    );
  };

  const recordEntry = async (rel: string, fullPath: string): Promise<void> => {
    if (!matchesInclude(rel)) {
      return;
    }
    const info = await lstat(fullPath, { bigint: true });
    if (info.isSymbolicLink()) {
      result.set(rel, {
        kind: "symlink",
        mtimeNs: info.mtimeNs,
        size: info.size,
      });
    } else if (info.isFile()) {
      result.set(rel, {
        kind: "file",
        mtimeNs: info.mtimeNs,
        size: info.size,
      });
    }
  };

  const visit = async (currentRel: string, dirPath: string): Promise<void> => {
    assertNotAborted(options.signal, "copy-on-write diff was cancelled");
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const rel =
        currentRel === "" ? entry.name : `${currentRel}/${entry.name}`;
      if (options.isExcluded(rel)) {
        continue;
      }
      const fullPath = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (couldMatchInclude(rel)) {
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

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

async function entryModified(
  rel: string,
  sourceRoot: string,
  stagedRoot: string,
  src: WalkedEntry,
  dst: WalkedEntry
): Promise<boolean> {
  if (src.kind !== dst.kind) {
    return true;
  }
  if (src.kind === "symlink") {
    const [a, b] = await Promise.all([
      readlink(join(sourceRoot, rel)),
      readlink(join(stagedRoot, rel)),
    ]);
    return a !== b;
  }
  if (src.size !== dst.size) {
    return true;
  }
  if (src.mtimeNs === dst.mtimeNs) {
    return false;
  }
  const [a, b] = await Promise.all([
    readFile(join(sourceRoot, rel)),
    readFile(join(stagedRoot, rel)),
  ]);
  return !bytesEqual(a, b);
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
  await mkdir(baseStagingRoot, { recursive: true });
  const resolvedStagingRoot = await realpath(baseStagingRoot);
  if (isWithin(source, resolvedStagingRoot)) {
    throw new SandboxError(
      "invalid_contract",
      "copy-on-write stagingRoot cannot be inside the source directory"
    );
  }
  const stagedPath = join(resolvedStagingRoot, `cow-${randomUUID()}`);

  const exclude = options?.exclude;
  let strategy: CopyOnWriteStrategy;
  try {
    strategy =
      exclude !== undefined && exclude.length > 0
        ? await cloneFiltered(
            source,
            stagedPath,
            compileExclusions(exclude),
            options?.signal
          )
        : await cloneDirectory(source, stagedPath, options?.signal);
  } catch (error: unknown) {
    await rm(stagedPath, { force: true, recursive: true }).catch(
      () => undefined
    );
    throw error;
  }

  let disposed = false;
  const assertNotDisposed = (): void => {
    if (disposed) {
      throw new SandboxError(
        "invalid_transition",
        "copy-on-write mount has already been disposed"
      );
    }
  };

  const readStagedFile = async (relativePath: string): Promise<Uint8Array> => {
    assertNotDisposed();
    const safe = assertSafeRelativePath(relativePath);
    const full = resolve(stagedPath, safe);
    if (!isWithin(stagedPath, full)) {
      throw new SandboxError(
        "invalid_contract",
        `path escapes copy-on-write root: ${JSON.stringify(relativePath)}`
      );
    }
    const info = await lstat(full);
    if (!info.isFile()) {
      throw new SandboxError(
        "invalid_contract",
        `path is not a regular file: ${JSON.stringify(relativePath)}`
      );
    }
    const realFile = await realpath(full);
    if (!isWithin(stagedPath, realFile)) {
      throw new SandboxError(
        "invalid_contract",
        `path escapes copy-on-write root: ${JSON.stringify(relativePath)}`
      );
    }
    return new Uint8Array(await readFile(realFile));
  };

  return Object.freeze({
    async diff(diffOptions?: CopyOnWriteDiffOptions): Promise<CopyOnWriteDiff> {
      assertNotDisposed();
      assertNotAborted(diffOptions?.signal, "copy-on-write diff was cancelled");
      const combinedExcludes = [
        ...(exclude ?? []),
        ...(diffOptions?.exclude ?? []),
      ];
      const isExcluded = compileExclusions(combinedExcludes);
      const includePrefixes = diffOptions?.include?.map(assertSafeRelativePath);
      const walkOpts = {
        ...(includePrefixes === undefined ? {} : { includePrefixes }),
        isExcluded,
        ...(diffOptions?.signal === undefined
          ? {}
          : { signal: diffOptions.signal }),
      };
      const [sourceEntries, stagedEntries] = await Promise.all([
        walkTree(source, walkOpts),
        walkTree(stagedPath, walkOpts),
      ]);

      const added: string[] = [];
      const modified: string[] = [];
      const deleted: string[] = [];

      for (const [rel, stagedEntry] of stagedEntries) {
        assertNotAborted(
          diffOptions?.signal,
          "copy-on-write diff was cancelled"
        );
        const sourceEntry = sourceEntries.get(rel);
        if (sourceEntry === undefined) {
          added.push(rel);
        } else if (
          await entryModified(rel, source, stagedPath, sourceEntry, stagedEntry)
        ) {
          modified.push(rel);
        }
      }
      for (const rel of sourceEntries.keys()) {
        if (!stagedEntries.has(rel)) {
          deleted.push(rel);
        }
      }

      added.sort();
      modified.sort();
      deleted.sort();

      const changed = [...added, ...modified].sort();
      return Object.freeze({
        added: Object.freeze(added),
        deleted: Object.freeze(deleted),
        async extract(
          extractOptions?: CopyOnWriteExtractOptions
        ): Promise<Readonly<Record<string, Uint8Array>>> {
          assertNotDisposed();
          assertPositiveLimit("maxFiles", extractOptions?.maxFiles);
          assertPositiveLimit("maxBytes", extractOptions?.maxBytes);
          assertNotAborted(
            extractOptions?.signal,
            "copy-on-write extract was cancelled"
          );
          const filesToRead: string[] = [];
          for (const rel of changed) {
            const entry = stagedEntries.get(rel);
            if (entry?.kind === "file") {
              filesToRead.push(rel);
            }
          }
          if (
            extractOptions?.maxFiles !== undefined &&
            filesToRead.length > extractOptions.maxFiles
          ) {
            throw new SandboxError(
              "invalid_contract",
              `copy-on-write extract file count (${String(filesToRead.length)}) exceeds maxFiles limit (${String(extractOptions.maxFiles)})`,
              {
                details: {
                  count: filesToRead.length,
                  maxFiles: extractOptions.maxFiles,
                },
              }
            );
          }
          const extracted: Record<string, Uint8Array> = {};
          let totalBytes = 0;
          for (const rel of filesToRead) {
            assertNotAborted(
              extractOptions?.signal,
              "copy-on-write extract was cancelled"
            );
            const bytes = await readStagedFile(rel);
            totalBytes += bytes.byteLength;
            if (
              extractOptions?.maxBytes !== undefined &&
              totalBytes > extractOptions.maxBytes
            ) {
              throw new SandboxError(
                "invalid_contract",
                `copy-on-write extract size (${String(totalBytes)} bytes) exceeds maxBytes limit (${String(extractOptions.maxBytes)})`,
                { details: { maxBytes: extractOptions.maxBytes, totalBytes } }
              );
            }
            extracted[rel] = bytes;
          }
          return Object.freeze(extracted);
        },
        modified: Object.freeze(modified),
        read: readStagedFile,
      });
    },
    async dispose(): Promise<void> {
      if (disposed) {
        return;
      }
      disposed = true;
      await rm(stagedPath, { force: true, recursive: true });
    },
    path: stagedPath,
    source,
    strategy,
  });
}
