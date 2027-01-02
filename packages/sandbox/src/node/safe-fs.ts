import type { Dirent } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import {
  isPathWithinRoot,
  chmodContainedDirectory as libChmodContainedDirectory,
  compareHandlesByContent as libCompareHandlesByContent,
  ensureContainedDirectory as libEnsureContainedDirectory,
  hashHandleSha256 as libHashHandleSha256,
  openContainedFile as libOpenContainedFile,
  openContainedWriteFile as libOpenContainedWriteFile,
  readContainedDirectory as libReadContainedDirectory,
  readContainedLink as libReadContainedLink,
  readHandleBounded as libReadHandleBounded,
  writeContainedFile as libWriteContainedFile,
  writeHandleBytes as libWriteHandleBytes,
  SafeFsError,
} from "@foundry/lib/node/safe-fs";
import { SandboxError } from "../errors";

const REGULAR_FILE_MODE = 0o666;

function toSandboxError(error: SafeFsError): SandboxError {
  const options =
    error.cause === undefined ? undefined : { cause: error.cause };
  if (error.code === "aborted") {
    return new SandboxError("cancelled", error.message, options);
  }
  if (error.code === "short_write") {
    return new SandboxError("provider_failed", error.message, options);
  }
  return new SandboxError("invalid_contract", error.message, options);
}

async function runSafeFs<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error: unknown) {
    if (error instanceof SafeFsError) {
      throw toSandboxError(error);
    }
    throw error;
  }
}

export function isWithin(root: string, candidate: string): boolean {
  return isPathWithinRoot(root, candidate);
}

export function openContainedFile(
  root: string,
  relativePath: string
): Promise<FileHandle> {
  return runSafeFs(() => libOpenContainedFile(root, relativePath));
}

export function ensureContainedDirectory(
  root: string,
  relativePath: string
): Promise<string> {
  return runSafeFs(() => libEnsureContainedDirectory(root, relativePath));
}

export function chmodContainedDirectory(
  root: string,
  relativePath: string,
  mode: number
): Promise<void> {
  return runSafeFs(() => libChmodContainedDirectory(root, relativePath, mode));
}

export function openContainedWriteFile(
  root: string,
  relativePath: string,
  mode: number = REGULAR_FILE_MODE
): Promise<FileHandle> {
  return runSafeFs(() => libOpenContainedWriteFile(root, relativePath, mode));
}

export function writeHandleBytes(
  handle: FileHandle,
  bytes: Uint8Array,
  label: string
): Promise<void> {
  return runSafeFs(() => libWriteHandleBytes(handle, bytes, label));
}

export function writeContainedFile(
  root: string,
  relativePath: string,
  bytes: Uint8Array
): Promise<void> {
  return runSafeFs(() => libWriteContainedFile(root, relativePath, bytes));
}

export function readContainedLink(
  root: string,
  relativePath: string
): Promise<string> {
  return runSafeFs(() => libReadContainedLink(root, relativePath));
}

export function readContainedDirectory(
  root: string,
  dirPath: string
): Promise<Dirent[]> {
  return runSafeFs(() => libReadContainedDirectory(root, dirPath));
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
  try {
    return await libReadHandleBounded(handle, {
      ...(options.cancelMessage === undefined
        ? {}
        : { cancelMessage: options.cancelMessage }),
      ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error: unknown) {
    if (error instanceof SafeFsError) {
      if (error.code === "size_limit") {
        throw options.onLimitExceeded(error.bytes ?? 0);
      }
      throw toSandboxError(error);
    }
    throw error;
  }
}

export function compareHandlesByContent(
  a: FileHandle,
  b: FileHandle,
  signal?: AbortSignal
): Promise<boolean> {
  return runSafeFs(() => libCompareHandlesByContent(a, b, signal));
}

export function hashHandleSha256(
  handle: FileHandle,
  signal?: AbortSignal
): Promise<string> {
  return runSafeFs(async () => {
    const { digest } = await libHashHandleSha256(handle, {
      cancelMessage: "copy-on-write staging was cancelled",
      ...(signal === undefined ? {} : { signal }),
    });
    return digest;
  });
}
