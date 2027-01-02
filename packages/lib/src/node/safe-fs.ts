import { createHash } from "node:crypto";
import type { BigIntStats, Dirent } from "node:fs";
import { constants } from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
  stat,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isFilesystemPathWithin } from "../paths";
import { hasErrorCode } from "./atomic-file";

const READ_CHUNK_BYTES = 64 * 1024;
const DIRECTORY_FILE_MODE = 0o777;
const REGULAR_FILE_MODE = 0o666;
const LEADING_SLASHES = /^\/+/;
const TRAILING_SLASHES = /\/+$/;

const OPEN_READ_NONBLOCK =
  // biome-ignore lint/suspicious/noBitwiseOperators: POSIX open flags require a bitmask to avoid hanging on readerless FIFOs.
  constants.O_RDONLY | constants.O_NONBLOCK;

const OPEN_READ_NOFOLLOW_NONBLOCK =
  // biome-ignore lint/suspicious/noBitwiseOperators: POSIX open flags require a bitmask to reject symlinks and readerless FIFOs.
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

const OPEN_DIRECTORY_NOFOLLOW =
  // biome-ignore lint/suspicious/noBitwiseOperators: POSIX open flags require a bitmask to open directories without following symlinks.
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

const OPEN_WRITE_NOFOLLOW_NONBLOCK =
  // biome-ignore lint/suspicious/noBitwiseOperators: POSIX open flags require a bitmask to reject symlinks and readerless FIFOs on write without truncating before containment verification.
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;

export type SafeFsErrorCode =
  | "aborted"
  | "changed_during_open"
  | "invalid_path"
  | "not_directory"
  | "not_regular_file"
  | "not_symlink"
  | "outside_root"
  | "short_write"
  | "size_limit";

export interface SafeFsErrorOptions extends ErrorOptions {
  readonly bytes?: number;
  readonly code: SafeFsErrorCode;
  readonly limit?: number;
}

export class SafeFsError extends Error {
  readonly code: SafeFsErrorCode;
  readonly bytes?: number;
  readonly limit?: number;

  constructor(message: string, options: SafeFsErrorOptions) {
    super(message, options);
    this.name = "SafeFsError";
    this.code = options.code;
    if (options.bytes !== undefined) {
      this.bytes = options.bytes;
    }
    if (options.limit !== undefined) {
      this.limit = options.limit;
    }
  }
}

export interface OpenedRegularFile {
  readonly handle: FileHandle;
  readonly stats: BigIntStats;
}

export interface OpenedConfinedFile extends OpenedRegularFile {
  readonly canonical: string;
}

export interface ReadHandleRangeOptions {
  readonly chunkBytes?: number;
  readonly end?: number;
  readonly start?: number;
  readonly strict?: boolean;
}

export interface ReadHandleBoundedOptions {
  readonly cancelMessage?: string;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

export interface HashHandleOptions {
  readonly cancelMessage?: string;
  readonly chunkBytes?: number;
  readonly signal?: AbortSignal;
}

function assertNotAborted(
  signal: AbortSignal | undefined,
  message: string
): void {
  if (signal?.aborted) {
    throw new SafeFsError(message, { cause: signal.reason, code: "aborted" });
  }
}

export function isPathWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel === "" ||
    !(
      rel === ".." ||
      rel.startsWith(`..${sep}`) ||
      rel.startsWith("../") ||
      isAbsolute(rel)
    )
  );
}

export function assertSafeRelativePath(relativePath: string): string {
  if (relativePath.includes("\0") || relativePath.length === 0) {
    throw new SafeFsError(
      `invalid relative path: ${JSON.stringify(relativePath)}`,
      { code: "invalid_path" }
    );
  }
  const normalized = relativePath
    .replaceAll("\\", "/")
    .replace(LEADING_SLASHES, "")
    .replace(TRAILING_SLASHES, "");
  if (
    relativePath.startsWith("/") ||
    relativePath.startsWith("\\") ||
    normalized.length === 0 ||
    normalized
      .split("/")
      .some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new SafeFsError(
      `path must be relative and stay within the root: ${JSON.stringify(relativePath)}`,
      { code: "invalid_path" }
    );
  }
  return normalized;
}

export async function resolveCanonicalRoots(
  allowedRoots: readonly string[] | undefined
): Promise<readonly string[]> {
  if (allowedRoots === undefined || allowedRoots.length === 0) {
    return [];
  }
  const resolved = await Promise.all(
    allowedRoots.map((root) => realpath(resolve(root)).catch(() => null))
  );
  return resolved.filter((root): root is string => root !== null);
}

export async function resolveConfinedPath(
  candidate: string,
  allowedRoots: readonly string[] | undefined
): Promise<string | null> {
  if (
    candidate.trim().length === 0 ||
    candidate.includes("\0") ||
    !isAbsolute(candidate)
  ) {
    return null;
  }
  const roots = await resolveCanonicalRoots(allowedRoots);
  if (roots.length === 0) {
    return null;
  }
  const canonical = await realpath(candidate).catch(() => null);
  if (canonical === null) {
    return null;
  }
  return roots.some((root) => isFilesystemPathWithin(root, canonical, sep))
    ? canonical
    : null;
}

export async function openRegularFileRead(
  filePath: string,
  options: { readonly noFollow?: boolean } = {}
): Promise<OpenedRegularFile> {
  const flags = options.noFollow
    ? OPEN_READ_NOFOLLOW_NONBLOCK
    : OPEN_READ_NONBLOCK;
  let handle: FileHandle;
  try {
    handle = await open(filePath, flags);
  } catch (error: unknown) {
    if (hasErrorCode(error, "ELOOP") || hasErrorCode(error, "ENOTDIR")) {
      throw new SafeFsError(
        `path is not a regular file: ${JSON.stringify(filePath)}`,
        { cause: error, code: "not_regular_file" }
      );
    }
    throw error;
  }
  try {
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile()) {
      throw new SafeFsError(
        `path is not a regular file: ${JSON.stringify(filePath)}`,
        { code: "not_regular_file" }
      );
    }
    return { handle, stats };
  } catch (error: unknown) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

export async function openConfinedFileRead(
  candidate: string,
  allowedRoots: readonly string[] | undefined
): Promise<OpenedConfinedFile> {
  const canonical = await resolveConfinedPath(candidate, allowedRoots);
  if (canonical === null) {
    throw new SafeFsError(
      `External file path "${candidate}" is outside the allowed roots`,
      { code: "outside_root" }
    );
  }
  const { handle, stats } = await openRegularFileRead(canonical);
  try {
    const rechecked = await resolveConfinedPath(candidate, allowedRoots);
    if (rechecked === null) {
      throw new SafeFsError(
        `External file path "${candidate}" changed or escaped allowed roots during open`,
        { code: "changed_during_open" }
      );
    }
    const after = await stat(rechecked, { bigint: true });
    if (!after.isFile() || after.dev !== stats.dev || after.ino !== stats.ino) {
      throw new SafeFsError(
        `External file path "${candidate}" changed during open`,
        { code: "changed_during_open" }
      );
    }
    return { canonical: rechecked, handle, stats };
  } catch (error: unknown) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

async function assertContainedRealPath(
  root: string,
  target: string,
  label: string
): Promise<string> {
  const resolved = await realpath(target);
  if (!isPathWithinRoot(root, resolved)) {
    throw new SafeFsError(
      `path escapes root directory: ${JSON.stringify(label)}`,
      { code: "outside_root" }
    );
  }
  return resolved;
}

async function walkContainedParents(
  root: string,
  segments: readonly string[],
  createMissing: boolean,
  label: string
): Promise<string> {
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    let info: Awaited<ReturnType<typeof lstat>> | undefined;
    try {
      info = await lstat(current);
    } catch (error: unknown) {
      if (!(createMissing && hasErrorCode(error, "ENOENT"))) {
        throw error;
      }
      try {
        await mkdir(current, { mode: DIRECTORY_FILE_MODE });
      } catch (mkdirError: unknown) {
        if (!hasErrorCode(mkdirError, "EEXIST")) {
          throw mkdirError;
        }
      }
      info = await lstat(current);
    }
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new SafeFsError(
        `parent path is not a real directory: ${JSON.stringify(label)}`,
        { code: "not_directory" }
      );
    }
    await assertContainedRealPath(root, current, label);
  }
  return current;
}

async function assertHandleIdentity(
  root: string,
  full: string,
  handleStat: { readonly dev: bigint; readonly ino: bigint },
  label: string,
  kind: "file" | "directory" = "file"
): Promise<void> {
  await assertContainedRealPath(root, full, label);
  const after = await lstat(full, { bigint: true });
  const kindMatches =
    kind === "directory" ? after.isDirectory() : after.isFile();
  if (
    after.isSymbolicLink() ||
    !kindMatches ||
    after.ino !== handleStat.ino ||
    after.dev !== handleStat.dev
  ) {
    throw new SafeFsError(
      `${kind} changed or escaped root during open: ${JSON.stringify(label)}`,
      { code: "changed_during_open" }
    );
  }
}

export async function openContainedFile(
  root: string,
  relativePath: string
): Promise<FileHandle> {
  const safe = assertSafeRelativePath(relativePath);
  const parts = safe.split("/");
  const parentDir = await walkContainedParents(
    root,
    parts.slice(0, -1),
    false,
    relativePath
  );
  const full = join(parentDir, parts.at(-1) as string);
  let handle: FileHandle;
  try {
    handle = await open(full, OPEN_READ_NOFOLLOW_NONBLOCK);
  } catch (error: unknown) {
    if (hasErrorCode(error, "ELOOP") || hasErrorCode(error, "ENOTDIR")) {
      throw new SafeFsError(
        `path is not a regular file: ${JSON.stringify(relativePath)}`,
        { cause: error, code: "not_regular_file" }
      );
    }
    throw error;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) {
      throw new SafeFsError(
        `path is not a regular file: ${JSON.stringify(relativePath)}`,
        { code: "not_regular_file" }
      );
    }
    await assertHandleIdentity(root, full, info, relativePath);
  } catch (error: unknown) {
    await handle.close().catch(() => undefined);
    throw error;
  }
  return handle;
}

export async function ensureContainedDirectory(
  root: string,
  relativePath: string
): Promise<string> {
  const safe = assertSafeRelativePath(relativePath);
  return await walkContainedParents(root, safe.split("/"), true, relativePath);
}

export async function chmodContainedDirectory(
  root: string,
  relativePath: string,
  mode: number
): Promise<void> {
  const safe = assertSafeRelativePath(relativePath);
  const full = await walkContainedParents(
    root,
    safe.split("/"),
    false,
    relativePath
  );
  let handle: FileHandle;
  try {
    handle = await open(full, OPEN_DIRECTORY_NOFOLLOW);
  } catch (error: unknown) {
    if (hasErrorCode(error, "ELOOP") || hasErrorCode(error, "ENOTDIR")) {
      throw new SafeFsError(
        `destination path is not a real directory: ${JSON.stringify(relativePath)}`,
        { cause: error, code: "not_directory" }
      );
    }
    throw error;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isDirectory()) {
      throw new SafeFsError(
        `destination path is not a real directory: ${JSON.stringify(relativePath)}`,
        { code: "not_directory" }
      );
    }
    await assertHandleIdentity(root, full, info, relativePath, "directory");
    await handle.chmod(mode);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function openContainedWriteFile(
  root: string,
  relativePath: string,
  mode: number = REGULAR_FILE_MODE
): Promise<FileHandle> {
  const safe = assertSafeRelativePath(relativePath);
  const parts = safe.split("/");
  const parentDir = await walkContainedParents(
    root,
    parts.slice(0, -1),
    true,
    relativePath
  );
  const full = join(parentDir, parts.at(-1) as string);
  let handle: FileHandle;
  try {
    handle = await open(full, OPEN_WRITE_NOFOLLOW_NONBLOCK, mode);
  } catch (error: unknown) {
    if (
      hasErrorCode(error, "ELOOP") ||
      hasErrorCode(error, "EISDIR") ||
      hasErrorCode(error, "ENOTDIR") ||
      hasErrorCode(error, "ENXIO")
    ) {
      throw new SafeFsError(
        `destination path is not a writable regular file: ${JSON.stringify(relativePath)}`,
        { cause: error, code: "not_regular_file" }
      );
    }
    throw error;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) {
      throw new SafeFsError(
        `destination path is not a regular file: ${JSON.stringify(relativePath)}`,
        { code: "not_regular_file" }
      );
    }
    await assertHandleIdentity(root, full, info, relativePath);
    await handle.truncate(0);
    return handle;
  } catch (error: unknown) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

export async function writeHandleBytes(
  handle: FileHandle,
  bytes: Uint8Array,
  label = "file"
): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(
      bytes,
      offset,
      bytes.byteLength - offset
    );
    if (bytesWritten === 0) {
      throw new SafeFsError(
        `short write while writing ${JSON.stringify(label)}`,
        { code: "short_write" }
      );
    }
    offset += bytesWritten;
  }
}

export async function writeContainedFile(
  root: string,
  relativePath: string,
  bytes: Uint8Array
): Promise<void> {
  const handle = await openContainedWriteFile(root, relativePath);
  try {
    await writeHandleBytes(handle, bytes, relativePath);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function readContainedLink(
  root: string,
  relativePath: string
): Promise<string> {
  const safe = assertSafeRelativePath(relativePath);
  const parts = safe.split("/");
  const parentDir = await walkContainedParents(
    root,
    parts.slice(0, -1),
    false,
    relativePath
  );
  const full = join(parentDir, parts.at(-1) as string);
  const info = await lstat(full);
  if (!info.isSymbolicLink()) {
    throw new SafeFsError(
      `path is not a symbolic link: ${JSON.stringify(relativePath)}`,
      { code: "not_symlink" }
    );
  }
  return await readlink(full);
}

export async function readContainedDirectory(
  root: string,
  dirPath: string
): Promise<Dirent[]> {
  const before = await lstat(dirPath, { bigint: true });
  if (!before.isDirectory() || before.isSymbolicLink()) {
    throw new SafeFsError(
      `directory entry is not a real directory: ${JSON.stringify(dirPath)}`,
      { code: "not_directory" }
    );
  }
  await assertContainedRealPath(root, dirPath, dirPath);
  const probe = await open(dirPath, OPEN_DIRECTORY_NOFOLLOW);
  let probeStat: BigIntStats;
  try {
    probeStat = await probe.stat({ bigint: true });
  } finally {
    await probe.close().catch(() => undefined);
  }
  const entries = await readdir(dirPath, { withFileTypes: true });
  await assertContainedRealPath(root, dirPath, dirPath);
  const after = await lstat(dirPath, { bigint: true });
  if (
    after.isSymbolicLink() ||
    !after.isDirectory() ||
    after.ino !== probeStat.ino ||
    after.dev !== probeStat.dev
  ) {
    throw new SafeFsError(
      `directory changed during traversal: ${JSON.stringify(dirPath)}`,
      { code: "changed_during_open" }
    );
  }
  return entries;
}

export async function* readHandleRange(
  handle: FileHandle,
  options: ReadHandleRangeOptions = {}
): AsyncIterable<Uint8Array> {
  const chunkBytes = options.chunkBytes ?? READ_CHUNK_BYTES;
  const start = options.start ?? 0;
  let limit = options.end;
  if (limit === undefined) {
    limit = (await handle.stat()).size;
  }
  let offset = start;
  while (offset < limit) {
    const buffer = new Uint8Array(Math.min(chunkBytes, limit - offset));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    if (bytesRead === 0) {
      if (options.strict) {
        throw new Error("File source ended early");
      }
      break;
    }
    offset += bytesRead;
    yield buffer.subarray(0, bytesRead);
  }
}

function concatChunks(
  chunks: readonly Uint8Array[],
  total: number
): Uint8Array {
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export async function readHandleBounded(
  handle: FileHandle,
  options: ReadHandleBoundedOptions = {}
): Promise<Uint8Array> {
  const { maxBytes, signal } = options;
  const cancelMessage = options.cancelMessage ?? "file read was cancelled";
  assertNotAborted(signal, cancelMessage);
  const info = await handle.stat();
  if (maxBytes !== undefined && info.size > maxBytes) {
    throw new SafeFsError(
      `file size ${String(info.size)} exceeds limit ${String(maxBytes)}`,
      { bytes: info.size, code: "size_limit", limit: maxBytes }
    );
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    assertNotAborted(signal, cancelMessage);
    const chunkSize =
      maxBytes === undefined
        ? READ_CHUNK_BYTES
        : Math.min(READ_CHUNK_BYTES, maxBytes - total + 1);
    const buffer = new Uint8Array(Math.max(chunkSize, 1));
    const { bytesRead } = await handle.read(buffer, 0, buffer.byteLength, null);
    if (bytesRead === 0) {
      break;
    }
    total += bytesRead;
    if (maxBytes !== undefined && total > maxBytes) {
      throw new SafeFsError(
        `file size ${String(total)} exceeds limit ${String(maxBytes)}`,
        { bytes: total, code: "size_limit", limit: maxBytes }
      );
    }
    chunks.push(
      bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead)
    );
  }
  return concatChunks(chunks, total);
}

async function readChunkFull(
  handle: FileHandle,
  buffer: Uint8Array,
  signal?: AbortSignal
): Promise<number> {
  let filled = 0;
  while (filled < buffer.byteLength) {
    assertNotAborted(signal, "file comparison was cancelled");
    const { bytesRead } = await handle.read(
      buffer,
      filled,
      buffer.byteLength - filled,
      null
    );
    if (bytesRead === 0) {
      break;
    }
    filled += bytesRead;
  }
  return filled;
}

export async function compareHandlesByContent(
  a: FileHandle,
  b: FileHandle,
  signal?: AbortSignal
): Promise<boolean> {
  const bufA = new Uint8Array(READ_CHUNK_BYTES);
  const bufB = new Uint8Array(READ_CHUNK_BYTES);
  for (;;) {
    const [lenA, lenB] = await Promise.all([
      readChunkFull(a, bufA, signal),
      readChunkFull(b, bufB, signal),
    ]);
    if (lenA !== lenB) {
      return false;
    }
    if (lenA === 0) {
      return true;
    }
    for (let i = 0; i < lenA; i += 1) {
      if (bufA[i] !== bufB[i]) {
        return false;
      }
    }
  }
}

export async function hashHandleSha256(
  handle: FileHandle,
  options: HashHandleOptions = {}
): Promise<{ readonly bytes: number; readonly digest: string }> {
  const chunkBytes = options.chunkBytes ?? READ_CHUNK_BYTES;
  const cancelMessage = options.cancelMessage ?? "file hash was cancelled";
  const hash = createHash("sha256");
  const buffer = new Uint8Array(chunkBytes);
  let total = 0;
  for (;;) {
    assertNotAborted(options.signal, cancelMessage);
    const { bytesRead } = await handle.read(buffer, 0, chunkBytes, total);
    if (bytesRead === 0) {
      break;
    }
    hash.update(
      bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead)
    );
    total += bytesRead;
  }
  return { bytes: total, digest: hash.digest("hex") };
}
