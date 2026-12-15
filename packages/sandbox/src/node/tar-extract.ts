import type { FileHandle } from "node:fs/promises";
import type { Writable } from "node:stream";
import { createGunzip } from "node:zlib";
import { SandboxError } from "../errors";
import { assertNotAborted } from "../sandbox-adapter";
import { compileExclusions } from "../transfer";
import {
  chmodContainedDirectory,
  ensureContainedDirectory,
  openContainedWriteFile,
  writeHandleBytes,
} from "./safe-fs";
import {
  assertDecompressedLimit,
  assertEntryLimit,
  assertTransferLimits,
  ByteQueue,
  beginMetaHeader,
  createFrameState,
  FALLBACK_FILE_MODE,
  finishMetaHeader,
  INTERIM_WRITE_MODE,
  metaKindFor,
  normalizeTarEntryPath,
  OWNER_DIR_ACCESS_MASK,
  paddingFor,
  parseTarHeader,
  type ResolvedTarLimits,
  resolveEffectiveHeader,
  resolveTarLimits,
  TAR_BLOCK_SIZE,
  type TarFrameState,
  verifyTrailingZeroBytes,
} from "./tar-frame";

interface TarExtractState extends TarFrameState {
  activeFile: FileHandle | undefined;
  activeMode: number;
  activePath: string;
  readonly dirModes: Map<string, number>;
  phase: "header" | "file" | "meta" | "pad" | "eof";
  trailingBytes: number;
}

export interface SafeTarExtractOptions {
  readonly exclude?: readonly string[];
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly onAbort?: () => void;
  readonly signal?: AbortSignal;
}

interface ExtractContext {
  readonly destRoot: string;
  readonly isExcluded: (relativePath: string) => boolean;
  readonly limits: ResolvedTarLimits;
  readonly signal?: AbortSignal;
}

async function handleTarHeader(
  block: Uint8Array,
  state: TarExtractState,
  context: ExtractContext
): Promise<void> {
  const header = parseTarHeader(block);
  if (header === null) {
    state.phase = "eof";
    return;
  }
  state.totalEntries += 1;
  assertEntryLimit("transferDirectoryOut", state.totalEntries, context.limits);

  const metaKind = metaKindFor(header.typeFlag);
  if (metaKind !== undefined) {
    state.phase = beginMetaHeader(state, metaKind, header.size);
    return;
  }
  const effective = resolveEffectiveHeader(header, state);
  if (header.typeFlag === "5") {
    if (effective.size !== 0) {
      throw new SandboxError(
        "invalid_contract",
        `directory entry ${JSON.stringify(effective.path)} must have size 0`
      );
    }
    const rel = normalizeTarEntryPath(effective.path);
    if (rel.length > 0 && !context.isExcluded(rel)) {
      await ensureContainedDirectory(context.destRoot, rel);
      // biome-ignore lint/suspicious/noBitwiseOperators: Ensure owner rwx so guest-chosen modes cannot lock out host extraction or cleanup.
      state.dirModes.set(rel, effective.mode | OWNER_DIR_ACCESS_MASK);
    }
    state.phase = "header";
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
  if (context.isExcluded(rel)) {
    state.remaining = effective.size + paddingFor(effective.size);
    state.phase = state.remaining === 0 ? "header" : "pad";
    return;
  }
  state.fileCount += 1;
  assertTransferLimits(
    "transferDirectoryOut",
    {
      files: state.fileCount,
      projectedBytes: state.totalBytes + effective.size,
    },
    context.limits
  );
  state.activePath = rel;
  state.activeMode = effective.mode;
  state.activeFileSize = effective.size;
  state.activeFile = await openContainedWriteFile(
    context.destRoot,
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

async function consumeExtractFileBytes(
  queue: ByteQueue,
  state: TarExtractState,
  limits: ResolvedTarLimits
): Promise<void> {
  const take = Math.min(queue.length, state.remaining);
  const payload = queue.take(take);
  assertTransferLimits(
    "transferDirectoryOut",
    {
      files: state.fileCount,
      projectedBytes: state.totalBytes + payload.byteLength,
    },
    limits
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
  state: TarExtractState,
  context: ExtractContext
): Promise<void> {
  while (state.phase !== "eof") {
    assertNotAborted(context.signal, "archive transfer was cancelled");
    if (state.phase === "header") {
      if (queue.length < TAR_BLOCK_SIZE) {
        return;
      }
      await handleTarHeader(queue.take(TAR_BLOCK_SIZE), state, context);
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
        state.phase = finishMetaHeader(state);
      }
      continue;
    }
    await consumeExtractFileBytes(queue, state, context.limits);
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
  const limits = resolveTarLimits(options);
  const context: ExtractContext = {
    destRoot,
    isExcluded: compileExclusions(options.exclude),
    limits,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  const state: TarExtractState = {
    ...createFrameState(),
    activeFile: undefined,
    activeMode: FALLBACK_FILE_MODE,
    activePath: "",
    dirModes: new Map<string, number>(),
    phase: "header",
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
  if (options.signal?.aborted === true) {
    onAbort();
  }

  let extractError: unknown;
  try {
    for await (const decompressed of gunzip) {
      const bytes =
        decompressed instanceof Uint8Array
          ? decompressed
          : new Uint8Array(decompressed);
      state.decompressedBytes += bytes.byteLength;
      assertDecompressedLimit(
        "transferDirectoryOut",
        state.decompressedBytes,
        limits
      );
      if (state.phase === "eof") {
        state.trailingBytes = verifyTrailingZeroBytes(
          bytes,
          state.trailingBytes
        );
        continue;
      }
      queue.push(bytes);
      await drainExtractQueue(queue, state, context);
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

interface CounterState extends TarFrameState {
  phase: "header" | "data" | "meta" | "pad" | "eof";
}

function stepCounterHeader(
  block: Uint8Array,
  state: CounterState,
  limits: ResolvedTarLimits
): void {
  const header = parseTarHeader(block);
  if (header === null) {
    state.phase = "eof";
    return;
  }
  state.totalEntries += 1;
  assertEntryLimit("transferDirectoryIn", state.totalEntries, limits);

  const metaKind = metaKindFor(header.typeFlag);
  if (metaKind !== undefined) {
    state.phase = beginMetaHeader(state, metaKind, header.size);
    return;
  }
  const effective = resolveEffectiveHeader(header, state);
  if (header.typeFlag === "5") {
    if (effective.size !== 0) {
      throw new SandboxError(
        "invalid_contract",
        `directory entry ${JSON.stringify(effective.path)} must have size 0`
      );
    }
    state.phase = "header";
    return;
  }
  if (header.typeFlag === "0") {
    state.fileCount += 1;
    assertTransferLimits(
      "transferDirectoryIn",
      {
        files: state.fileCount,
        projectedBytes: state.totalBytes + effective.size,
      },
      limits
    );
    state.activeFileSize = effective.size;
    state.remaining = effective.size;
    state.phase = state.remaining === 0 ? "header" : "data";
    return;
  }
  if (header.typeFlag === "1") {
    state.fileCount += 1;
    assertTransferLimits(
      "transferDirectoryIn",
      { files: state.fileCount, projectedBytes: state.totalBytes },
      limits
    );
  }
  state.remaining = effective.size + paddingFor(effective.size);
  state.phase = state.remaining === 0 ? "header" : "pad";
}

function stepCounterBody(
  queue: ByteQueue,
  state: CounterState,
  limits: ResolvedTarLimits
): void {
  const take = Math.min(queue.length, state.remaining);
  const slice = queue.take(take);
  state.remaining -= take;
  if (state.phase === "meta") {
    state.metaChunks.push(slice);
    if (state.remaining === 0) {
      state.phase = finishMetaHeader(state);
    }
    return;
  }
  if (state.phase === "data") {
    state.totalBytes += take;
    assertTransferLimits(
      "transferDirectoryIn",
      { files: state.fileCount, projectedBytes: state.totalBytes },
      limits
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
  limits: ResolvedTarLimits
): void {
  while (state.phase !== "eof") {
    if (state.phase === "header") {
      if (queue.length < TAR_BLOCK_SIZE) {
        return;
      }
      stepCounterHeader(queue.take(TAR_BLOCK_SIZE), state, limits);
      continue;
    }
    if (queue.length === 0) {
      return;
    }
    stepCounterBody(queue, state, limits);
  }
  queue.clear();
}

export function createTarPayloadCounter(options: {
  readonly maxBytes?: number;
  readonly maxFiles?: number;
}): (chunk: Uint8Array) => void {
  const queue = new ByteQueue();
  const limits = resolveTarLimits(options);
  const state: CounterState = {
    ...createFrameState(),
    phase: "header",
  };

  return (chunk: Uint8Array): void => {
    state.decompressedBytes += chunk.byteLength;
    assertDecompressedLimit(
      "transferDirectoryIn",
      state.decompressedBytes,
      limits
    );
    if (state.phase === "eof") {
      return;
    }
    queue.push(chunk);
    drainCounterQueue(queue, state, limits);
  };
}
