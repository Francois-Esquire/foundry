import type { ChildProcess } from "node:child_process";
import {
  type GroupStopResult,
  type RecordGroupOptions,
  recordChild,
  recordGroup,
} from "@foundry/lib/node/spawn-record";

const DEFAULT_GRACE_MS = 2000;
const DEFAULT_KILL_MS = 1000;
const ignore = (): void => undefined;

function hasExited(
  child: Pick<ChildProcess, "exitCode" | "signalCode">
): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function safeKill(
  child: Pick<ChildProcess, "kill">,
  signal: NodeJS.Signals
): void {
  try {
    child.kill(signal);
  } catch {
    ignore();
  }
}

function waitChildExit(
  child: Pick<ChildProcess, "exitCode" | "off" | "once" | "signalCode">,
  timeoutMs: number
): Promise<boolean> {
  if (hasExited(child)) {
    return Promise.resolve(true);
  }
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (exited: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      child.off("exit", onExit);
      child.off("close", onExit);
      resolve(exited);
    };
    const onExit = () => done(true);
    child.once("exit", onExit);
    child.once("close", onExit);
    if (hasExited(child)) {
      done(true);
      return;
    }
    timer = setTimeout(() => done(hasExited(child)), timeoutMs);
    timer.unref();
  });
}

export function recordManagedProcess(
  child: Pick<
    ChildProcess,
    "exitCode" | "kill" | "off" | "once" | "pid" | "signalCode"
  >,
  options: RecordGroupOptions = {}
): () => Promise<GroupStopResult> {
  if (process.platform !== "win32") {
    return recordGroup(child, options);
  }
  recordChild(child, false, options);
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const killMs = options.killMs ?? DEFAULT_KILL_MS;
  let stopping: Promise<GroupStopResult> | undefined;
  let onAbort: (() => void) | undefined;
  const stop = (): Promise<GroupStopResult> => {
    stopping ??= (async (): Promise<GroupStopResult> => {
      if (child.pid === undefined || hasExited(child)) {
        return { emptied: true, saved: true };
      }
      safeKill(child, "SIGTERM");
      if (await waitChildExit(child, graceMs)) {
        return { emptied: true, saved: true };
      }
      if (!hasExited(child)) {
        safeKill(child, "SIGKILL");
      }
      const emptied = await waitChildExit(child, killMs);
      return { emptied, saved: true };
    })().finally(() => {
      if (onAbort !== undefined) {
        options.signal?.removeEventListener("abort", onAbort);
      }
    });
    return stopping;
  };
  if (options.signal !== undefined) {
    onAbort = () => {
      stop().catch(() => false);
    };
    options.signal.addEventListener("abort", onAbort, { once: true });
  }
  child.once("exit", () => {
    if (onAbort !== undefined) {
      options.signal?.removeEventListener("abort", onAbort);
    }
  });
  return stop;
}
