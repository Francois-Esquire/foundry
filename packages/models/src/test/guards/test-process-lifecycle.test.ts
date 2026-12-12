import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  compareStarts,
  nodeStartedAt,
  processAlive,
} from "@foundry/lib/node/process-identity";
import { createClaudeCodeTextGenerator } from "@foundry/models/providers/claude-code";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createManagedCliScript,
  fakeCodexCli,
  type ManagedCliWatchdog,
} from "../helpers/fake-cli";

const WATCHDOG_URL = new URL("../fixtures/child-watchdog.ts", import.meta.url)
  .href;

interface SafetyNetEntry {
  readonly group?: boolean;
  readonly pid: number;
  readonly started: string | null;
}

const safetyNetPids: SafetyNetEntry[] = [];
const safetyNetCleanups: (() => Promise<void> | void)[] = [];
const safetyNetDirs: string[] = [];

function trackSafetyPid(pid: number, group = true): void {
  safetyNetPids.push({ group, pid, started: nodeStartedAt(pid) ?? null });
}

function killZeroCode(pid: number): string | null {
  try {
    process.kill(pid, 0);
    return null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
  }
}

function assertProcessGone(pid: number, label: string): void {
  expect(killZeroCode(pid), `${label}: kill(pid, 0) returns ESRCH`).toBe(
    "ESRCH"
  );
  expect(nodeStartedAt(pid), `${label}: not listed or zombie`).toBeNull();
}

async function waitForProcessGone(
  pid: number,
  label: string,
  timeoutMs = 2000
): Promise<void> {
  await vi.waitFor(
    () => {
      assertProcessGone(pid, label);
    },
    { interval: 25, timeout: timeoutMs }
  );
}

async function waitForFixturePid(
  pids: () => number[],
  timeoutMs = 3000
): Promise<number> {
  let pid: number | undefined;
  await vi.waitFor(
    () => {
      const current = pids();
      expect(current.length).toBeGreaterThan(0);
      [pid] = current;
    },
    { interval: 20, timeout: timeoutMs }
  );
  if (pid === undefined) {
    throw new Error("Expected fixture PID");
  }
  return pid;
}

function grandchildCode(
  watchdog: Pick<
    ManagedCliWatchdog,
    "fixtureId" | "ledgerFile" | "maxLifetimeMs" | "ownerPid" | "pollMs"
  >,
  extra = ""
): string {
  return [
    `import { installTestChildWatchdog } from ${JSON.stringify(WATCHDOG_URL)};`,
    `installTestChildWatchdog(${JSON.stringify({
      fixtureId: watchdog.fixtureId,
      ledgerFile: watchdog.ledgerFile,
      maxLifetimeMs: watchdog.maxLifetimeMs,
      ownerPid: watchdog.ownerPid,
      pollMs: watchdog.pollMs,
    })});`,
    extra,
    "setInterval(() => {}, 60_000);",
  ].join("\n");
}

afterEach(async () => {
  for (const cleanup of safetyNetCleanups.splice(0)) {
    await Promise.resolve(cleanup()).catch(() => undefined);
  }
  for (const entry of safetyNetPids.splice(0)) {
    if (!processAlive(entry.pid)) {
      continue;
    }
    const now = nodeStartedAt(entry.pid);
    if (
      entry.started !== null &&
      now !== null &&
      now !== undefined &&
      compareStarts(now, entry.started) === "different"
    ) {
      continue;
    }
    if (entry.group) {
      try {
        process.kill(-entry.pid, "SIGKILL");
      } catch {
        continue;
      }
    }
    try {
      process.kill(entry.pid, "SIGKILL");
    } catch {
      continue;
    }
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && processAlive(entry.pid)) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  for (const dir of safetyNetDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("OS-level test subprocess lifecycle guarantees", () => {
  it("1. reaps detached fakeCodexCli({ listHang: true }) and cleans up dirs on normal completion", async () => {
    const fake = fakeCodexCli({ listHang: true });
    safetyNetCleanups.push(() => fake.remove());
    const child = fake.track(
      spawn(fake.bin, ["app-server"], {
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      })
    );
    const pid = await waitForFixturePid(() => fake.pids());
    trackSafetyPid(pid);
    expect(processAlive(pid), "detached codex child starts alive").toBe(true);

    child.stdin.end();
    await fake.remove();

    assertProcessGone(pid, "codex listHang child after remove");
    expect(existsSync(fake.root), "fixture root removed").toBe(false);
    expect(existsSync(fake.ledgerFile), "out-of-band ledger removed").toBe(
      false
    );
  });

  it("2. reaps child process when an assertion fails before fixture cleanup", async () => {
    const fixture = createManagedCliScript({
      name: "assert-fail",
      script: "setInterval(() => {}, 60_000);",
    });
    safetyNetCleanups.push(() => fixture.remove());
    fixture.track(
      spawn(fixture.bin, [], {
        detached: true,
        stdio: "ignore",
      })
    );
    const pid = await waitForFixturePid(() => fixture.pids());
    trackSafetyPid(pid);
    expect(processAlive(pid), "child running before assertion failure").toBe(
      true
    );

    let assertionFailed = false;
    try {
      try {
        expect(false).toBe(true);
      } finally {
        await fixture.remove();
      }
    } catch {
      assertionFailed = true;
    }

    expect(assertionFailed, "assertion threw as expected").toBe(true);
    assertProcessGone(pid, "child after assertion-failure finally cleanup");
    expect(existsSync(fixture.root), "fixture root removed").toBe(false);
    expect(existsSync(fixture.ledgerFile), "ledger removed").toBe(false);
  });

  it("3. terminates child processes on AbortController cancellation and timeoutMs expiration", async () => {
    const fixture = createManagedCliScript({
      name: "cancel-timeout",
      script: "setInterval(() => {}, 60_000);",
    });
    safetyNetCleanups.push(() => fixture.remove());

    const timedOutRun = createClaudeCodeTextGenerator({
      binPath: fixture.bin,
      timeoutMs: 400,
    }).generate({ prompt: "timeout" });

    const timeoutPid = await waitForFixturePid(() => fixture.pids());
    trackSafetyPid(timeoutPid);

    await expect(timedOutRun, "timeoutMs rejects").rejects.toThrow("timed out");
    await waitForProcessGone(timeoutPid, "timed-out child");

    const controller = new AbortController();
    const abortedRun = createClaudeCodeTextGenerator({
      binPath: fixture.bin,
      timeoutMs: 5000,
    }).generate({ prompt: "abort", signal: controller.signal });

    let cancelPid: number | undefined;
    await vi.waitFor(() => {
      const current = fixture.pids().filter((pid) => pid !== timeoutPid);
      expect(current.length).toBeGreaterThan(0);
      [cancelPid] = current;
    });
    if (cancelPid === undefined) {
      throw new Error("Expected cancelled child PID");
    }
    trackSafetyPid(cancelPid);

    controller.abort(new Error("user cancelled"));
    await expect(abortedRun, "AbortController rejects").rejects.toThrow(
      "user cancelled"
    );
    await waitForProcessGone(cancelPid, "aborted child");

    await fixture.remove();
    expect(existsSync(fixture.root), "fixture root removed").toBe(false);
  });

  it("4. stops a fixture polling a never-created signal file via remove() and via bounded maxLifetimeMs", async () => {
    const removedFixture = createManagedCliScript({
      name: "signal-remove",
      script: `
import { existsSync } from "node:fs";
import { join } from "node:path";
const marker = join(process.argv[2], "never-created");
const poll = () => {
  if (existsSync(marker)) process.exit(0);
  setTimeout(poll, 20);
};
poll();
`,
    });
    safetyNetCleanups.push(() => removedFixture.remove());
    removedFixture.track(
      spawn(removedFixture.bin, [removedFixture.root], {
        detached: true,
        stdio: "ignore",
      })
    );
    const removedPid = await waitForFixturePid(() => removedFixture.pids());
    trackSafetyPid(removedPid);
    expect(processAlive(removedPid), "signal-waiter alive before remove").toBe(
      true
    );
    await removedFixture.remove();
    assertProcessGone(removedPid, "signal-waiter after remove");

    const ttlFixture = createManagedCliScript({
      maxLifetimeMs: 250,
      name: "signal-ttl",
      pollMs: 25,
      script: `
import { existsSync } from "node:fs";
import { join } from "node:path";
const marker = join(process.argv[2], "never-created");
const poll = () => {
  if (existsSync(marker)) process.exit(0);
  setTimeout(poll, 20);
};
poll();
`,
    });
    safetyNetCleanups.push(() => ttlFixture.remove());
    ttlFixture.track(
      spawn(ttlFixture.bin, [ttlFixture.root], {
        detached: true,
        stdio: "ignore",
      })
    );
    const ttlPid = await waitForFixturePid(() => ttlFixture.pids());
    trackSafetyPid(ttlPid);
    await waitForProcessGone(ttlPid, "signal-waiter after maxLifetimeMs", 2500);
    await ttlFixture.remove();
    expect(existsSync(ttlFixture.root), "ttl fixture root removed").toBe(false);
  });

  it("5. handles temporary directory deletion via watchDir self-exit and via out-of-band ledger SIGKILL", async () => {
    const watched = createManagedCliScript({
      name: "watchdir-exit",
      pollMs: 25,
      script: `
process.on("SIGTERM", () => {});
setInterval(() => {}, 60_000);
`,
    });
    safetyNetCleanups.push(() => watched.remove());
    watched.track(
      spawn(watched.bin, [], {
        detached: true,
        stdio: "ignore",
      })
    );
    const watchedPid = await waitForFixturePid(() => watched.pids());
    trackSafetyPid(watchedPid);
    rmSync(watched.root, { force: true, recursive: true });
    await waitForProcessGone(
      watchedPid,
      "watchDir child after root deletion",
      2000
    );
    await watched.remove();
    expect(existsSync(watched.ledgerFile), "watched ledger removed").toBe(
      false
    );

    const ledgerBacked = createManagedCliScript({
      name: "ledger-survives-root-rm",
      script: `
process.on("SIGTERM", () => {});
setInterval(() => {}, 60_000);
`,
      watchDir: false,
    });
    safetyNetCleanups.push(() => ledgerBacked.remove({ graceMs: 100 }));
    spawn(ledgerBacked.bin, [], {
      detached: true,
      stdio: "ignore",
    });
    const ledgerPid = await waitForFixturePid(() => ledgerBacked.pids());
    trackSafetyPid(ledgerPid);
    rmSync(ledgerBacked.root, { force: true, recursive: true });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      processAlive(ledgerPid),
      "SIGTERM-ignoring child without watchDir still running after root rm"
    ).toBe(true);
    expect(
      existsSync(ledgerBacked.ledgerFile),
      "out-of-band ledger survives root rm"
    ).toBe(true);

    await ledgerBacked.remove({ graceMs: 100 });
    assertProcessGone(ledgerPid, "child killed via out-of-band ledger");
    expect(existsSync(ledgerBacked.ledgerFile), "ledger removed").toBe(false);
  });

  it("6. autonomously terminates detached SIGTERM-ignoring child and grandchild after parent SIGKILL", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "models-sigkill-parent-"));
    safetyNetDirs.push(tempDir);
    const ledgerFile = join(tempDir, "pids.jsonl");
    const readyFile = join(tempDir, "grandchild.pid");
    const fixtureId = "scenario-6-sigkill";

    const runnerCode = `
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const watchdogUrl = ${JSON.stringify(WATCHDOG_URL)};
const ledgerFile = ${JSON.stringify(ledgerFile)};
const readyFile = ${JSON.stringify(readyFile)};
const fixtureId = ${JSON.stringify(fixtureId)};
const ownerPid = process.pid;

const grandchildCode = [
  "import { installTestChildWatchdog } from " + JSON.stringify(watchdogUrl) + ";",
  "import { writeFileSync } from 'node:fs';",
  "process.on('SIGTERM', () => {});",
  "installTestChildWatchdog(" + JSON.stringify({ fixtureId, ledgerFile, maxLifetimeMs: 15_000, ownerPid, pollMs: 25 }) + ");",
  "writeFileSync(" + JSON.stringify(readyFile) + ", String(process.pid), 'utf8');",
  "setInterval(() => {}, 60_000);",
].join("\\n");

const childCode = [
  "import { spawn } from 'node:child_process';",
  "import { installTestChildWatchdog } from " + JSON.stringify(watchdogUrl) + ";",
  "process.on('SIGTERM', () => {});",
  "installTestChildWatchdog(" + JSON.stringify({ fixtureId, ledgerFile, maxLifetimeMs: 15_000, ownerPid, pollMs: 25 }) + ");",
  "const g = spawn(process.execPath, ['--input-type=module', '-e', " + JSON.stringify(grandchildCode) + "], { detached: true, stdio: 'ignore' });",
  "g.unref();",
  "setInterval(() => {}, 60_000);",
].join("\\n");

const c = spawn(process.execPath, ["--input-type=module", "-e", childCode], {
  detached: true,
  stdio: "ignore",
});
c.unref();

const deadline = Date.now() + 5000;
while (Date.now() < deadline) {
  if (existsSync(readyFile)) {
    const text = readFileSync(readyFile, "utf8").trim();
    if (text.length > 0) {
      process.stdout.write(JSON.stringify({ cPid: c.pid, gPid: Number(text), rPid: process.pid }) + "\\n");
      break;
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
}
setInterval(() => {}, 60_000);
`;

    const runner = spawn(
      process.execPath,
      ["--input-type=module", "-e", runnerCode],
      { stdio: ["ignore", "pipe", "pipe"] }
    );
    if (runner.pid !== undefined) {
      trackSafetyPid(runner.pid, false);
    }

    let line = "";
    runner.stdout.setEncoding("utf8");
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Mini-runner did not report PIDs")),
        5000
      );
      runner.stdout.on("data", (chunk: string) => {
        line += chunk;
        if (line.includes("\n")) {
          clearTimeout(timer);
          resolve();
        }
      });
      runner.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Mini-runner exited early (${String(code)})`));
      });
    });

    const { cPid, gPid, rPid } = JSON.parse(line.trim()) as {
      readonly cPid: number;
      readonly gPid: number;
      readonly rPid: number;
    };
    trackSafetyPid(cPid);
    trackSafetyPid(gPid);

    expect(
      [processAlive(rPid), processAlive(cPid), processAlive(gPid)],
      "runner, detached child, and detached grandchild are all alive before SIGKILL"
    ).toEqual([true, true, true]);

    const runnerExited = new Promise<void>((resolve) => {
      runner.once("exit", () => resolve());
    });
    process.kill(rPid, "SIGKILL");
    await runnerExited;

    await waitForProcessGone(rPid, "killed mini-runner", 1500);
    await waitForProcessGone(
      cPid,
      "detached SIGTERM-ignoring child after parent SIGKILL",
      1500
    );
    await waitForProcessGone(
      gPid,
      "detached stdio:ignore SIGTERM-ignoring grandchild after parent SIGKILL",
      1500
    );
  });

  it("7. escalates SIGTERM to SIGKILL for a SIGTERM-ignoring child and grandchild before removing root", async () => {
    const readyDir = mkdtempSync(join(tmpdir(), "models-sigterm-ready-"));
    safetyNetDirs.push(readyDir);
    const grandchildPidFile = join(readyDir, "grandchild.pid");

    const fixture = createManagedCliScript({
      name: "ignore-sigterm-tree",
      script: (watchdog) => `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
const grand = spawn(
  process.execPath,
  ["--input-type=module", "-e", ${JSON.stringify(
    grandchildCode(watchdog, 'process.on("SIGTERM", () => {});')
  )}],
  { stdio: "ignore" }
);
writeFileSync(${JSON.stringify(grandchildPidFile)}, String(grand.pid), "utf8");
setInterval(() => {}, 60_000);
`,
      watchDir: false,
    });
    safetyNetCleanups.push(() => fixture.remove({ graceMs: 100 }));

    fixture.track(
      spawn(fixture.bin, [], {
        detached: true,
        stdio: "ignore",
      })
    );

    const childPid = await waitForFixturePid(() => fixture.pids());
    trackSafetyPid(childPid);

    let grandchildPid: number | undefined;
    await vi.waitFor(() => {
      expect(existsSync(grandchildPidFile)).toBe(true);
      const raw = readFileSync(grandchildPidFile, "utf8").trim();
      expect(raw.length).toBeGreaterThan(0);
      grandchildPid = Number(raw);
    });
    if (grandchildPid === undefined) {
      throw new Error("Expected grandchild PID");
    }
    trackSafetyPid(grandchildPid, false);

    expect(
      [
        processAlive(childPid),
        processAlive(grandchildPid),
        existsSync(fixture.root),
      ],
      "both child and grandchild alive before remove"
    ).toEqual([true, true, true]);

    await fixture.remove({ graceMs: 100 });

    assertProcessGone(childPid, "SIGTERM-ignoring child after SIGKILL");
    assertProcessGone(
      grandchildPid,
      "SIGTERM-ignoring grandchild after SIGKILL"
    );
    expect(existsSync(fixture.root), "fixture root removed after SIGKILL").toBe(
      false
    );
    expect(existsSync(fixture.ledgerFile), "ledger removed after SIGKILL").toBe(
      false
    );
  });

  it("8. isolates concurrent independent fixtures so removing A leaves B alive and intact", async () => {
    const fixtureA = createManagedCliScript({
      name: "concurrent-a",
      script: "setInterval(() => {}, 60_000);",
    });
    const fixtureB = createManagedCliScript({
      name: "concurrent-b",
      script: "setInterval(() => {}, 60_000);",
    });
    safetyNetCleanups.push(() => fixtureA.remove());
    safetyNetCleanups.push(() => fixtureB.remove());

    fixtureA.track(
      spawn(fixtureA.bin, [], { detached: true, stdio: "ignore" })
    );
    fixtureB.track(
      spawn(fixtureB.bin, [], { detached: true, stdio: "ignore" })
    );

    const pidA = await waitForFixturePid(() => fixtureA.pids());
    const pidB = await waitForFixturePid(() => fixtureB.pids());
    trackSafetyPid(pidA);
    trackSafetyPid(pidB);
    await vi.waitFor(() => {
      expect(existsSync(fixtureA.ledgerFile)).toBe(true);
      expect(existsSync(fixtureB.ledgerFile)).toBe(true);
    });

    await fixtureA.remove();

    assertProcessGone(pidA, "fixture A child after fixtureA.remove()");
    expect(existsSync(fixtureA.root), "fixture A root removed").toBe(false);
    expect(existsSync(fixtureA.ledgerFile), "fixture A ledger removed").toBe(
      false
    );

    expect(
      [
        processAlive(pidB),
        nodeStartedAt(pidB) !== null,
        existsSync(fixtureB.root),
        existsSync(fixtureB.ledgerFile),
      ],
      "fixture B remains alive and untouched after fixtureA.remove()"
    ).toEqual([true, true, true, true]);

    await fixtureB.remove();

    assertProcessGone(pidB, "fixture B child after fixtureB.remove()");
    expect(existsSync(fixtureB.root), "fixture B root removed").toBe(false);
    expect(existsSync(fixtureB.ledgerFile), "fixture B ledger removed").toBe(
      false
    );
  });

  it("9. handles concurrent, repeated, and unused remove() calls idempotently", async () => {
    const fixture = createManagedCliScript({
      name: "idempotent-live",
      script: "setInterval(() => {}, 60_000);",
    });
    safetyNetCleanups.push(() => fixture.remove());
    fixture.track(spawn(fixture.bin, [], { detached: true, stdio: "ignore" }));
    const pid = await waitForFixturePid(() => fixture.pids());
    trackSafetyPid(pid);

    await Promise.all([fixture.remove(), fixture.remove()]);
    await fixture.remove();

    assertProcessGone(pid, "child after repeated remove calls");
    expect(existsSync(fixture.root), "live fixture root removed").toBe(false);
    expect(existsSync(fixture.ledgerFile), "live fixture ledger removed").toBe(
      false
    );

    const unused = createManagedCliScript({
      name: "idempotent-unused",
      script: "process.exit(0);",
    });
    safetyNetCleanups.push(() => unused.remove());

    await Promise.all([unused.remove(), unused.remove()]);
    await unused.remove();

    expect(existsSync(unused.root), "unused fixture root removed").toBe(false);
    expect(existsSync(unused.ledgerFile), "unused fixture ledger removed").toBe(
      false
    );
  });
});
