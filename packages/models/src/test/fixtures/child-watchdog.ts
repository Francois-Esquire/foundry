import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

export interface TestChildWatchdogOptions {
  readonly closedFile?: string;
  readonly exitOnParentChange?: boolean;
  readonly exitOnStdinEnd?: boolean;
  readonly fixtureId: string;
  readonly ledgerFile: string;
  readonly maxLifetimeMs: number;
  readonly ownerPid: number;
  readonly pollMs?: number;
  readonly watchDir?: string;
}

const DEFAULT_POLL_MS = 50;
const PS_TIMEOUT_MS = 5000;
const BOOT_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIGITS = /^\d+$/;
const SPACES = /\s+/g;
const STAT_START = 19;

function isProcessReachable(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function captureLinuxStarted(): string | null {
  try {
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const stat = readFileSync("/proc/self/stat", "utf8");
    const end = stat.lastIndexOf(")");
    if (end === -1) {
      return null;
    }
    const ticks = stat
      .slice(end + 1)
      .trim()
      .split(" ")[STAT_START];
    if (ticks === undefined || !DIGITS.test(ticks) || !BOOT_ID.test(boot)) {
      return null;
    }
    return `linux:${boot}:${ticks}`;
  } catch {
    return null;
  }
}

function capturePsStarted(): string | null {
  const args = ["-o", "lstart=", "-p", String(process.pid)];
  const options = {
    encoding: "utf8" as const,
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
    timeout: PS_TIMEOUT_MS,
  };
  let listed = spawnSync("/bin/ps", args, options);
  if ((listed.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    listed = spawnSync("ps", args, options);
  }
  if (listed.error !== undefined || listed.status !== 0) {
    return null;
  }
  const normal = listed.stdout.trim().replace(SPACES, " ");
  return normal.length > 0 ? `ps:${normal}` : null;
}

function captureOwnStarted(): string | null {
  return process.platform === "linux"
    ? captureLinuxStarted()
    : capturePsStarted();
}

function installStdinExit(): void {
  const exitNow = () => process.exit(0);
  if (process.stdin.readableEnded || process.stdin.destroyed) {
    exitNow();
  }
  process.stdin.on("end", exitNow);
  process.stdin.on("close", exitNow);
  const ensureFlowing = setImmediate(() => {
    if (process.stdin.readableEnded || process.stdin.destroyed) {
      exitNow();
    }
    if (
      process.stdin.listenerCount("data") === 0 &&
      process.stdin.listenerCount("readable") === 0 &&
      !process.stdin.readableFlowing
    ) {
      process.stdin.resume();
    }
  });
  ensureFlowing.unref();
}

export function installTestChildWatchdog(
  options: TestChildWatchdogOptions
): void {
  const {
    closedFile,
    exitOnParentChange = true,
    exitOnStdinEnd = false,
    fixtureId,
    ledgerFile,
    maxLifetimeMs,
    ownerPid,
    pollMs = DEFAULT_POLL_MS,
    watchDir,
  } = options;
  const initialPpid = process.ppid;

  if (closedFile !== undefined && existsSync(closedFile)) {
    process.exit(0);
  }

  const started = captureOwnStarted();

  try {
    appendFileSync(
      ledgerFile,
      `${JSON.stringify({
        createdAt: Date.now(),
        fixtureId,
        pid: process.pid,
        ppid: initialPpid,
        started,
      })}\n`,
      "utf8"
    );
  } catch {
    process.exit(0);
  }

  if (closedFile !== undefined && existsSync(closedFile)) {
    process.exit(0);
  }

  if (exitOnStdinEnd) {
    installStdinExit();
  }

  const shouldExit = (): boolean => {
    if (closedFile !== undefined && existsSync(closedFile)) {
      return true;
    }
    if (
      exitOnParentChange &&
      (process.ppid === 1 || process.ppid !== initialPpid)
    ) {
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
