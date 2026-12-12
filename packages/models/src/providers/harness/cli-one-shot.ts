import { spawn } from "node:child_process";
import { recordGroup } from "@foundry/lib/node/spawn-record";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const KILL_GRACE_MS = 500;
const TERMINATION_WAIT_MS = 2000;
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

function safeKillChild(
  kill: (signal?: NodeJS.Signals) => boolean,
  signal: NodeJS.Signals
): void {
  try {
    kill(signal);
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
    const stopGroup = recordGroup(child, {
      graceMs: KILL_GRACE_MS,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const stdoutBytes = { bytes: 0 };
    const stderrBytes = { bytes: 0 };
    let settled = false;
    let failing = false;
    let closed = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let terminationTimer: ReturnType<typeof setTimeout> | undefined;
    let terminationTask: Promise<void> | undefined;
    const closedDeferred = Promise.withResolvers<void>();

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

    const terminateTree = (): Promise<void> => {
      if (terminationTask !== undefined) {
        return terminationTask;
      }
      if (detached) {
        terminationTask = stopGroup().then(ignore, ignore);
        return terminationTask;
      }
      if (closed) {
        terminationTask = Promise.resolve();
        return terminationTask;
      }
      safeKillChild((sig) => child.kill(sig), "SIGTERM");
      killTimer ??= setTimeout(() => {
        if (!closed) {
          safeKillChild((sig) => child.kill(sig), "SIGKILL");
        }
      }, KILL_GRACE_MS);
      killTimer.unref();
      terminationTask = new Promise<void>((done) => {
        const complete = () => {
          if (killTimer !== undefined) {
            clearTimeout(killTimer);
            killTimer = undefined;
          }
          if (terminationTimer !== undefined) {
            clearTimeout(terminationTimer);
            terminationTimer = undefined;
          }
          done();
        };
        terminationTimer = setTimeout(() => {
          if (!closed) {
            safeKillChild((sig) => child.kill(sig), "SIGKILL");
          }
          complete();
        }, TERMINATION_WAIT_MS);
        terminationTimer.unref();
        closedDeferred.promise.then(complete, complete);
      });
      return terminationTask;
    };

    const fail = (error: Error, waitForTermination = true) => {
      if (settled || failing) {
        return;
      }
      failing = true;
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      options.signal?.removeEventListener("abort", onAbort);
      if (!waitForTermination) {
        finishReject(error);
        return;
      }
      terminateTree().then(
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
      closedDeferred.resolve();
      fail(new Error(`Failed to spawn ${options.label} process.`), false);
    });

    child.once("close", (exitCode, signal) => {
      closed = true;
      closedDeferred.resolve();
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
      if (!detached) {
        resolve(result);
        return;
      }
      stopGroup().then(
        () => resolve(result),
        () => resolve(result)
      );
    });
  });
}
