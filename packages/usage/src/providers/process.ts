import {
  type ChildProcess,
  type ChildProcessByStdio,
  type ChildProcessWithoutNullStreams,
  spawn as nodeSpawn,
} from "node:child_process";
import type { Readable } from "node:stream";
import {
  recordManagedProcess,
  spawnRecordEnvironment,
} from "@foundry/lib/node/spawn-record";

const KILL_GRACE_MS = 250;
const managedStops = new WeakMap<object, () => Promise<unknown>>();

export interface TerminableProcess {
  kill(signal?: NodeJS.Signals): boolean;
  off?(event: "error" | "exit", listener: () => void): unknown;
  on(event: "error" | "exit", listener: () => void): unknown;
}

export function spawnManagedProcess(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly stdio: "pipe";
  }
): ChildProcessWithoutNullStreams;
export function spawnManagedProcess(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly stdio: ["ignore", "pipe", "pipe"];
  }
): ChildProcessByStdio<null, Readable, Readable>;
export function spawnManagedProcess(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Record<string, string>;
    readonly stdio: "pipe" | ["ignore", "pipe", "pipe"];
  }
): ChildProcess {
  const child = nodeSpawn(command, [...args], {
    cwd: options.cwd,
    detached: process.platform !== "win32",
    env: { ...spawnRecordEnvironment(), ...options.env },
    stdio: options.stdio,
    windowsHide: true,
  });
  managedStops.set(
    child,
    recordManagedProcess(child, { graceMs: KILL_GRACE_MS })
  );
  return child;
}

const safeKill = (
  child: TerminableProcess,
  signal: NodeJS.Signals
): boolean => {
  try {
    return child.kill(signal);
  } catch {
    return false;
  }
};

export async function terminateProcess(
  child: TerminableProcess,
  hasExited: () => boolean
): Promise<void> {
  const stop = managedStops.get(child);
  if (stop) {
    await stop().catch(() => undefined);
    return;
  }
  if (hasExited()) {
    return;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.off?.("exit", finish);
      child.off?.("error", finish);
      resolve();
    };
    const timer = setTimeout(() => {
      if (!hasExited()) {
        safeKill(child, "SIGKILL");
      }
      finish();
    }, KILL_GRACE_MS);
    timer.unref?.();
    child.on("exit", finish);
    child.on("error", finish);
    safeKill(child, "SIGTERM");
    if (hasExited()) {
      finish();
    }
  });
}

export const collectStream = (
  stream: Readable | null,
  maxBytes: number
): Promise<string> =>
  new Promise((resolve) => {
    if (stream === null) {
      resolve("");
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    let done = false;
    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      resolve(Buffer.concat(chunks, bytes).toString("utf8"));
    };
    stream.on("data", (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      const remaining = maxBytes - bytes;
      if (remaining > 0) {
        const slice =
          buffer.byteLength <= remaining
            ? buffer
            : buffer.subarray(0, remaining);
        chunks.push(slice);
        bytes += slice.byteLength;
      }
    });
    stream.on("error", finish);
    stream.on("end", finish);
    stream.on("close", finish);
  });
