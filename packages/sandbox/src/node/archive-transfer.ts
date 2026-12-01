import { spawn } from "node:child_process";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Container } from "../containers/contracts";
import { SandboxError } from "../errors";
import { normalizeSandboxPath } from "../path";
import type { Sandbox, SandboxProcessesFacet } from "../sandbox";
import { assertNotAborted } from "../sandbox-adapter";
import {
  assertPositiveLimit,
  assertSafeRelativePath,
  compileExclusions,
} from "../transfer";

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

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || !(rel.startsWith("..") || isAbsolute(rel));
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
    if (!info.isFile()) {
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
    const bytes = new Uint8Array(await readFile(fullPath));
    totalBytes += bytes.byteLength;
    if (options?.maxBytes !== undefined && totalBytes > options.maxBytes) {
      throw new SandboxError(
        "invalid_contract",
        `transferDirectoryIn size (${String(totalBytes)} bytes) exceeds maxBytes limit (${String(options.maxBytes)})`,
        { details: { maxBytes: options.maxBytes, totalBytes } }
      );
    }
    files[rel] = bytes;
  };

  const visit = async (currentRel: string, dirPath: string): Promise<void> => {
    assertNotAborted(options?.signal, "archive transfer was cancelled");
    const entries = await readdir(dirPath, { withFileTypes: true });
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
    "-czf",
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

  const abortBoth = (): void => {
    hostTar.kill("SIGTERM");
    guestTar.kill("SIGTERM");
  };
  const signal = options?.signal;
  signal?.addEventListener("abort", abortBoth, { once: true });

  let streamError: unknown;
  let totalBytes = 0;
  try {
    for await (const chunk of hostTar.stdout) {
      if (signal?.aborted === true) {
        throw new SandboxError("cancelled", "archive transfer was cancelled");
      }
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      totalBytes += bytes.byteLength;
      if (options?.maxBytes !== undefined && totalBytes > options.maxBytes) {
        abortBoth();
        throw new SandboxError(
          "invalid_contract",
          `transferDirectoryIn stream (${String(totalBytes)} bytes) exceeds maxBytes limit (${String(options.maxBytes)})`,
          { details: { maxBytes: options.maxBytes, totalBytes } }
        );
      }
      guestTar.stdin.write(bytes);
    }
    guestTar.stdin.end();
  } catch (error: unknown) {
    streamError = error;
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
    ]).finally(() => {
      signal?.removeEventListener("abort", abortBoth);
    });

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
  const hostTar = spawn(
    "tar",
    ["-xzf", "-", "--no-same-owner", "-C", hostDir],
    {
      stdio: ["pipe", "ignore", "pipe"],
    }
  );
  const hostExitPromise = watchChildExit(hostTar);
  hostTar.stdin.on("error", () => undefined);

  const hostStderrPromise = drainText(hostTar.stderr).catch(() => "");
  const guestStderrPromise = drainText(guestTar.stderr).catch(() => "");

  const abortBoth = (): void => {
    guestTar.kill("SIGTERM");
    hostTar.kill("SIGTERM");
  };
  const signal = options?.signal;
  signal?.addEventListener("abort", abortBoth, { once: true });

  let streamError: unknown;
  let totalBytes = 0;
  try {
    for await (const chunk of guestTar.stdout) {
      if (signal?.aborted === true) {
        throw new SandboxError("cancelled", "archive transfer was cancelled");
      }
      totalBytes += chunk.byteLength;
      if (options?.maxBytes !== undefined && totalBytes > options.maxBytes) {
        abortBoth();
        throw new SandboxError(
          "invalid_contract",
          `transferDirectoryOut stream (${String(totalBytes)} bytes) exceeds maxBytes limit (${String(options.maxBytes)})`,
          { details: { maxBytes: options.maxBytes, totalBytes } }
        );
      }
      hostTar.stdin.write(chunk);
    }
    hostTar.stdin.end();
  } catch (error: unknown) {
    streamError = error;
    abortBoth();
    hostTar.stdin.end();
  }

  const [guestExitResult, hostExitResult, hostStderr, guestStderr] =
    await Promise.all([
      guestTar.exited.then(
        (exit) => ({ exit, ok: true as const }),
        (error: unknown) => ({ error, ok: false as const })
      ),
      hostExitPromise,
      hostStderrPromise,
      guestStderrPromise,
    ]).finally(() => {
      signal?.removeEventListener("abort", abortBoth);
    });

  if (streamError !== undefined) {
    throw streamError;
  }
  assertNotAborted(signal, "archive transfer was cancelled");
  if (!guestExitResult.ok) {
    throw guestExitResult.error;
  }
  if (!hostExitResult.ok) {
    throw hostExitResult.error;
  }
  if (guestExitResult.exit.exitCode !== 0) {
    throw new SandboxError(
      "provider_failed",
      `guest tar archive failed (${String(guestExitResult.exit.exitCode)}): ${guestStderr.trim() || "unknown error"}`
    );
  }
  if (hostExitResult.code !== 0) {
    throw new SandboxError(
      "provider_failed",
      `host tar extract failed (${String(hostExitResult.code)}): ${hostStderr.trim() || "unknown error"}`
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
  if (
    sandbox.processes?.spawn !== undefined &&
    options?.maxFiles === undefined
  ) {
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
  if (
    sandbox.processes?.spawn !== undefined &&
    options?.maxFiles === undefined
  ) {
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
    const outPath = resolve(resolvedDest, safeRel);
    if (!isWithin(resolvedDest, outPath)) {
      throw new SandboxError(
        "invalid_contract",
        `extracted path escapes destination directory: ${guestPath}`
      );
    }
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, bytes);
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
