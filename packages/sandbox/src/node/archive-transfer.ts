import { spawn } from "node:child_process";
import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createGzip } from "node:zlib";
import type { Container } from "../containers/contracts";
import { SandboxError } from "../errors";
import { normalizeSandboxPath } from "../path";
import type {
  Sandbox,
  SandboxProcessesFacet,
  SandboxWritable,
} from "../sandbox";
import { assertNotAborted } from "../sandbox-adapter";
import {
  assertPositiveLimit,
  assertSafeRelativePath,
  compileExclusions,
} from "../transfer";
import {
  openContainedFile,
  readContainedDirectory,
  readHandleBounded,
  writeContainedFile,
} from "./safe-fs";
import { createTarPayloadCounter, extractGzipTarStream } from "./tar-extract";

export interface ArchiveTransferOptions {
  readonly concurrency?: number;
  readonly exclude?: readonly string[];
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  readonly signal?: AbortSignal;
}

type TransferableSandbox = Sandbox & {
  readonly processes?: SandboxProcessesFacet;
};

interface DrainableWritable extends SandboxWritable {
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  once?(event: string, listener: (...args: unknown[]) => void): unknown;
}

async function drainText(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

const EDGE_SLASHES = /^\/+|\/+$/g;
const LEADING_SLASHES = /^\/+/;
const KILL_ESCALATION_MS = 250;

function createEscalatingKiller(
  targets: readonly { kill(signal: "SIGTERM" | "SIGKILL"): unknown }[]
): { readonly clear: () => void; readonly trigger: () => void } {
  let triggered = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    clear() {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
    trigger() {
      if (triggered) {
        return;
      }
      triggered = true;
      for (const target of targets) {
        target.kill("SIGTERM");
      }
      timer = setTimeout(() => {
        for (const target of targets) {
          target.kill("SIGKILL");
        }
      }, KILL_ESCALATION_MS);
      timer.unref?.();
    },
  };
}

function tarExcludeArgs(patterns: readonly string[] | undefined): string[] {
  if (patterns === undefined || patterns.length === 0) {
    return [];
  }
  const args: string[] = [];
  for (const raw of patterns) {
    const clean = raw.replaceAll("\\", "/").replace(EDGE_SLASHES, "");
    if (clean.length > 0) {
      args.push("--exclude", clean);
    }
  }
  return args;
}

async function writeWithBackpressure(
  stream: DrainableWritable,
  chunk: Uint8Array,
  signal?: AbortSignal
): Promise<void> {
  assertNotAborted(signal, "archive transfer was cancelled");
  if (stream.write(chunk) || stream.destroyed) {
    return;
  }
  if (typeof stream.once !== "function" || typeof stream.off !== "function") {
    throw new SandboxError(
      "unsupported",
      "archive transfer stdin signaled backpressure without drain notification support"
    );
  }
  const addOnce = stream.once.bind(stream);
  const remove = stream.off.bind(stream);
  await new Promise<void>((resolveDrain, rejectDrain) => {
    const cleanup = (): void => {
      remove("drain", onDone);
      remove("close", onDone);
      remove("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onDone = (): void => {
      cleanup();
      resolveDrain();
    };
    const onError = (error: unknown): void => {
      cleanup();
      rejectDrain(error);
    };
    const onAbort = (): void => {
      cleanup();
      rejectDrain(
        new SandboxError("cancelled", "archive transfer was cancelled")
      );
    };
    addOnce("drain", onDone);
    addOnce("close", onDone);
    addOnce("error", onError);
    if (signal?.aborted === true) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function collectHostFiles(
  root: string,
  options?: ArchiveTransferOptions
): Promise<Readonly<Record<string, Uint8Array>>> {
  assertPositiveLimit("maxFiles", options?.maxFiles);
  assertPositiveLimit("maxBytes", options?.maxBytes);
  const isExcluded = compileExclusions(options?.exclude);
  const files: Record<string, Uint8Array> = {};
  let count = 0;
  let totalBytes = 0;

  const recordFile = async (rel: string, fullPath: string): Promise<void> => {
    const info = await lstat(fullPath);
    if (!info.isFile() || info.isSymbolicLink()) {
      return;
    }
    count += 1;
    if (options?.maxFiles !== undefined && count > options.maxFiles) {
      throw new SandboxError(
        "invalid_contract",
        `transferDirectoryIn file count (${String(count)}) exceeds maxFiles limit (${String(options.maxFiles)})`,
        { details: { count, maxFiles: options.maxFiles } }
      );
    }
    const remaining =
      options?.maxBytes === undefined
        ? undefined
        : options.maxBytes - totalBytes;
    const handle = await openContainedFile(root, rel);
    let bytes: Uint8Array;
    try {
      bytes = await readHandleBounded(handle, {
        cancelMessage: "archive transfer was cancelled",
        ...(remaining === undefined ? {} : { maxBytes: remaining }),
        onLimitExceeded: (fileBytes) =>
          new SandboxError(
            "invalid_contract",
            `transferDirectoryIn size (${String(totalBytes + fileBytes)} bytes) exceeds maxBytes limit (${String(options?.maxBytes)})`,
            {
              details: {
                maxBytes: options?.maxBytes,
                totalBytes: totalBytes + fileBytes,
              },
            }
          ),
        ...(options?.signal === undefined ? {} : { signal: options.signal }),
      });
    } finally {
      await handle.close().catch(() => undefined);
    }
    totalBytes += bytes.byteLength;
    files[rel] = bytes;
  };

  const visit = async (currentRel: string, dirPath: string): Promise<void> => {
    assertNotAborted(options?.signal, "archive transfer was cancelled");
    const entries = await readContainedDirectory(root, dirPath);
    for (const entry of entries) {
      const rel =
        currentRel === "" ? entry.name : `${currentRel}/${entry.name}`;
      if (isExcluded(rel)) {
        continue;
      }
      const fullPath = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        await visit(rel, fullPath);
      } else {
        await recordFile(rel, fullPath);
      }
    }
  };

  await visit("", root);
  return files;
}

function ignoreStreamError(stream: unknown): void {
  if (
    typeof stream === "object" &&
    stream !== null &&
    "on" in stream &&
    typeof (stream as { on?: unknown }).on === "function"
  ) {
    (stream as { on: (event: string, listener: () => void) => void }).on(
      "error",
      () => undefined
    );
  }
}

function watchChildExit(
  child: ReturnType<typeof spawn>
): Promise<
  | { readonly code: number | null; readonly ok: true }
  | { readonly error: unknown; readonly ok: false }
> {
  return new Promise((resolveExit) => {
    child.once("error", (error) => resolveExit({ error, ok: false }));
    child.once("close", (code) => resolveExit({ code, ok: true }));
  });
}

async function streamTarIn(
  sandbox: TransferableSandbox,
  hostDir: string,
  targetDir: string,
  options?: ArchiveTransferOptions
): Promise<void> {
  const spawnGuest = sandbox.processes?.spawn;
  if (spawnGuest === undefined) {
    throw new SandboxError(
      "unsupported",
      "sandbox does not support piped processes"
    );
  }
  const guestTarget = normalizeSandboxPath(targetDir, sandbox.workingDirectory);
  const guestTar = await spawnGuest(
    ["sh", "-c", 'mkdir -p "$1" && tar -xzf - -C "$1"', "--", guestTarget],
    {
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    }
  );
  ignoreStreamError(guestTar.stdin);
  guestTar.stdout.resume();

  const hostArgs = [
    "-cf",
    "-",
    ...tarExcludeArgs(options?.exclude),
    "-C",
    hostDir,
    ".",
  ];
  const hostTar = spawn("tar", hostArgs, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const hostExitPromise = watchChildExit(hostTar);
  const hostStderrPromise = drainText(hostTar.stderr).catch(() => "");
  const guestStderrPromise = drainText(guestTar.stderr).catch(() => "");

  const gzip = createGzip();
  ignoreStreamError(gzip);
  const countPayload = createTarPayloadCounter({
    ...(options?.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    ...(options?.maxFiles === undefined ? {} : { maxFiles: options.maxFiles }),
  });

  const killer = createEscalatingKiller([hostTar, guestTar]);
  const abortBoth = (): void => {
    killer.trigger();
    gzip.destroy();
  };
  const signal = options?.signal;
  signal?.addEventListener("abort", abortBoth, { once: true });
  if (signal?.aborted === true) {
    abortBoth();
  }

  let feedError: unknown;
  let streamError: unknown;
  const feedGzip = (async () => {
    try {
      for await (const chunk of hostTar.stdout) {
        assertNotAborted(signal, "archive transfer was cancelled");
        const bytes =
          chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        countPayload(bytes);
        if (gzip.destroyed) {
          return;
        }
        await writeWithBackpressure(gzip, bytes, signal);
      }
      if (!gzip.destroyed) {
        gzip.end();
      }
    } catch (error: unknown) {
      if (streamError === undefined) {
        feedError = error;
      }
      abortBoth();
    }
  })();

  try {
    for await (const compressed of gzip) {
      assertNotAborted(signal, "archive transfer was cancelled");
      const bytes =
        compressed instanceof Uint8Array
          ? compressed
          : new Uint8Array(compressed);
      await writeWithBackpressure(guestTar.stdin, bytes, signal);
    }
    await feedGzip;
    guestTar.stdin.end();
  } catch (error: unknown) {
    if (feedError === undefined) {
      streamError = error;
    }
    abortBoth();
    guestTar.stdin.end();
  }

  const [hostExitResult, guestExitResult, hostStderr, guestStderr] =
    await Promise.all([
      hostExitPromise,
      guestTar.exited.then(
        (exit) => ({ exit, ok: true as const }),
        (error: unknown) => ({ error, ok: false as const })
      ),
      hostStderrPromise,
      guestStderrPromise,
      feedGzip,
    ]).finally(() => {
      killer.clear();
      signal?.removeEventListener("abort", abortBoth);
    });

  if (feedError !== undefined) {
    throw feedError;
  }
  if (streamError !== undefined) {
    throw streamError;
  }
  assertNotAborted(signal, "archive transfer was cancelled");
  if (!hostExitResult.ok) {
    throw hostExitResult.error;
  }
  if (!guestExitResult.ok) {
    throw guestExitResult.error;
  }
  if (hostExitResult.code !== 0) {
    throw new SandboxError(
      "provider_failed",
      `host tar failed (${String(hostExitResult.code)}): ${hostStderr.trim() || "unknown error"}`
    );
  }
  if (guestExitResult.exit.exitCode !== 0) {
    throw new SandboxError(
      "provider_failed",
      `guest tar extract failed (${String(guestExitResult.exit.exitCode)}): ${guestStderr.trim() || "unknown error"}`
    );
  }
}

async function streamTarOut(
  sandbox: TransferableSandbox,
  guestDir: string,
  hostDir: string,
  options?: ArchiveTransferOptions
): Promise<void> {
  const spawnGuest = sandbox.processes?.spawn;
  if (spawnGuest === undefined) {
    throw new SandboxError(
      "unsupported",
      "sandbox does not support piped processes"
    );
  }
  const normalizedGuest = normalizeSandboxPath(
    guestDir,
    sandbox.workingDirectory
  );
  const guestTar = await spawnGuest(
    [
      "tar",
      "-czf",
      "-",
      ...tarExcludeArgs(options?.exclude),
      "-C",
      normalizedGuest,
      ".",
    ],
    {
      ...(options?.signal === undefined ? {} : { signal: options.signal }),
    }
  );
  const guestStderrPromise = drainText(guestTar.stderr).catch(() => "");

  const killer = createEscalatingKiller([guestTar]);
  const abortGuest = (): void => {
    killer.trigger();
  };
  const signal = options?.signal;
  signal?.addEventListener("abort", abortGuest, { once: true });
  if (signal?.aborted === true) {
    abortGuest();
  }

  let extractError: unknown;
  try {
    await extractGzipTarStream(guestTar.stdout, hostDir, {
      ...(options?.exclude === undefined ? {} : { exclude: options.exclude }),
      ...(options?.maxBytes === undefined
        ? {}
        : { maxBytes: options.maxBytes }),
      ...(options?.maxFiles === undefined
        ? {}
        : { maxFiles: options.maxFiles }),
      onAbort: abortGuest,
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error: unknown) {
    extractError = error;
    abortGuest();
  }

  const [guestExitResult, guestStderr] = await Promise.all([
    guestTar.exited.then(
      (exit) => ({ exit, ok: true as const }),
      (error: unknown) => ({ error, ok: false as const })
    ),
    guestStderrPromise,
  ]).finally(() => {
    killer.clear();
    signal?.removeEventListener("abort", abortGuest);
  });

  if (extractError !== undefined) {
    throw extractError;
  }
  assertNotAborted(signal, "archive transfer was cancelled");
  if (!guestExitResult.ok) {
    throw guestExitResult.error;
  }
  if (guestExitResult.exit.exitCode !== 0) {
    throw new SandboxError(
      "provider_failed",
      `guest tar archive failed (${String(guestExitResult.exit.exitCode)}): ${guestStderr.trim() || "unknown error"}`
    );
  }
}

export async function transferDirectoryIn(
  sandbox: TransferableSandbox,
  hostDir: string,
  targetDir: string = sandbox.workingDirectory,
  options?: ArchiveTransferOptions
): Promise<void> {
  assertPositiveLimit("maxBytes", options?.maxBytes);
  assertPositiveLimit("maxFiles", options?.maxFiles);
  assertNotAborted(options?.signal, "archive transfer was cancelled");
  const resolvedSource = await realpath(resolve(hostDir));
  const stats = await stat(resolvedSource);
  if (!stats.isDirectory()) {
    throw new SandboxError(
      "invalid_contract",
      `transferDirectoryIn source must be a directory: ${hostDir}`
    );
  }
  if (sandbox.processes?.spawn !== undefined) {
    await streamTarIn(sandbox, resolvedSource, targetDir, options);
    return;
  }
  const files = await collectHostFiles(resolvedSource, options);
  const normalizedTarget = normalizeSandboxPath(
    targetDir,
    sandbox.workingDirectory
  );
  const prefix = normalizedTarget === "/" ? "" : normalizedTarget;
  const keyed: Record<string, Uint8Array> = {};
  for (const [rel, bytes] of Object.entries(files)) {
    keyed[`${prefix}/${rel}`] = bytes;
  }
  await sandbox.files.copyIn(keyed, {
    ...(options?.concurrency === undefined
      ? {}
      : { concurrency: options.concurrency }),
    ...(options?.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    ...(options?.maxFiles === undefined ? {} : { maxFiles: options.maxFiles }),
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
  });
}

export async function transferDirectoryOut(
  sandbox: TransferableSandbox,
  guestDir: string,
  hostDir: string,
  options?: ArchiveTransferOptions
): Promise<void> {
  assertPositiveLimit("maxBytes", options?.maxBytes);
  assertPositiveLimit("maxFiles", options?.maxFiles);
  assertNotAborted(options?.signal, "archive transfer was cancelled");
  await mkdir(hostDir, { recursive: true });
  const resolvedDest = await realpath(resolve(hostDir));
  if (sandbox.processes?.spawn !== undefined) {
    await streamTarOut(sandbox, guestDir, resolvedDest, options);
    return;
  }
  const normalizedGuest = normalizeSandboxPath(
    guestDir,
    sandbox.workingDirectory
  );
  const files = await sandbox.files.copyOut(normalizedGuest, {
    ...(options?.concurrency === undefined
      ? {}
      : { concurrency: options.concurrency }),
    ...(options?.exclude === undefined ? {} : { exclude: options.exclude }),
    ...(options?.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
    ...(options?.maxFiles === undefined ? {} : { maxFiles: options.maxFiles }),
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
  });
  const prefix = normalizedGuest === "/" ? "/" : `${normalizedGuest}/`;
  for (const [guestPath, bytes] of Object.entries(files)) {
    const rel = guestPath.startsWith(prefix)
      ? guestPath.slice(prefix.length)
      : guestPath.replace(LEADING_SLASHES, "");
    const safeRel = assertSafeRelativePath(rel);
    await writeContainedFile(resolvedDest, safeRel, bytes);
  }
}

export function createArchiveMaterializer(
  options?: ArchiveTransferOptions
): (
  container: Container,
  input: { readonly source: string; readonly target: string }
) => Promise<void> {
  return async (container, { source, target }) => {
    await transferDirectoryIn(container, source, target, options);
  };
}
