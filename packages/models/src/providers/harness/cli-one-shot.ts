import { spawn } from "node:child_process";
import { recordManagedProcess } from "@foundry/lib/node/spawn-record";
import { createTimeoutAbort } from "./node-cli-process";

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const KILL_GRACE_MS = 500;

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
    const stopProcess = recordManagedProcess(child, { graceMs: KILL_GRACE_MS });
    const { cleanup, controller } = createTimeoutAbort(
      options.signal,
      timeoutMs,
      `${options.label} request timed out.`
    );

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let failing = false;
    let closed = false;

    const finishReject = (error: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (!closed) {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }
      reject(error);
    };

    const fail = (error: Error, waitForTermination = true) => {
      if (settled || failing) {
        return;
      }
      failing = true;
      cleanup();
      if (!waitForTermination) {
        finishReject(error);
        return;
      }
      const done = () => finishReject(error);
      stopProcess().then(done, done);
    };

    const onAbort = () => {
      const { reason } = controller.signal;
      fail(
        reason instanceof Error
          ? reason
          : new Error(`${options.label} request canceled.`)
      );
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });
    if (controller.signal.aborted) {
      onAbort();
      return;
    }

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > maxOutputBytes) {
        fail(new Error(`${options.label} output exceeded size limit.`));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes > maxOutputBytes) {
        stderrChunks.length = 0;
        stderrBytes = 0;
        return;
      }
      stderrChunks.push(chunk);
    });
    child.stdin.on("error", () => undefined);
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
      cleanup();
      const result: CliOneShotResult = {
        exitCode,
        signal,
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      };
      const done = () => resolve(result);
      stopProcess().then(done, done);
    });
  });
}
