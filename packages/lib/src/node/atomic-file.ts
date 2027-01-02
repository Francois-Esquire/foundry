import { randomBytes, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";

export function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function isMissingPath(error: unknown): boolean {
  return hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR");
}

export async function statOrNull(path: string): Promise<Stats | null> {
  try {
    return await stat(path);
  } catch (error) {
    if (isMissingPath(error)) {
      return null;
    }
    throw error;
  }
}

export async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isMissingPath(error)) {
      return null;
    }
    throw error;
  }
}

export async function realpathOrNull(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch (error) {
    if (isMissingPath(error)) {
      return null;
    }
    throw error;
  }
}

export interface AtomicWriteOptions {
  readonly createDirectory?: boolean;
  readonly directoryMode?: number;
  readonly fsync?: boolean;
  readonly mode?: number;
  readonly temporaryPath?: string;
}

const DEFAULT_FILE_MODE = 0o666;

function temporaryBeside(path: string): string {
  return `${path}.${randomUUID()}.tmp`;
}

function isAsyncIterableBytes(
  value: string | Uint8Array | AsyncIterable<Uint8Array>
): value is AsyncIterable<Uint8Array> {
  return (
    typeof value === "object" &&
    value !== null &&
    !(value instanceof Uint8Array) &&
    Symbol.asyncIterator in value
  );
}

async function writeTemporaryAtomic(
  temporary: string,
  contents: string | Uint8Array | AsyncIterable<Uint8Array>,
  fsync: boolean,
  mode: number | undefined,
  onCreated: () => void
): Promise<void> {
  if (isAsyncIterableBytes(contents) || fsync || mode !== undefined) {
    const file = await open(temporary, "wx", mode ?? DEFAULT_FILE_MODE);
    onCreated();
    try {
      if (isAsyncIterableBytes(contents)) {
        for await (const chunk of contents) {
          await file.writeFile(chunk);
        }
      } else {
        await file.writeFile(contents);
      }
      if (mode !== undefined) {
        await file.chmod(mode);
      }
      if (fsync) {
        await file.sync();
      }
    } finally {
      await file.close();
    }
    return;
  }
  try {
    await writeFile(temporary, contents, { flag: "wx" });
    onCreated();
  } catch (error) {
    if (!hasErrorCode(error, "EEXIST")) {
      onCreated();
    }
    throw error;
  }
}

export async function writeFileAtomic(
  path: string,
  contents: string | Uint8Array | AsyncIterable<Uint8Array>,
  options: AtomicWriteOptions = {}
): Promise<void> {
  const {
    createDirectory = false,
    directoryMode,
    fsync = false,
    mode,
    temporaryPath,
  } = options;
  if (createDirectory || directoryMode !== undefined) {
    await mkdir(dirname(path), {
      recursive: true,
      ...(directoryMode === undefined ? {} : { mode: directoryMode }),
    });
  }
  const temporary = temporaryPath ?? temporaryBeside(path);
  let owned = false;
  try {
    await writeTemporaryAtomic(temporary, contents, fsync, mode, () => {
      owned = true;
    });
    await rename(temporary, path);
    owned = false;
  } finally {
    if (owned) {
      await rm(temporary, { force: true });
    }
  }
  if (fsync) {
    await syncDirectory(dirname(path));
  }
}

export interface AtomicWriteSyncOptions {
  readonly createDirectory?: boolean;
  readonly fsync?: boolean;
  readonly mode?: number;
}

export function writeFileAtomicSync(
  path: string,
  contents: string | Uint8Array,
  options: AtomicWriteSyncOptions = {}
): void {
  if (options.createDirectory) {
    mkdirSync(dirname(path), { recursive: true });
  }
  const temporary = temporaryBeside(path);
  try {
    const descriptor = openSync(
      temporary,
      "wx",
      options.mode ?? DEFAULT_FILE_MODE
    );
    try {
      if (options.mode !== undefined) {
        fchmodSync(descriptor, options.mode);
      }
      writeFileSync(descriptor, contents);
      if (options.mode !== undefined) {
        fchmodSync(descriptor, options.mode);
      }
      if (options.fsync) {
        fsyncSync(descriptor);
      }
    } finally {
      closeSync(descriptor);
    }
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  if (options.fsync) {
    syncDirectorySync(dirname(path));
  }
}

function syncFileSync(path: string): void {
  const descriptor = openSync(path, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

const UNSYNCABLE_DIRECTORY = ["EACCES", "EINVAL", "EISDIR", "ENOTSUP", "EPERM"];

export function syncDirectorySync(path: string): void {
  try {
    syncFileSync(path);
  } catch (error) {
    if (!UNSYNCABLE_DIRECTORY.some((code) => hasErrorCode(error, code))) {
      throw error;
    }
  }
}

export async function syncDirectory(path: string): Promise<void> {
  try {
    const directory = await open(path, "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch (error) {
    if (!UNSYNCABLE_DIRECTORY.some((code) => hasErrorCode(error, code))) {
      throw error;
    }
  }
}

export async function readJsonFile(path: string): Promise<unknown> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return;
    }
    throw error;
  }
  return JSON.parse(contents);
}

const INVALID_FILE_NAME_PATTERN = /[/\\\0]/;

const checkUid = (stats: { readonly uid: number }, message: string): void => {
  if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
    throw new Error(message);
  }
};

function assertOwnedDirectory(dir: string): void {
  const stats = lstatSync(dir);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(
      `Refusing to use unsafe directory "${dir}": expected a real directory.`
    );
  }
  checkUid(stats, `Refusing to use directory "${dir}": owned by another user.`);
  // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode bit check for group- or world-writable directory.
  if (process.platform !== "win32" && (stats.mode & 0o022) !== 0) {
    throw new Error(
      `Refusing to use group- or world-writable directory "${dir}".`
    );
  }
}

export function ensureOwnedDirectory(
  dir: string,
  options: { readonly recursive?: boolean } = {}
): void {
  try {
    assertOwnedDirectory(dir);
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) {
      throw error;
    }
    mkdirSync(dir, { mode: 0o700, recursive: options.recursive ?? false });
    assertOwnedDirectory(dir);
  }
}

export function ensurePrivateDirectory(dir: string): void {
  ensureOwnedDirectory(dir);
  if (process.platform !== "win32") {
    chmodSync(dir, 0o700);
  }
}

function assertSafeTargetFile(filePath: string, replaceSymlink = false): void {
  try {
    const stats = lstatSync(filePath);
    if (stats.isSymbolicLink()) {
      if (replaceSymlink) {
        return;
      }
      throw new Error(`Refusing to overwrite unsafe file "${filePath}".`);
    }
    if (!stats.isFile()) {
      throw new Error(`Refusing to overwrite unsafe file "${filePath}".`);
    }
    checkUid(
      stats,
      `Refusing to overwrite file "${filePath}": owned by another user.`
    );
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) {
      throw error;
    }
  }
}

const PRIVATE_CREATE_FLAGS =
  // biome-ignore lint/suspicious/noBitwiseOperators: POSIX openSync flags require bitwise OR.
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  (constants.O_NOFOLLOW ?? 0);

export interface WritePrivateFileOptions {
  readonly replaceSymlink?: boolean;
}

export function writePrivateFileAtomic(
  dir: string,
  fileName: string,
  content: string,
  options: WritePrivateFileOptions = {}
): void {
  if (
    !fileName ||
    fileName === "." ||
    fileName === ".." ||
    INVALID_FILE_NAME_PATTERN.test(fileName)
  ) {
    throw new Error(`Invalid private file name: "${fileName}".`);
  }
  assertOwnedDirectory(dir);
  const { replaceSymlink = false } = options;
  const targetPath = join(dir, fileName);
  assertSafeTargetFile(targetPath, replaceSymlink);
  const tmpPath = join(dir, `.${randomBytes(8).toString("hex")}.tmp`);
  let created = false;
  try {
    const fd = openSync(tmpPath, PRIVATE_CREATE_FLAGS, 0o600);
    created = true;
    try {
      writeFileSync(fd, content);
      if (process.platform !== "win32") {
        fchmodSync(fd, 0o600);
      }
    } finally {
      closeSync(fd);
    }
    assertSafeTargetFile(targetPath, replaceSymlink);
    renameSync(tmpPath, targetPath);
    created = false;
  } finally {
    if (created) {
      rmSync(tmpPath, { force: true });
    }
  }
}
