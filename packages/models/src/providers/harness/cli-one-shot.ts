import { spawn } from "node:child_process";
import { recordManagedProcess } from "./record-process";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const KILL_GRACE_MS = 500;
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
    const child = spawn(options.binPath, [...options.args], {
      cwd: options.cwd,
      detached: process.platform !== "win32",
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stopProcess = recordManagedProcess(child, {
      graceMs: KILL_GRACE_MS,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutBytes = { bytes: 0 };
    const stderrBytes = { bytes: 0 };
    let settled = false;
    let failing = false;
    let closed = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = () => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const destroyStreams = () => {
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    };

    const finishReject = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      if (!closed) {
        destroyStreams();
      }
      reject(error);
    };

    const fail = (error: Error, waitForTermination = true) => {
      if (settled || failing) {
        return;
      }
      failing = true;
      clearTimers();
      if (!waitForTermination) {
        finishReject(error);
        return;
      }
      stopProcess().then(
        () => finishReject(error),
        () => finishReject(error)
      );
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
      closed = true;
      fail(new Error(`Failed to spawn ${options.label} process.`), false);
    });

    child.once("close", (exitCode, signal) => {
      closed = true;
      if (failing || settled) {
        return;
      }
      settled = true;
      clearTimers();
      const result: CliOneShotResult = {
        exitCode,
        signal,
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      };
      stopProcess().then(
        () => resolve(result),
        () => resolve(result)
      );
    });
  });
}
