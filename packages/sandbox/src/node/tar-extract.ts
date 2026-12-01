import type { FileHandle } from "node:fs/promises";
import type { Writable } from "node:stream";
import { createGunzip } from "node:zlib";
import { SandboxError } from "../errors";
import { assertNotAborted } from "../sandbox-adapter";
import { assertSafeRelativePath } from "../transfer";
import {
  chmodContainedDirectory,
  ensureContainedDirectory,
  openContainedWriteFile,
  writeHandleBytes,
} from "./safe-fs";

const TAR_BLOCK_SIZE = 512;
const SAFE_FILE_MODE_MASK = 0o755;
const FALLBACK_FILE_MODE = 0o644;
const INTERIM_WRITE_MODE = 0o600;
const MAX_TAR_META_BYTES = 64 * 1024;
const MAX_TAR_TOTAL_META_BYTES = 256 * 1024;
const MAX_TAR_TRAILING_BYTES = 64 * 1024;
const TRAILING_NULS_AND_SPACES = /[\0 ]+$/;
const TRAILING_NULS = /\0+$/;
const LEADING_DOT_SLASH = /^(?:\.\/)+/;
const TRAILING_SLASHES = /\/+$/;
const TRAILING_NEWLINE = /\n$/;
const STRICT_OCTAL = /^[0-7]+$/;
const STRICT_DECIMAL_INT = /^\d+$/;

const utf8Decoder = new TextDecoder();

interface ParsedTarHeader {
  readonly hasMode: boolean;
  readonly mode: number;
  readonly name: string;
  readonly size: number;
  readonly typeFlag: string;
}

function isZeroBlock(block: Uint8Array): boolean {
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    if (block[i] !== 0) {
      return false;
    }
  }
  return true;
}

function readTarString(
  block: Uint8Array,
  start: number,
  length: number
): string {
  let end = start;
  const limit = start + length;
  while (end < limit && block[end] !== 0) {
    end += 1;
  }
  return utf8Decoder.decode(block.subarray(start, end));
}

function readTarOctal(
  block: Uint8Array,
  start: number,
  length: number
): { readonly present: boolean; readonly value: number } {
  if (block[start] === 0x80) {
    let value = 0;
    for (let i = 1; i < length; i += 1) {
      value = value * 256 + (block[start + i] ?? 0);
      if (!Number.isSafeInteger(value)) {
        throw new SandboxError(
          "invalid_contract",
          "tar base-256 numeric field exceeds safe integer range"
        );
      }
    }
    return { present: true, value };
  }
  const raw = readTarString(block, start, length)
    .replace(TRAILING_NULS_AND_SPACES, "")
    .trim();
  if (raw.length === 0) {
    return { present: false, value: 0 };
  }
  if (!STRICT_OCTAL.test(raw)) {
    throw new SandboxError(
      "invalid_contract",
      `invalid tar octal field: ${JSON.stringify(raw)}`
    );
  }
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new SandboxError(
      "invalid_contract",
      `invalid tar octal field: ${JSON.stringify(raw)}`
    );
  }
  return { present: true, value: parsed };
}

function resolveEntrySize(
  headerSize: number,
  paxSizeRaw: string | undefined
): number {
  if (paxSizeRaw === undefined) {
    if (!Number.isSafeInteger(headerSize) || headerSize < 0) {
      throw new SandboxError(
        "invalid_contract",
        `invalid tar entry size: ${String(headerSize)}`
      );
    }
    return headerSize;
  }
  if (!STRICT_DECIMAL_INT.test(paxSizeRaw)) {
    throw new SandboxError(
      "invalid_contract",
      `invalid PAX size header: ${JSON.stringify(paxSizeRaw)}`
    );
  }
  const parsed = Number(paxSizeRaw);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new SandboxError(
      "invalid_contract",
      `PAX size header exceeds safe integer range: ${JSON.stringify(paxSizeRaw)}`
    );
  }
  return parsed;
}

function verifyTarChecksum(block: Uint8Array): void {
  const expected = readTarOctal(block, 148, 8).value;
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    const byte = i >= 148 && i < 156 ? 32 : (block[i] ?? 0);
    unsignedSum += byte;
    signedSum += byte > 127 ? byte - 256 : byte;
  }
  if (expected !== unsignedSum && expected !== signedSum) {
    throw new SandboxError("invalid_contract", "corrupt tar header checksum");
  }
}

function parseTarHeader(block: Uint8Array): ParsedTarHeader | null {
  if (isZeroBlock(block)) {
    return null;
  }
  verifyTarChecksum(block);
  const rawName = readTarString(block, 0, 100);
  const prefix = readTarString(block, 345, 155);
  const name = prefix.length > 0 ? `${prefix}/${rawName}` : rawName;
  const modeField = readTarOctal(block, 100, 8);
  const sizeField = readTarOctal(block, 124, 12);
  const typeByte = block[156] ?? 0;
  const typeFlag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
  return {
    hasMode: modeField.present,
    mode: modeField.value,
    name,
    size: sizeField.value,
    typeFlag,
  };
}

function parsePaxRecords(bytes: Uint8Array): Readonly<Record<string, string>> {
  const records: Record<string, string> = {};
  let offset = 0;
  while (offset < bytes.byteLength) {
    let space = offset;
    while (space < bytes.byteLength && bytes[space] !== 0x20) {
      space += 1;
    }
    if (space >= bytes.byteLength) {
      break;
    }
    const len = Number.parseInt(
      utf8Decoder.decode(bytes.subarray(offset, space)),
      10
    );
    if (!Number.isFinite(len) || len <= 0 || offset + len > bytes.byteLength) {
      break;
    }
    const line = utf8Decoder
      .decode(bytes.subarray(space + 1, offset + len))
      .replace(TRAILING_NEWLINE, "");
    const eq = line.indexOf("=");
    if (eq !== -1) {
      records[line.slice(0, eq)] = line.slice(eq + 1);
    }
    offset += len;
  }
  return records;
}

function normalizeTarEntryPath(rawPath: string): string {
  const trimmed = rawPath
    .replace(LEADING_DOT_SLASH, "")
    .replace(TRAILING_SLASHES, "");
  if (trimmed === "" || trimmed === ".") {
    return "";
  }
  return assertSafeRelativePath(trimmed);
}

function paddingFor(size: number): number {
  const remainder = size % TAR_BLOCK_SIZE;
  return remainder === 0 ? 0 : TAR_BLOCK_SIZE - remainder;
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function metaKindFor(
  typeFlag: string
): "gnu-longname" | "pax-global" | "pax-local" | undefined {
  if (typeFlag === "x") {
    return "pax-local";
  }
  if (typeFlag === "g") {
    return "pax-global";
  }
  if (typeFlag === "L") {
    return "gnu-longname";
  }
  return undefined;
}

function assertMetadataSize(
  entryBytes: number,
  totalMetaBytes: number
): number {
  if (entryBytes > MAX_TAR_META_BYTES) {
    throw new SandboxError(
      "invalid_contract",
      `tar metadata entry (${String(entryBytes)} bytes) exceeds limit (${String(MAX_TAR_META_BYTES)} bytes)`
    );
  }
  const nextTotal = totalMetaBytes + entryBytes;
  if (nextTotal > MAX_TAR_TOTAL_META_BYTES) {
    throw new SandboxError(
      "invalid_contract",
      `tar metadata total (${String(nextTotal)} bytes) exceeds limit (${String(MAX_TAR_TOTAL_META_BYTES)} bytes)`
    );
  }
  return nextTotal;
}

function verifyTrailingZeroBytes(
  chunk: Uint8Array,
  currentTrailing: number
): number {
  const next = currentTrailing + chunk.byteLength;
  if (next > MAX_TAR_TRAILING_BYTES) {
    throw new SandboxError(
      "invalid_contract",
      `trailing data after tar end-of-archive (${String(next)} bytes) exceeds limit (${String(MAX_TAR_TRAILING_BYTES)} bytes)`
    );
  }
  for (let i = 0; i < chunk.byteLength; i += 1) {
    if (chunk[i] !== 0) {
      throw new SandboxError(
        "invalid_contract",
        "unexpected non-zero trailing data after tar end-of-archive"
      );
    }
  }
  return next;
}

class ByteQueue {
  readonly #chunks: Uint8Array[] = [];
  #headOffset = 0;
  #length = 0;

  get length(): number {
    return this.#length;
  }

  clear(): void {
    this.#chunks.length = 0;
    this.#headOffset = 0;
    this.#length = 0;
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) {
      return;
    }
    this.#chunks.push(chunk);
    this.#length += chunk.byteLength;
  }

  take(count: number): Uint8Array {
    if (count === 0) {
      return new Uint8Array(0);
    }
    const [head] = this.#chunks;
    if (head !== undefined && head.byteLength - this.#headOffset >= count) {
      const slice = head.subarray(this.#headOffset, this.#headOffset + count);
      this.#headOffset += count;
      this.#length -= count;
      if (this.#headOffset === head.byteLength) {
        this.#chunks.shift();
        this.#headOffset = 0;
      }
      return slice;
    }
    const out = new Uint8Array(count);
    let written = 0;
    while (written < count) {
      const [current] = this.#chunks;
      if (current === undefined) {
        break;
      }
      const available = current.byteLength - this.#headOffset;
      const toCopy = Math.min(available, count - written);
      out.set(
        current.subarray(this.#headOffset, this.#headOffset + toCopy),
        written
      );
      written += toCopy;
      this.#headOffset += toCopy;
      this.#length -= toCopy;
      if (this.#headOffset === current.byteLength) {
        this.#chunks.shift();
        this.#headOffset = 0;
      }
    }
    return out;
  }
}

interface TarExtractState {
  activeFile: FileHandle | undefined;
  activeFileSize: number;
  activeMode: number;
  activePath: string;
  readonly dirModes: Map<string, number>;
  fileCount: number;
  globalPax: Record<string, string>;
  metaChunks: Uint8Array[];
  metaKind: "gnu-longname" | "pax-global" | "pax-local" | undefined;
  nextPax: Record<string, string>;
  pendingLongName: string | undefined;
  phase: "header" | "file" | "meta" | "pad" | "eof";
  remaining: number;
  totalBytes: number;
  totalMetaBytes: number;
  trailingBytes: number;
}

export interface SafeTarExtractOptions {
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly onAbort?: () => void;
  readonly signal?: AbortSignal;
}

function assertTransferLimits(
  direction: "transferDirectoryIn" | "transferDirectoryOut",
  counts: { readonly files: number; readonly projectedBytes: number },
  options: { readonly maxBytes?: number; readonly maxFiles?: number }
): void {
  if (options.maxFiles !== undefined && counts.files > options.maxFiles) {
    throw new SandboxError(
      "invalid_contract",
      `${direction} file count (${String(counts.files)}) exceeds maxFiles limit (${String(options.maxFiles)})`,
      { details: { count: counts.files, maxFiles: options.maxFiles } }
    );
  }
  if (
    options.maxBytes !== undefined &&
    counts.projectedBytes > options.maxBytes
  ) {
    throw new SandboxError(
      "invalid_contract",
      `${direction} size (${String(counts.projectedBytes)} bytes) exceeds maxBytes limit (${String(options.maxBytes)})`,
      {
        details: {
          maxBytes: options.maxBytes,
          totalBytes: counts.projectedBytes,
        },
      }
    );
  }
}

function resolveEffectiveHeader(
  header: ParsedTarHeader,
  state: TarExtractState
): { readonly mode: number; readonly path: string; readonly size: number } {
  const mergedPax = { ...state.globalPax, ...state.nextPax };
  const rawName = mergedPax.path ?? state.pendingLongName ?? header.name;
  const size = resolveEntrySize(header.size, mergedPax.size);
  state.nextPax = {};
  state.pendingLongName = undefined;
  // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode mask strips setuid/setgid/sticky and caps permissions at 0o755.
  const maskedMode = header.mode & SAFE_FILE_MODE_MASK;
  const safeMode = header.hasMode ? maskedMode : FALLBACK_FILE_MODE;
  return { mode: safeMode, path: rawName, size };
}

async function handleTarHeader(
  block: Uint8Array,
  destRoot: string,
  state: TarExtractState,
  options: SafeTarExtractOptions
): Promise<void> {
  const header = parseTarHeader(block);
  if (header === null) {
    state.phase = "eof";
    return;
  }
  const metaKind = metaKindFor(header.typeFlag);
  if (metaKind !== undefined) {
    state.totalMetaBytes = assertMetadataSize(
      header.size,
      state.totalMetaBytes
    );
    state.metaChunks = [];
    state.metaKind = metaKind;
    state.remaining = header.size;
    state.phase = header.size === 0 ? "header" : "meta";
    return;
  }
  const effective = resolveEffectiveHeader(header, state);
  if (header.typeFlag === "5") {
    const rel = normalizeTarEntryPath(effective.path);
    if (rel.length > 0) {
      await ensureContainedDirectory(destRoot, rel);
      state.dirModes.set(rel, effective.mode);
    }
    state.remaining = effective.size + paddingFor(effective.size);
    state.phase = state.remaining === 0 ? "header" : "pad";
    return;
  }
  if (header.typeFlag !== "0") {
    throw new SandboxError(
      "invalid_contract",
      `unsupported tar entry type ${JSON.stringify(header.typeFlag)} for ${JSON.stringify(effective.path)}`
    );
  }
  const rel = normalizeTarEntryPath(effective.path);
  if (rel.length === 0) {
    throw new SandboxError(
      "invalid_contract",
      `invalid regular file path in archive: ${JSON.stringify(effective.path)}`
    );
  }
  state.fileCount += 1;
  assertTransferLimits(
    "transferDirectoryOut",
    {
      files: state.fileCount,
      projectedBytes: state.totalBytes + effective.size,
    },
    options
  );
  state.activePath = rel;
  state.activeMode = effective.mode;
  state.activeFileSize = effective.size;
  state.activeFile = await openContainedWriteFile(
    destRoot,
    rel,
    INTERIM_WRITE_MODE
  );
  if (effective.size === 0) {
    await state.activeFile.chmod(effective.mode);
    await state.activeFile.close();
    state.activeFile = undefined;
    state.phase = "header";
    return;
  }
  state.remaining = effective.size;
  state.phase = "file";
}

function finishExtractMeta(state: TarExtractState): void {
  const combined = concatUint8Arrays(state.metaChunks);
  if (state.metaKind === "pax-local") {
    state.nextPax = { ...state.nextPax, ...parsePaxRecords(combined) };
  } else if (state.metaKind === "pax-global") {
    state.globalPax = { ...state.globalPax, ...parsePaxRecords(combined) };
  } else if (state.metaKind === "gnu-longname") {
    state.pendingLongName = utf8Decoder
      .decode(combined)
      .replace(TRAILING_NULS, "");
  }
  state.metaChunks = [];
  state.metaKind = undefined;
  state.remaining = paddingFor(combined.byteLength);
  state.phase = state.remaining === 0 ? "header" : "pad";
}

async function consumeExtractFileBytes(
  queue: ByteQueue,
  state: TarExtractState,
  options: SafeTarExtractOptions
): Promise<void> {
  const take = Math.min(queue.length, state.remaining);
  const payload = queue.take(take);
  assertTransferLimits(
    "transferDirectoryOut",
    {
      files: state.fileCount,
      projectedBytes: state.totalBytes + payload.byteLength,
    },
    options
  );
  if (state.activeFile !== undefined) {
    await writeHandleBytes(state.activeFile, payload, state.activePath);
  }
  state.totalBytes += payload.byteLength;
  state.remaining -= take;
  if (state.remaining === 0) {
    if (state.activeFile !== undefined) {
      await state.activeFile.chmod(state.activeMode);
      await state.activeFile.close();
      state.activeFile = undefined;
    }
    state.remaining = paddingFor(state.activeFileSize);
    state.phase = state.remaining === 0 ? "header" : "pad";
  }
}

async function drainExtractQueue(
  queue: ByteQueue,
  destRoot: string,
  state: TarExtractState,
  options: SafeTarExtractOptions
): Promise<void> {
  while (state.phase !== "eof") {
    assertNotAborted(options.signal, "archive transfer was cancelled");
    if (state.phase === "header") {
      if (queue.length < TAR_BLOCK_SIZE) {
        return;
      }
      await handleTarHeader(
        queue.take(TAR_BLOCK_SIZE),
        destRoot,
        state,
        options
      );
      continue;
    }
    if (queue.length === 0) {
      return;
    }
    if (state.phase === "pad") {
      const skip = Math.min(queue.length, state.remaining);
      queue.take(skip);
      state.remaining -= skip;
      if (state.remaining === 0) {
        state.phase = "header";
      }
      continue;
    }
    if (state.phase === "meta") {
      const take = Math.min(queue.length, state.remaining);
      state.metaChunks.push(queue.take(take));
      state.remaining -= take;
      if (state.remaining === 0) {
        finishExtractMeta(state);
      }
      continue;
    }
    await consumeExtractFileBytes(queue, state, options);
  }
  if (queue.length > 0) {
    const leftover = queue.take(queue.length);
    state.trailingBytes = verifyTrailingZeroBytes(
      leftover,
      state.trailingBytes
    );
    queue.clear();
  }
}

async function applyDirectoryModes(
  destRoot: string,
  dirModes: ReadonlyMap<string, number>
): Promise<void> {
  const ordered = [...dirModes.entries()].sort(
    ([relA], [relB]) => relB.length - relA.length
  );
  for (const [rel, mode] of ordered) {
    await chmodContainedDirectory(destRoot, rel, mode);
  }
}

async function writeToNodeWritable(
  writable: Writable,
  chunk: Uint8Array,
  signal?: AbortSignal
): Promise<void> {
  assertNotAborted(signal, "archive transfer was cancelled");
  if (writable.destroyed || writable.write(chunk)) {
    return;
  }
  await new Promise<void>((resolveDrain, rejectDrain) => {
    const cleanup = (): void => {
      writable.off("drain", onDone);
      writable.off("close", onDone);
      writable.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onDone = (): void => {
      cleanup();
      resolveDrain();
    };
    const onError = (error: Error): void => {
      cleanup();
      rejectDrain(error);
    };
    const onAbort = (): void => {
      cleanup();
      rejectDrain(
        new SandboxError("cancelled", "archive transfer was cancelled")
      );
    };
    writable.once("drain", onDone);
    writable.once("close", onDone);
    writable.once("error", onError);
    if (signal?.aborted === true) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function extractGzipTarStream(
  source: AsyncIterable<Uint8Array>,
  destRoot: string,
  options: SafeTarExtractOptions = {}
): Promise<void> {
  const gunzip = createGunzip();
  const queue = new ByteQueue();
  const state: TarExtractState = {
    activeFile: undefined,
    activeFileSize: 0,
    activeMode: FALLBACK_FILE_MODE,
    activePath: "",
    dirModes: new Map<string, number>(),
    fileCount: 0,
    globalPax: {},
    metaChunks: [],
    metaKind: undefined,
    nextPax: {},
    pendingLongName: undefined,
    phase: "header",
    remaining: 0,
    totalBytes: 0,
    totalMetaBytes: 0,
    trailingBytes: 0,
  };

  const iterator = source[Symbol.asyncIterator]();
  const stopProducer = (): void => {
    options.onAbort?.();
    iterator.return?.().catch(() => undefined);
  };

  const pumpSource = (async () => {
    try {
      for (;;) {
        assertNotAborted(options.signal, "archive transfer was cancelled");
        if (gunzip.destroyed) {
          return;
        }
        const next = await iterator.next();
        if (next.done === true) {
          break;
        }
        if (gunzip.destroyed) {
          return;
        }
        await writeToNodeWritable(gunzip, next.value, options.signal);
      }
      if (!gunzip.destroyed) {
        gunzip.end();
      }
    } catch (error: unknown) {
      gunzip.destroy(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  })();
  // Always observe rejections so early consumer exits never produce an unhandled rejection.
  pumpSource.catch(() => undefined);

  const onAbort = (): void => {
    gunzip.destroy(
      new SandboxError("cancelled", "archive transfer was cancelled")
    );
    stopProducer();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  let extractError: unknown;
  try {
    for await (const decompressed of gunzip) {
      const bytes =
        decompressed instanceof Uint8Array
          ? decompressed
          : new Uint8Array(decompressed);
      if (state.phase === "eof") {
        state.trailingBytes = verifyTrailingZeroBytes(
          bytes,
          state.trailingBytes
        );
        continue;
      }
      queue.push(bytes);
      await drainExtractQueue(queue, destRoot, state, options);
    }
    if (
      (state.phase !== "eof" && state.phase !== "header") ||
      (state.phase === "header" && queue.length > 0)
    ) {
      throw new SandboxError("invalid_contract", "truncated tar archive");
    }
    await applyDirectoryModes(destRoot, state.dirModes);
  } catch (error: unknown) {
    extractError = error;
    gunzip.destroy();
    stopProducer();
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    if (state.activeFile !== undefined) {
      await state.activeFile.close().catch(() => undefined);
      state.activeFile = undefined;
    }
    if (extractError === undefined && !options.signal?.aborted) {
      await pumpSource.catch(() => undefined);
    }
  }
  if (extractError !== undefined) {
    throw extractError;
  }
}

interface CounterState {
  activeFileSize: number;
  fileCount: number;
  globalPax: Record<string, string>;
  metaChunks: Uint8Array[];
  metaKind: "pax-global" | "pax-local" | undefined;
  nextPax: Record<string, string>;
  phase: "header" | "data" | "meta" | "pad" | "eof";
  remaining: number;
  totalBytes: number;
  totalMetaBytes: number;
}

function stepCounterHeader(
  block: Uint8Array,
  state: CounterState,
  options: { readonly maxBytes?: number; readonly maxFiles?: number }
): void {
  const header = parseTarHeader(block);
  if (header === null) {
    state.phase = "eof";
    return;
  }
  if (header.typeFlag === "x" || header.typeFlag === "g") {
    state.totalMetaBytes = assertMetadataSize(
      header.size,
      state.totalMetaBytes
    );
    state.metaChunks = [];
    state.metaKind = header.typeFlag === "x" ? "pax-local" : "pax-global";
    state.remaining = header.size;
    state.phase = state.remaining === 0 ? "header" : "meta";
    return;
  }
  const merged = { ...state.globalPax, ...state.nextPax };
  state.nextPax = {};
  const size = resolveEntrySize(header.size, merged.size);
  if (header.typeFlag === "0") {
    state.fileCount += 1;
    assertTransferLimits(
      "transferDirectoryIn",
      { files: state.fileCount, projectedBytes: state.totalBytes + size },
      options
    );
    state.activeFileSize = size;
    state.remaining = size;
    state.phase = state.remaining === 0 ? "header" : "data";
    return;
  }
  if (header.typeFlag === "1") {
    state.fileCount += 1;
    assertTransferLimits(
      "transferDirectoryIn",
      { files: state.fileCount, projectedBytes: state.totalBytes },
      options
    );
  }
  state.remaining = size + paddingFor(size);
  state.phase = state.remaining === 0 ? "header" : "pad";
}

function finishCounterMeta(state: CounterState): void {
  const combined = concatUint8Arrays(state.metaChunks);
  if (state.metaKind === "pax-local") {
    state.nextPax = { ...state.nextPax, ...parsePaxRecords(combined) };
  } else if (state.metaKind === "pax-global") {
    state.globalPax = { ...state.globalPax, ...parsePaxRecords(combined) };
  }
  state.metaChunks = [];
  state.metaKind = undefined;
  state.remaining = paddingFor(combined.byteLength);
  state.phase = state.remaining === 0 ? "header" : "pad";
}

function stepCounterBody(
  queue: ByteQueue,
  state: CounterState,
  options: { readonly maxBytes?: number; readonly maxFiles?: number }
): void {
  const take = Math.min(queue.length, state.remaining);
  const slice = queue.take(take);
  state.remaining -= take;
  if (state.phase === "meta") {
    state.metaChunks.push(slice);
    if (state.remaining === 0) {
      finishCounterMeta(state);
    }
    return;
  }
  if (state.phase === "data") {
    state.totalBytes += take;
    assertTransferLimits(
      "transferDirectoryIn",
      { files: state.fileCount, projectedBytes: state.totalBytes },
      options
    );
    if (state.remaining === 0) {
      state.remaining = paddingFor(state.activeFileSize);
      state.phase = state.remaining === 0 ? "header" : "pad";
    }
    return;
  }
  if (state.remaining === 0) {
    state.phase = "header";
  }
}

function drainCounterQueue(
  queue: ByteQueue,
  state: CounterState,
  options: { readonly maxBytes?: number; readonly maxFiles?: number }
): void {
  while (state.phase !== "eof") {
    if (state.phase === "header") {
      if (queue.length < TAR_BLOCK_SIZE) {
        return;
      }
      stepCounterHeader(queue.take(TAR_BLOCK_SIZE), state, options);
      continue;
    }
    if (queue.length === 0) {
      return;
    }
    stepCounterBody(queue, state, options);
  }
  queue.clear();
}

export function createTarPayloadCounter(options: {
  readonly maxBytes?: number;
  readonly maxFiles?: number;
}): (chunk: Uint8Array) => void {
  const queue = new ByteQueue();
  const state: CounterState = {
    activeFileSize: 0,
    fileCount: 0,
    globalPax: {},
    metaChunks: [],
    metaKind: undefined,
    nextPax: {},
    phase: "header",
    remaining: 0,
    totalBytes: 0,
    totalMetaBytes: 0,
  };

  return (chunk: Uint8Array): void => {
    if (state.phase === "eof") {
      return;
    }
    queue.push(chunk);
    drainCounterQueue(queue, state, options);
  };
}
