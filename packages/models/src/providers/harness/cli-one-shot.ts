import { spawn } from "node:child_process";
import { recordChild } from "@foundry/lib/node/spawn-record";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const KILL_GRACE_MS = 1000;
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
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    recordChild(child);

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutBytes = { bytes: 0 };
    const stderrBytes = { bytes: 0 };
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let aborted = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = () => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      options.signal?.removeEventListener("abort", onAbort);
    };

    const terminateChild = () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return;
      }
      try {
        child.kill("SIGTERM");
      } catch {
        return;
      }
      killTimer ??= setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {
            ignore();
          }
        }
      }, KILL_GRACE_MS);
      killTimer.unref();
    };

    const fail = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      terminateChild();
      reject(error);
    };

    const onAbort = () => {
      aborted = true;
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
      timedOut = true;
      fail(new Error(`${options.label} request timed out.`));
    }, timeoutMs);
    timeoutTimer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      appendBounded(stdoutChunks, stdoutBytes, chunk, maxOutputBytes, () => {
        overflowed = true;
        fail(new Error(`${options.label} output exceeded size limit.`));
      });
    });

    child.stderr.on("data", (chunk: Buffer) => {
      appendBounded(stderrChunks, stderrBytes, chunk, maxOutputBytes, () => {
        stderrChunks.length = 0;
        stderrBytes.bytes = 0;
      });
    });

    child.stdin.on("error", () => undefined);
    child.stdin.end(options.stdin, "utf8");

    child.once("error", () => {
      fail(new Error(`Failed to spawn ${options.label} process.`));
    });

    child.once("close", (exitCode, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      if (aborted) {
        reject(new Error(`${options.label} request canceled.`));
        return;
      }
      if (timedOut) {
        reject(new Error(`${options.label} request timed out.`));
        return;
      }
      if (overflowed) {
        reject(new Error(`${options.label} output exceeded size limit.`));
        return;
      }
      resolve({
        exitCode,
        signal,
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      });
    });
  });
}
