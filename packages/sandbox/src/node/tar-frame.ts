import { SandboxError } from "../errors";
import { assertSafeRelativePath } from "../transfer";

export const TAR_BLOCK_SIZE = 512;
export const OWNER_DIR_ACCESS_MASK = 0o700;
export const FALLBACK_FILE_MODE = 0o644;
export const INTERIM_WRITE_MODE = 0o600;

const SAFE_FILE_MODE_MASK = 0o755;
const MAX_TAR_META_BYTES = 64 * 1024;
const MAX_TAR_TOTAL_META_BYTES = 256 * 1024;
const MAX_TAR_TRAILING_BYTES = 64 * 1024;
const DEFAULT_MAX_TAR_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_TAR_FILES = 100_000;
const TAR_BLOCKING_HEADROOM_BYTES = 64 * 1024;
const TRAILING_NULS_AND_SPACES = /[\0 ]+$/;
const TRAILING_NULS = /\0+$/;
const LEADING_DOT_SLASH = /^(?:\.\/)+/;
const TRAILING_SLASHES = /\/+$/;
const STRICT_OCTAL = /^[0-7]+$/;
const STRICT_DECIMAL_INT = /^\d+$/;

const utf8Decoder = new TextDecoder();

type MetaKind = "gnu-longname" | "pax-global" | "pax-local";

export interface ParsedTarHeader {
  readonly hasMode: boolean;
  readonly mode: number;
  readonly name: string;
  readonly size: number;
  readonly typeFlag: string;
}

export interface ResolvedTarLimits {
  readonly maxBytes: number;
  readonly maxDecompressedBytes: number;
  readonly maxEntries: number;
  readonly maxFiles: number;
}

export interface TarFrameState {
  activeFileSize: number;
  decompressedBytes: number;
  fileCount: number;
  globalPax: Record<string, string>;
  metaChunks: Uint8Array[];
  metaKind: MetaKind | undefined;
  nextPax: Record<string, string>;
  pendingLongName: string | undefined;
  remaining: number;
  totalBytes: number;
  totalEntries: number;
  totalMetaBytes: number;
}

export function resolveTarLimits(options: {
  readonly maxBytes?: number;
  readonly maxFiles?: number;
}): ResolvedTarLimits {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_TAR_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_TAR_FILES;
  const maxEntries =
    options.maxFiles === undefined
      ? DEFAULT_MAX_TAR_FILES * 2
      : Math.max(maxFiles * 4 + 64, 256);
  const maxDecompressedBytes =
    maxBytes +
    maxEntries * (TAR_BLOCK_SIZE * 2) +
    MAX_TAR_TOTAL_META_BYTES +
    MAX_TAR_TRAILING_BYTES +
    TAR_BLOCKING_HEADROOM_BYTES;
  return { maxBytes, maxDecompressedBytes, maxEntries, maxFiles };
}

export function createFrameState(): TarFrameState {
  return {
    activeFileSize: 0,
    decompressedBytes: 0,
    fileCount: 0,
    globalPax: Object.create(null) as Record<string, string>,
    metaChunks: [],
    metaKind: undefined,
    nextPax: Object.create(null) as Record<string, string>,
    pendingLongName: undefined,
    remaining: 0,
    totalBytes: 0,
    totalEntries: 0,
    totalMetaBytes: 0,
  };
}

function isZeroBlock(block: Uint8Array): boolean {
  for (let i = 0; i < TAR_BLOCK_SIZE; i += 1) {
    if (block[i] !== 0) {
      return false;
    }
  }
  return true;
}

function hasUstarMagic(block: Uint8Array): boolean {
  return (
    block[257] === 0x75 &&
    block[258] === 0x73 &&
    block[259] === 0x74 &&
    block[260] === 0x61 &&
    block[261] === 0x72 &&
    block[262] === 0x00 &&
    block[263] === 0x30 &&
    block[264] === 0x30
  );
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

export function parseTarHeader(block: Uint8Array): ParsedTarHeader | null {
  if (isZeroBlock(block)) {
    return null;
  }
  verifyTarChecksum(block);
  const rawName = readTarString(block, 0, 100);
  const prefix = hasUstarMagic(block) ? readTarString(block, 345, 155) : "";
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
  const records = Object.create(null) as Record<string, string>;
  let offset = 0;
  while (offset < bytes.byteLength) {
    let space = offset;
    while (space < bytes.byteLength && bytes[space] !== 0x20) {
      space += 1;
    }
    if (space === offset || space >= bytes.byteLength) {
      throw new SandboxError(
        "invalid_contract",
        "malformed PAX extended header record: missing length delimiter"
      );
    }
    const lenRaw = utf8Decoder.decode(bytes.subarray(offset, space));
    if (!STRICT_DECIMAL_INT.test(lenRaw)) {
      throw new SandboxError(
        "invalid_contract",
        `malformed PAX record length: ${JSON.stringify(lenRaw)}`
      );
    }
    const len = Number(lenRaw);
    const minLen = space - offset + 2;
    if (
      !Number.isSafeInteger(len) ||
      len < minLen ||
      offset + len > bytes.byteLength
    ) {
      throw new SandboxError(
        "invalid_contract",
        `malformed PAX record length: ${JSON.stringify(lenRaw)}`
      );
    }
    if (bytes[offset + len - 1] !== 0x0a) {
      throw new SandboxError(
        "invalid_contract",
        "malformed PAX extended header record: missing trailing newline"
      );
    }
    const line = utf8Decoder.decode(
      bytes.subarray(space + 1, offset + len - 1)
    );
    const eq = line.indexOf("=");
    if (eq <= 0) {
      throw new SandboxError(
        "invalid_contract",
        "malformed PAX extended header record: missing key=value separator"
      );
    }
    records[line.slice(0, eq)] = line.slice(eq + 1);
    offset += len;
  }
  return records;
}

export function normalizeTarEntryPath(rawPath: string): string {
  if (rawPath === "" || rawPath.startsWith("/") || rawPath.startsWith("\\")) {
    throw new SandboxError(
      "invalid_contract",
      `path must be relative and stay within the root: ${JSON.stringify(rawPath)}`
    );
  }
  const trimmed = rawPath
    .replace(LEADING_DOT_SLASH, "")
    .replace(TRAILING_SLASHES, "");
  if (trimmed === "" || trimmed === ".") {
    return "";
  }
  return assertSafeRelativePath(trimmed);
}

export function paddingFor(size: number): number {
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

export function metaKindFor(typeFlag: string): MetaKind | undefined {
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

export function verifyTrailingZeroBytes(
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

export function assertDecompressedLimit(
  direction: "transferDirectoryIn" | "transferDirectoryOut",
  decompressedBytes: number,
  limits: ResolvedTarLimits
): void {
  if (decompressedBytes > limits.maxDecompressedBytes) {
    throw new SandboxError(
      "invalid_contract",
      `${direction} archive stream (${String(decompressedBytes)} bytes) exceeds limit (${String(limits.maxDecompressedBytes)} bytes)`,
      {
        details: {
          decompressedBytes,
          maxBytes: limits.maxBytes,
          maxDecompressedBytes: limits.maxDecompressedBytes,
        },
      }
    );
  }
}

export function assertEntryLimit(
  direction: "transferDirectoryIn" | "transferDirectoryOut",
  totalEntries: number,
  limits: ResolvedTarLimits
): void {
  if (totalEntries > limits.maxEntries) {
    throw new SandboxError(
      "invalid_contract",
      `${direction} archive entry count (${String(totalEntries)}) exceeds limit (${String(limits.maxEntries)})`,
      {
        details: {
          count: totalEntries,
          maxEntries: limits.maxEntries,
          maxFiles: limits.maxFiles,
        },
      }
    );
  }
}

export function assertTransferLimits(
  direction: "transferDirectoryIn" | "transferDirectoryOut",
  counts: { readonly files: number; readonly projectedBytes: number },
  limits: ResolvedTarLimits
): void {
  if (counts.files > limits.maxFiles) {
    throw new SandboxError(
      "invalid_contract",
      `${direction} file count (${String(counts.files)}) exceeds maxFiles limit (${String(limits.maxFiles)})`,
      { details: { count: counts.files, maxFiles: limits.maxFiles } }
    );
  }
  if (counts.projectedBytes > limits.maxBytes) {
    throw new SandboxError(
      "invalid_contract",
      `${direction} size (${String(counts.projectedBytes)} bytes) exceeds maxBytes limit (${String(limits.maxBytes)})`,
      {
        details: {
          maxBytes: limits.maxBytes,
          totalBytes: counts.projectedBytes,
        },
      }
    );
  }
}

export function beginMetaHeader(
  state: TarFrameState,
  metaKind: MetaKind,
  size: number
): "header" | "meta" {
  state.totalMetaBytes = assertMetadataSize(size, state.totalMetaBytes);
  state.metaChunks = [];
  state.metaKind = metaKind;
  state.remaining = size;
  return size === 0 ? "header" : "meta";
}

export function finishMetaHeader(state: TarFrameState): "header" | "pad" {
  const combined = concatUint8Arrays(state.metaChunks);
  if (state.metaKind === "pax-local") {
    Object.assign(state.nextPax, parsePaxRecords(combined));
  } else if (state.metaKind === "pax-global") {
    Object.assign(state.globalPax, parsePaxRecords(combined));
  } else if (state.metaKind === "gnu-longname") {
    state.pendingLongName = utf8Decoder
      .decode(combined)
      .replace(TRAILING_NULS, "");
  }
  state.metaChunks = [];
  state.metaKind = undefined;
  state.remaining = paddingFor(combined.byteLength);
  return state.remaining === 0 ? "header" : "pad";
}

export function resolveEffectiveHeader(
  header: ParsedTarHeader,
  state: TarFrameState
): { readonly mode: number; readonly path: string; readonly size: number } {
  const mergedPax = Object.assign(
    Object.create(null) as Record<string, string>,
    state.globalPax,
    state.nextPax
  );
  const rawName = mergedPax.path ?? state.pendingLongName ?? header.name;
  const size = resolveEntrySize(header.size, mergedPax.size);
  state.nextPax = Object.create(null) as Record<string, string>;
  state.pendingLongName = undefined;
  // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode mask strips setuid/setgid/sticky and caps permissions at 0o755.
  const maskedMode = header.mode & SAFE_FILE_MODE_MASK;
  const safeMode = header.hasMode ? maskedMode : FALLBACK_FILE_MODE;
  return { mode: safeMode, path: rawName, size };
}

export class ByteQueue {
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
