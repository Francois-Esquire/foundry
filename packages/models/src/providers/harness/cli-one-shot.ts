import { spawn } from "node:child_process";
import { recordChild } from "@foundry/lib/node/spawn-record";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const KILL_GRACE_MS = 1000;
const TERMINATION_WAIT_MS = 1500;
const ignore = (): void => undefined;

export interface CliOneShotOptions {
  readonly args: readonly string[];
  readonly binPath: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly label: string;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
  readonly stdin: string;
  readonly timeoutMs?: number;
}

export interface CliOneShotResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
  readonly stdout: string;
}

function appendBounded(
  chunks: Buffer[],
  total: { bytes: number },
  chunk: Buffer,
  limit: number,
  onOverflow: () => void
): void {
  total.bytes += chunk.byteLength;
  if (total.bytes > limit) {
    onOverflow();
    return;
  }
  chunks.push(chunk);
}

function signalProcessTree(
  pid: number | undefined,
  detached: boolean,
  signal: NodeJS.Signals,
  fallback: () => void
): void {
  if (detached && pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      ignore();
    }
  }
  try {
    fallback();
  } catch {
    ignore();
  }
}

export async function runCliOneShot(
  options: CliOneShotOptions
): Promise<CliOneShotResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError(
      `${options.label} timeoutMs must be a positive integer.`
    );
  }
  options.signal?.throwIfAborted();

  return await new Promise<CliOneShotResult>((resolve, reject) => {
    const detached = process.platform !== "win32";
    const child = spawn(options.binPath, [...options.args], {
      cwd: options.cwd,
      detached,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    recordChild(child);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutBytes = { bytes: 0 };
    const stderrBytes = { bytes: 0 };
    let settled = false;
    let failing = false;
    let exited = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let terminationTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingFailure: Error | undefined;

    const clearTimers = () => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      if (terminationTimer !== undefined) {
        clearTimeout(terminationTimer);
        terminationTimer = undefined;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const finishReject = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      reject(error);
    };

    const terminateChild = () => {
      if (exited || child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      signalProcessTree(child.pid, detached, "SIGTERM", () =>
        child.kill("SIGTERM")
      );
      killTimer ??= setTimeout(() => {
        if (!exited && child.exitCode === null && child.signalCode === null) {
          signalProcessTree(child.pid, detached, "SIGKILL", () =>
            child.kill("SIGKILL")
          );
        }
      }, KILL_GRACE_MS);
      killTimer.unref();
    };

    const fail = (error: Error, waitForExit = true) => {
      if (settled || failing) {
        return;
      }
      failing = true;
      pendingFailure = error;
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      options.signal?.removeEventListener("abort", onAbort);
      terminateChild();
      if (
        !waitForExit ||
        exited ||
        child.exitCode !== null ||
        child.signalCode !== null
      ) {
        finishReject(error);
        return;
      }
      terminationTimer = setTimeout(() => {
        finishReject(error);
      }, TERMINATION_WAIT_MS);
      terminationTimer.unref();
    };

    const onAbort = () => {
      const reason = options.signal?.reason;
      fail(
        reason instanceof Error
          ? reason
          : new Error(`${options.label} request canceled.`)
      );
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
      return;
    }

    timeoutTimer = setTimeout(() => {
      fail(new Error(`${options.label} request timed out.`));
    }, timeoutMs);
    timeoutTimer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      appendBounded(stdoutChunks, stdoutBytes, chunk, maxOutputBytes, () => {
        fail(new Error(`${options.label} output exceeded size limit.`));
      });
    });

    child.stderr.on("data", (chunk: Buffer) => {
      appendBounded(stderrChunks, stderrBytes, chunk, maxOutputBytes, () => {
        stderrChunks.length = 0;
        stderrBytes.bytes = 0;
      });
    });

    child.stdin.on("error", ignore);
    child.stdin.end(options.stdin, "utf8");

    child.once("error", () => {
      exited = true;
      fail(new Error(`Failed to spawn ${options.label} process.`), false);
    });

    child.once("close", (exitCode, signal) => {
      exited = true;
      if (pendingFailure !== undefined) {
        finishReject(pendingFailure);
        return;
      }
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      resolve({
        exitCode,
        signal,
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      });
    });
  });
}
