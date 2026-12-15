import { createHash } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  readlink,
  realpath,
} from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { SandboxError } from "../errors";
import { assertNotAborted } from "../sandbox-adapter";
import { assertSafeRelativePath } from "../transfer";

const READ_CHUNK_BYTES = 64 * 1024;
const DIRECTORY_FILE_MODE = 0o777;
const REGULAR_FILE_MODE = 0o666;

export function isWithin(root: string, candidate: string): boolean {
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

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

async function assertContainedRealPath(
  root: string,
  target: string,
  label: string
): Promise<string> {
  const resolved = await realpath(target);
  if (!isWithin(root, resolved)) {
    throw new SandboxError(
      "invalid_contract",
      `path escapes root directory: ${JSON.stringify(label)}`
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
      throw new SandboxError(
        "invalid_contract",
        `parent path is not a real directory: ${JSON.stringify(label)}`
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
    throw new SandboxError(
      "invalid_contract",
      `${kind} changed or escaped root during open: ${JSON.stringify(label)}`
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
    handle = await open(
      full,
      // biome-ignore lint/suspicious/noBitwiseOperators: POSIX open flags require a bitmask to reject symlinks.
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
  } catch (error: unknown) {
    if (hasErrorCode(error, "ELOOP") || hasErrorCode(error, "ENOTDIR")) {
      // biome-ignore lint/style/useErrorCause: SandboxError accepts ErrorOptions as its third argument.
      throw new SandboxError(
        "invalid_contract",
        `path is not a regular file: ${JSON.stringify(relativePath)}`,
        { cause: error }
      );
    }
    throw error;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) {
      throw new SandboxError(
        "invalid_contract",
        `path is not a regular file: ${JSON.stringify(relativePath)}`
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
    handle = await open(
      full,
      // biome-ignore lint/suspicious/noBitwiseOperators: POSIX open flags require a bitmask to open a directory without following symlinks.
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
    );
  } catch (error: unknown) {
    if (hasErrorCode(error, "ELOOP") || hasErrorCode(error, "ENOTDIR")) {
      // biome-ignore lint/style/useErrorCause: SandboxError accepts ErrorOptions as its third argument.
      throw new SandboxError(
        "invalid_contract",
        `destination path is not a real directory: ${JSON.stringify(relativePath)}`,
        { cause: error }
      );
    }
    throw error;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isDirectory()) {
      throw new SandboxError(
        "invalid_contract",
        `destination path is not a real directory: ${JSON.stringify(relativePath)}`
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
    handle = await open(
      full,
      // biome-ignore lint/suspicious/noBitwiseOperators: POSIX open flags require a bitmask to reject symlinks and readerless FIFOs on write without truncating before containment verification.
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      mode
    );
  } catch (error: unknown) {
    if (
      hasErrorCode(error, "ELOOP") ||
      hasErrorCode(error, "EISDIR") ||
      hasErrorCode(error, "ENOTDIR") ||
      hasErrorCode(error, "ENXIO")
    ) {
      // biome-ignore lint/style/useErrorCause: SandboxError accepts ErrorOptions as its third argument.
      throw new SandboxError(
        "invalid_contract",
        `destination path is not a writable regular file: ${JSON.stringify(relativePath)}`,
        { cause: error }
      );
    }
    throw error;
  }
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) {
      throw new SandboxError(
        "invalid_contract",
        `destination path is not a regular file: ${JSON.stringify(relativePath)}`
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
  label: string
): Promise<void> {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const { bytesWritten } = await handle.write(
      bytes,
      offset,
      bytes.byteLength - offset
    );
    if (bytesWritten === 0) {
      throw new SandboxError(
        "provider_failed",
        `short write while writing ${JSON.stringify(label)}`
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
    throw new SandboxError(
      "invalid_contract",
      `path is not a symbolic link: ${JSON.stringify(relativePath)}`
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
    throw new SandboxError(
      "invalid_contract",
      `directory entry is not a real directory: ${JSON.stringify(dirPath)}`
    );
  }
  await assertContainedRealPath(root, dirPath, dirPath);
  const probe = await open(
    dirPath,
    // biome-ignore lint/suspicious/noBitwiseOperators: POSIX open flags require a bitmask to enforce no-follow directory checks.
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  );
  let probeStat: Awaited<ReturnType<FileHandle["stat"]>>;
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
    throw new SandboxError(
      "invalid_contract",
      `directory changed during traversal: ${JSON.stringify(dirPath)}`
    );
  }
  return entries;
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
  options: {
    readonly maxBytes?: number;
    readonly onLimitExceeded: (bytes: number) => SandboxError;
    readonly signal?: AbortSignal;
    readonly cancelMessage?: string;
  }
): Promise<Uint8Array> {
  const { maxBytes, onLimitExceeded, signal } = options;
  const cancelMessage = options.cancelMessage ?? "file read was cancelled";
  assertNotAborted(signal, cancelMessage);
  const info = await handle.stat();
  if (maxBytes !== undefined && info.size > maxBytes) {
    throw onLimitExceeded(info.size);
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
      throw onLimitExceeded(total);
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
    assertNotAborted(signal, "copy-on-write diff was cancelled");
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
  signal?: AbortSignal
): Promise<string> {
  const hash = createHash("sha256");
  const buffer = new Uint8Array(READ_CHUNK_BYTES);
  for (;;) {
    assertNotAborted(signal, "copy-on-write staging was cancelled");
    const { bytesRead } = await handle.read(buffer, 0, READ_CHUNK_BYTES, null);
    if (bytesRead === 0) {
      break;
    }
    hash.update(
      bytesRead === buffer.byteLength ? buffer : buffer.subarray(0, bytesRead)
    );
  }
  return hash.digest("hex");
}
