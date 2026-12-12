import { appendFileSync, existsSync } from "node:fs";

export interface TestChildWatchdogOptions {
  readonly exitOnStdinEnd?: boolean;
  readonly fixtureId: string;
  readonly ledgerFile: string;
  readonly maxLifetimeMs: number;
  readonly ownerPid: number;
  readonly pollMs?: number;
  readonly watchDir?: string;
}

const DEFAULT_POLL_MS = 50;

function isProcessReachable(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function installTestChildWatchdog(
  options: TestChildWatchdogOptions
): void {
  const {
    exitOnStdinEnd = false,
    fixtureId,
    ledgerFile,
    maxLifetimeMs,
    ownerPid,
    pollMs = DEFAULT_POLL_MS,
    watchDir,
  } = options;
  const initialPpid = process.ppid;

  try {
    appendFileSync(
      ledgerFile,
      `${JSON.stringify({
        createdAt: Date.now(),
        fixtureId,
        pid: process.pid,
        ppid: initialPpid,
      })}\n`,
      "utf8"
    );
  } catch {
    process.exit(0);
  }

  if (exitOnStdinEnd) {
    const exitNow = () => process.exit(0);
    process.stdin.on("end", exitNow);
    process.stdin.on("close", exitNow);
  }

  const shouldExit = (): boolean => {
    if (process.ppid === 1 || process.ppid !== initialPpid) {
      return true;
    }
    if (!isProcessReachable(ownerPid)) {
      return true;
    }
    if (watchDir !== undefined && !existsSync(watchDir)) {
      return true;
    }
    return false;
  };

  if (shouldExit()) {
    process.exit(0);
  }

  const poll = setInterval(() => {
    if (shouldExit()) {
      process.exit(0);
    }
  }, pollMs);
  poll.unref();

  const ttl = setTimeout(() => {
    process.exit(0);
  }, maxLifetimeMs);
  ttl.unref();
}
