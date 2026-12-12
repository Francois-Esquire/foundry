import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  lookProcesses,
  nodeStartedAt,
  processAlive,
} from "@foundry/lib/node/process-identity";
import { recordGroup } from "@foundry/lib/node/spawn-record";
import {
  claudeCodeModels,
  createClaudeCodeDriver,
  createClaudeCodeTextGenerator,
  spawnRecordedCli,
} from "@foundry/models/providers/claude-code";
import { afterEach, describe, expect, it, vi } from "vitest";
import { trackRecordedCliSpawner } from "../../providers/claude-code/spawn";
import { runCliOneShot } from "../../providers/harness/cli-one-shot";
import { collect, runOptions } from "../helpers/fake-app-server";
import { createScriptedClaudeQuery } from "../helpers/fake-claude-query";
import {
  createManagedCliScript,
  fakeCodexCli,
  type ManagedCliWatchdog,
  ManagedProcessScope,
} from "../helpers/fake-cli";

const WATCHDOG_URL = new URL("../fixtures/child-watchdog.ts", import.meta.url)
  .href;

const cleanups: (() => Promise<void> | void)[] = [];
const tempDirs: string[] = [];

function registerCleanup(fn: () => Promise<void> | void): void {
  cleanups.push(fn);
}

function killZeroCode(pid: number): string | null {
  try {
    process.kill(pid, 0);
    return null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
  }
}

function assertDirectProcessGone(pid: number, label: string): void {
  expect(killZeroCode(pid), `${label}: kill(pid, 0) returns ESRCH`).toBe(
    "ESRCH"
  );
  expect(nodeStartedAt(pid), `${label}: not listed or zombie`).toBeNull();
}

function isDescendantDeadOrZombie(pid: number): boolean {
  if (killZeroCode(pid) === "ESRCH") {
    return nodeStartedAt(pid) === null;
  }
  return (
    nodeStartedAt(pid) === null &&
    lookProcesses([pid])?.get(pid)?.exited === true
  );
}

function assertProcessGone(pid: number, label: string): void {
  expect(
    isDescendantDeadOrZombie(pid),
    `${label}: ESRCH or exited zombie with null startedAt`
  ).toBe(true);
}

async function waitForDirectProcessGone(
  pid: number,
  label: string,
  timeoutMs = 3000
): Promise<void> {
  await vi.waitFor(
    () => {
      assertDirectProcessGone(pid, label);
    },
    { interval: 25, timeout: timeoutMs }
  );
}

async function waitForDescendantGone(
  pid: number,
  label: string,
  timeoutMs = 3000
): Promise<void> {
  const esrchGraceDeadline = Date.now() + Math.min(300, timeoutMs);
  await vi.waitFor(
    () => {
      if (killZeroCode(pid) === "ESRCH") {
        expect(nodeStartedAt(pid), `${label}: not listed`).toBeNull();
        return;
      }
      if (Date.now() < esrchGraceDeadline) {
        throw new Error(`${label}: waiting for ESRCH`);
      }
      expect(
        isDescendantDeadOrZombie(pid),
        `${label}: exited or ESRCH with null startedAt`
      ).toBe(true);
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
    | "closedFile"
    | "fixtureId"
    | "ledgerFile"
    | "maxLifetimeMs"
    | "ownerPid"
    | "pollMs"
  >,
  beforeWatchdog = "",
  afterWatchdog = ""
): string {
  return [
    `import { installTestChildWatchdog } from ${JSON.stringify(WATCHDOG_URL)};`,
    beforeWatchdog,
    `installTestChildWatchdog(${JSON.stringify({
      closedFile: watchdog.closedFile,
      fixtureId: watchdog.fixtureId,
      ledgerFile: watchdog.ledgerFile,
      maxLifetimeMs: watchdog.maxLifetimeMs,
      ownerPid: watchdog.ownerPid,
      pollMs: watchdog.pollMs,
    })});`,
    afterWatchdog,
    "setInterval(() => {}, 60_000);",
  ].join("\n");
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await Promise.resolve(cleanup()).catch(() => undefined);
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

describe("OS-level test subprocess lifecycle guarantees", () => {
  it("reaps live detached fakeCodexCli({ listHang: true }) and cleans up dirs on normal completion", async () => {
    const fake = fakeCodexCli({ listHang: true });
    registerCleanup(() => fake.remove());
    fake.track(
      spawn(fake.bin, ["app-server"], {
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      })
    );
    const pid = await waitForFixturePid(() => fake.pids());
    await vi.waitFor(() => {
      expect(existsSync(fake.ledgerFile)).toBe(true);
    });
    expect(processAlive(pid), "detached codex child alive before remove").toBe(
      true
    );

    await fake.remove();

    assertDirectProcessGone(pid, "codex listHang child after remove");
    expect(existsSync(fake.root), "fixture root removed").toBe(false);
    expect(existsSync(fake.ledgerFile), "out-of-band ledger removed").toBe(
      false
    );
  });

  it("reaps live child process when an assertion fails before fixture cleanup", async () => {
    const fixture = createManagedCliScript({
      name: "assert-fail",
      script: "setInterval(() => {}, 60_000);",
    });
    registerCleanup(() => fixture.remove());
    fixture.track(
      spawn(fixture.bin, [], {
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      })
    );
    const pid = await waitForFixturePid(() => fixture.pids());
    await vi.waitFor(() => {
      expect(existsSync(fixture.ledgerFile)).toBe(true);
    });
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
    assertDirectProcessGone(
      pid,
      "child after assertion-failure finally cleanup"
    );
    expect(existsSync(fixture.root), "fixture root removed").toBe(false);
    expect(existsSync(fixture.ledgerFile), "ledger removed").toBe(false);
  });

  it("terminates child processes on AbortController cancellation and timeoutMs expiration", async () => {
    const fixture = createManagedCliScript({
      name: "cancel-timeout",
      script: "setInterval(() => {}, 60_000);",
    });
    registerCleanup(() => fixture.remove());

    const timedOutOutcome = createClaudeCodeTextGenerator({
      binPath: fixture.bin,
      timeoutMs: 600,
    })
      .generate({ prompt: "timeout" })
      .then(
        () => "completed",
        (error: Error) => error.message
      );

    const timeoutPid = await waitForFixturePid(() => fixture.pids());
    expect(await timedOutOutcome, "timeoutMs rejects").toContain("timed out");
    await waitForDirectProcessGone(timeoutPid, "timed-out child");

    const controller = new AbortController();
    const abortedOutcome = createClaudeCodeTextGenerator({
      binPath: fixture.bin,
      timeoutMs: 5000,
    })
      .generate({ prompt: "abort", signal: controller.signal })
      .then(
        () => "completed",
        (error: Error) => error.message
      );

    let cancelPid: number | undefined;
    await vi.waitFor(
      () => {
        const current = fixture.pids().filter((pid) => pid !== timeoutPid);
        expect(current.length).toBeGreaterThan(0);
        [cancelPid] = current;
      },
      { interval: 20, timeout: 3000 }
    );
    if (cancelPid === undefined) {
      throw new Error("Expected cancelled child PID");
    }

    controller.abort(new Error("user cancelled"));
    expect(await abortedOutcome, "AbortController rejects").toContain(
      "user cancelled"
    );
    await waitForDirectProcessGone(cancelPid, "aborted child");

    await fixture.remove();
    expect(existsSync(fixture.root), "fixture root removed").toBe(false);
  }, 15_000);

  it("stops a fixture polling a never-created signal file via remove(), bounded maxLifetimeMs, and paused stdin EOF", async () => {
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
    registerCleanup(() => removedFixture.remove());
    removedFixture.track(
      spawn(removedFixture.bin, [removedFixture.root], {
        detached: true,
        stdio: "ignore",
      })
    );
    const removedPid = await waitForFixturePid(() => removedFixture.pids());
    expect(processAlive(removedPid), "signal-waiter alive before remove").toBe(
      true
    );
    await removedFixture.remove();
    assertDirectProcessGone(removedPid, "signal-waiter after remove");

    const ttlFixture = createManagedCliScript({
      maxLifetimeMs: 450,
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
    registerCleanup(() => ttlFixture.remove());
    ttlFixture.track(
      spawn(ttlFixture.bin, [ttlFixture.root], {
        detached: true,
        stdio: "ignore",
      })
    );
    const ttlPid = await waitForFixturePid(() => ttlFixture.pids());
    await waitForDirectProcessGone(
      ttlPid,
      "signal-waiter after maxLifetimeMs",
      3000
    );
    await ttlFixture.remove();
    expect(existsSync(ttlFixture.root), "ttl fixture root removed").toBe(false);

    const pausedStdinFixture = createManagedCliScript({
      exitOnStdinEnd: true,
      name: "paused-stdin-exit",
      script: "setInterval(() => {}, 60_000);",
    });
    registerCleanup(() => pausedStdinFixture.remove());
    const pausedChild = pausedStdinFixture.track(
      spawn(pausedStdinFixture.bin, [], {
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      })
    );
    const pausedPid = await waitForFixturePid(() => pausedStdinFixture.pids());
    await vi.waitFor(() => {
      expect(existsSync(pausedStdinFixture.ledgerFile)).toBe(true);
    });
    expect(
      processAlive(pausedPid),
      "paused-stdin child alive before stdin end"
    ).toBe(true);
    pausedChild.stdin.end();
    await waitForDirectProcessGone(
      pausedPid,
      "paused-stdin child exits autonomously on stdin EOF",
      3000
    );
    await pausedStdinFixture.remove();
  }, 15_000);

  it("handles temporary directory deletion via watchDir self-exit and via out-of-band ledger SIGKILL", async () => {
    const watched = createManagedCliScript({
      name: "watchdir-exit",
      pollMs: 25,
      script: `
process.on("SIGTERM", () => {});
setInterval(() => {}, 60_000);
`,
    });
    registerCleanup(() => watched.remove());
    watched.track(
      spawn(watched.bin, [], {
        detached: true,
        stdio: "ignore",
      })
    );
    const watchedPid = await waitForFixturePid(() => watched.pids());
    await vi.waitFor(() => {
      expect(existsSync(watched.ledgerFile)).toBe(true);
    });
    rmSync(watched.root, { force: true, recursive: true });
    await waitForDirectProcessGone(
      watchedPid,
      "watchDir child after root deletion",
      3000
    );
    await watched.remove();
    expect(existsSync(watched.ledgerFile), "watched ledger removed").toBe(
      false
    );

    const ledgerBacked = createManagedCliScript({
      name: "ledger-survives-root-rm",
      pollMs: 5000,
      script: `
process.on("SIGTERM", () => {});
setInterval(() => {}, 60_000);
`,
      watchDir: false,
    });
    registerCleanup(() => ledgerBacked.remove({ graceMs: 100 }));
    spawn(ledgerBacked.bin, [], {
      detached: true,
      stdio: "ignore",
    });
    const ledgerPid = await waitForFixturePid(() => ledgerBacked.pids());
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
    assertDirectProcessGone(ledgerPid, "child killed via out-of-band ledger");
    expect(existsSync(ledgerBacked.ledgerFile), "ledger removed").toBe(false);
  });

  it("autonomously terminates detached SIGTERM-ignoring child and grandchild after parent SIGKILL", async () => {
    const runnerScope = new ManagedProcessScope();
    registerCleanup(() => runnerScope.dispose({ graceMs: 100 }));

    const fallback = createManagedCliScript({
      name: "sigkill-fallback",
      script: "",
      watchDir: false,
    });
    registerCleanup(() => fallback.remove({ graceMs: 100 }));

    const readyDir = mkdtempSync(join(tmpdir(), "models-sigkill-ready-"));
    tempDirs.push(readyDir);
    const readyFile = join(readyDir, "grandchild.pid");

    const runnerCode = `
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const watchdogUrl = ${JSON.stringify(WATCHDOG_URL)};
const ledgerFile = ${JSON.stringify(fallback.ledgerFile)};
const closedFile = ${JSON.stringify(fallback.watchdog.closedFile)};
const readyFile = ${JSON.stringify(readyFile)};
const fixtureId = ${JSON.stringify(fallback.fixtureId)};
const ownerPid = process.pid;

const grandchildSource = [
  "import { installTestChildWatchdog } from " + JSON.stringify(watchdogUrl) + ";",
  "import { writeFileSync } from 'node:fs';",
  "process.on('SIGTERM', () => {});",
  "installTestChildWatchdog(" + JSON.stringify({ closedFile, fixtureId, ledgerFile, maxLifetimeMs: 15_000, ownerPid, pollMs: 25 }) + ");",
  "writeFileSync(" + JSON.stringify(readyFile) + ", String(process.pid), 'utf8');",
  "setInterval(() => {}, 60_000);",
].join("\\n");

const childSource = [
  "import { spawn } from 'node:child_process';",
  "import { installTestChildWatchdog } from " + JSON.stringify(watchdogUrl) + ";",
  "process.on('SIGTERM', () => {});",
  "installTestChildWatchdog(" + JSON.stringify({ closedFile, fixtureId, ledgerFile, maxLifetimeMs: 15_000, ownerPid, pollMs: 25 }) + ");",
  "const g = spawn(process.execPath, ['--input-type=module', '-e', " + JSON.stringify(grandchildSource) + "], { detached: true, stdio: 'ignore' });",
  "g.unref();",
  "setInterval(() => {}, 60_000);",
].join("\\n");

const c = spawn(process.execPath, ["--input-type=module", "-e", childSource], {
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

    const runner = runnerScope.track(
      spawn(process.execPath, ["--input-type=module", "-e", runnerCode], {
        stdio: ["ignore", "pipe", "pipe"],
      })
    );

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

    expect(
      [processAlive(rPid), processAlive(cPid), processAlive(gPid)],
      "runner, detached child, and detached grandchild are all alive before SIGKILL"
    ).toEqual([true, true, true]);

    const runnerExited = new Promise<void>((resolve) => {
      runner.once("exit", () => resolve());
    });
    process.kill(rPid, "SIGKILL");
    await runnerExited;

    await waitForDirectProcessGone(rPid, "killed mini-runner", 3000);
    await waitForDescendantGone(
      cPid,
      "detached SIGTERM-ignoring child after parent SIGKILL",
      3000
    );
    await waitForDescendantGone(
      gPid,
      "detached stdio:ignore SIGTERM-ignoring grandchild after parent SIGKILL",
      3000
    );
  }, 15_000);

  it("escalates SIGTERM to SIGKILL for a SIGTERM-ignoring child and grandchild before removing root", async () => {
    const readyDir = mkdtempSync(join(tmpdir(), "models-sigterm-ready-"));
    tempDirs.push(readyDir);
    const grandchildPidFile = join(readyDir, "grandchild.pid");

    const fixture = createManagedCliScript({
      name: "ignore-sigterm-tree",
      pollMs: 5000,
      script: (watchdog) => `
import { spawn } from "node:child_process";
process.on("SIGTERM", () => {});
spawn(
  process.execPath,
  ["--input-type=module", "-e", ${JSON.stringify(
    grandchildCode(
      watchdog,
      'import { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => {});',
      `writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid), "utf8");`
    )
  )}],
  { stdio: "ignore" }
);
setInterval(() => {}, 60_000);
`,
      watchDir: false,
    });
    registerCleanup(() => fixture.remove({ graceMs: 100 }));

    const child = fixture.track(
      spawn(fixture.bin, [], {
        detached: true,
        stdio: "ignore",
      })
    );

    const childPid = await waitForFixturePid(() => fixture.pids());

    let grandchildPid: number | undefined;
    await vi.waitFor(
      () => {
        expect(existsSync(grandchildPidFile)).toBe(true);
        const raw = readFileSync(grandchildPidFile, "utf8").trim();
        expect(raw.length).toBeGreaterThan(0);
        grandchildPid = Number(raw);
      },
      { interval: 20, timeout: 3000 }
    );
    if (grandchildPid === undefined) {
      throw new Error("Expected grandchild PID");
    }

    expect(
      [
        processAlive(childPid),
        processAlive(grandchildPid),
        existsSync(fixture.root),
      ],
      "both child and grandchild alive before remove"
    ).toEqual([true, true, true]);

    await fixture.remove({ graceMs: 100 });

    expect(child.signalCode, "tracked child escalated to SIGKILL").toBe(
      "SIGKILL"
    );
    assertDirectProcessGone(childPid, "SIGTERM-ignoring child after SIGKILL");
    await waitForDescendantGone(
      grandchildPid,
      "SIGTERM-ignoring grandchild after SIGKILL",
      2000
    );
    expect(existsSync(fixture.root), "fixture root removed after SIGKILL").toBe(
      false
    );
    expect(existsSync(fixture.ledgerFile), "ledger removed after SIGKILL").toBe(
      false
    );
  });

  it("isolates concurrent independent fixtures so removing A leaves B alive and intact", async () => {
    const fixtureA = createManagedCliScript({
      name: "concurrent-a",
      script: "setInterval(() => {}, 60_000);",
    });
    const fixtureB = createManagedCliScript({
      name: "concurrent-b",
      script: "setInterval(() => {}, 60_000);",
    });
    registerCleanup(() => fixtureA.remove());
    registerCleanup(() => fixtureB.remove());

    fixtureA.track(
      spawn(fixtureA.bin, [], { detached: true, stdio: "ignore" })
    );
    fixtureB.track(
      spawn(fixtureB.bin, [], { detached: true, stdio: "ignore" })
    );

    const pidA = await waitForFixturePid(() => fixtureA.pids());
    const pidB = await waitForFixturePid(() => fixtureB.pids());
    await vi.waitFor(() => {
      expect(existsSync(fixtureA.ledgerFile)).toBe(true);
      expect(existsSync(fixtureB.ledgerFile)).toBe(true);
    });

    await fixtureA.remove();

    assertDirectProcessGone(pidA, "fixture A child after fixtureA.remove()");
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

    assertDirectProcessGone(pidB, "fixture B child after fixtureB.remove()");
    expect(existsSync(fixtureB.root), "fixture B root removed").toBe(false);
    expect(existsSync(fixtureB.ledgerFile), "fixture B ledger removed").toBe(
      false
    );
  });

  it("handles concurrent, repeated, and unused remove() calls idempotently", async () => {
    const fixture = createManagedCliScript({
      name: "idempotent-live",
      script: "setInterval(() => {}, 60_000);",
    });
    registerCleanup(() => fixture.remove());
    fixture.track(spawn(fixture.bin, [], { detached: true, stdio: "ignore" }));
    const pid = await waitForFixturePid(() => fixture.pids());

    await Promise.all([fixture.remove(), fixture.remove()]);
    await fixture.remove();

    assertDirectProcessGone(pid, "child after repeated remove calls");
    expect(existsSync(fixture.root), "live fixture root removed").toBe(false);
    expect(existsSync(fixture.ledgerFile), "live fixture ledger removed").toBe(
      false
    );

    const unused = createManagedCliScript({
      name: "idempotent-unused",
      script: "process.exit(0);",
    });
    registerCleanup(() => unused.remove());

    await Promise.all([unused.remove(), unused.remove()]);
    await unused.remove();

    expect(existsSync(unused.root), "unused fixture root removed").toBe(false);
    expect(existsSync(unused.ledgerFile), "unused fixture ledger removed").toBe(
      false
    );
  });

  it("kills SIGTERM-ignoring grandchildren in runCliOneShot before settling on normal exit, abort, and timeout", async () => {
    const readyDir = mkdtempSync(join(tmpdir(), "models-oneshot-tree-"));
    tempDirs.push(readyDir);

    const makeGrandchildFixture = (
      name: string,
      grandchildPidFile: string,
      parentBehavior: "exit" | "hang"
    ) =>
      createManagedCliScript({
        name,
        pollMs: 5000,
        script: (watchdog) => `
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
process.on("SIGTERM", () => {});
const child = spawn(
  process.execPath,
  ["--input-type=module", "-e", ${JSON.stringify(
    grandchildCode(
      watchdog,
      'import { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => {});',
      `writeFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid), "utf8");`
    )
  )}],
  { stdio: "ignore" }
);
child.unref();
${
  parentBehavior === "exit"
    ? `
const deadline = Date.now() + 5000;
while (!existsSync(${JSON.stringify(grandchildPidFile)}) && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 15));
}
process.stdout.write('{"ok":true}');
process.exit(0);
`
    : "setInterval(() => {}, 60_000);"
}
`,
        watchDir: false,
      });

    const readPidFile = async (filePath: string): Promise<number> => {
      let pid: number | undefined;
      await vi.waitFor(
        () => {
          expect(existsSync(filePath)).toBe(true);
          const raw = readFileSync(filePath, "utf8").trim();
          expect(raw.length).toBeGreaterThan(0);
          pid = Number(raw);
        },
        { interval: 20, timeout: 4000 }
      );
      if (pid === undefined) {
        throw new Error(`Expected PID in ${filePath}`);
      }
      return pid;
    };

    const normalPidFile = join(readyDir, "normal-grandchild.pid");
    const normalFixture = makeGrandchildFixture(
      "oneshot-normal-exit",
      normalPidFile,
      "exit"
    );
    registerCleanup(() => normalFixture.remove({ graceMs: 100 }));

    const normalResult = await runCliOneShot({
      args: [],
      binPath: normalFixture.bin,
      cwd: readyDir,
      env: process.env,
      label: "OneShotNormal",
      stdin: "",
      timeoutMs: 10_000,
    });
    expect(normalResult.exitCode, "normal exit code").toBe(0);
    expect(normalResult.stdout, "normal stdout").toBe('{"ok":true}');
    const normalGrandchildPid = await readPidFile(normalPidFile);
    assertProcessGone(
      normalGrandchildPid,
      "normal exit killed SIGTERM-ignoring grandchild before resolving"
    );

    const abortPidFile = join(readyDir, "abort-grandchild.pid");
    const abortFixture = makeGrandchildFixture(
      "oneshot-abort",
      abortPidFile,
      "hang"
    );
    registerCleanup(() => abortFixture.remove({ graceMs: 100 }));
    const controller = new AbortController();
    const abortOutcome = runCliOneShot({
      args: [],
      binPath: abortFixture.bin,
      cwd: readyDir,
      env: process.env,
      label: "OneShotAbort",
      signal: controller.signal,
      stdin: "",
      timeoutMs: 15_000,
    }).then(
      () => "completed",
      (error: Error) => error.message
    );
    const abortParentPid = await waitForFixturePid(() => abortFixture.pids());
    const abortGrandchildPid = await readPidFile(abortPidFile);
    expect(
      [processAlive(abortParentPid), processAlive(abortGrandchildPid)],
      "abort parent and grandchild alive before abort"
    ).toEqual([true, true]);
    controller.abort(new Error("abort tree"));
    expect(await abortOutcome, "abort rejects with reason").toBe("abort tree");
    assertProcessGone(abortParentPid, "abort killed parent before rejecting");
    assertProcessGone(
      abortGrandchildPid,
      "abort killed grandchild before rejecting"
    );

    const timeoutPidFile = join(readyDir, "timeout-grandchild.pid");
    const timeoutFixture = makeGrandchildFixture(
      "oneshot-timeout",
      timeoutPidFile,
      "hang"
    );
    registerCleanup(() => timeoutFixture.remove({ graceMs: 100 }));
    const timeoutOutcome = runCliOneShot({
      args: [],
      binPath: timeoutFixture.bin,
      cwd: readyDir,
      env: process.env,
      label: "OneShotTimeout",
      stdin: "",
      timeoutMs: 800,
    }).then(
      () => "completed",
      (error: Error) => error.message
    );
    const timeoutParentPid = await waitForFixturePid(() =>
      timeoutFixture.pids()
    );
    const timeoutGrandchildPid = await readPidFile(timeoutPidFile);
    expect(await timeoutOutcome, "timeout rejects with exact message").toBe(
      "OneShotTimeout request timed out."
    );
    assertProcessGone(
      timeoutParentPid,
      "timeout killed parent before rejecting"
    );
    assertProcessGone(
      timeoutGrandchildPid,
      "timeout killed grandchild before rejecting"
    );
  }, 20_000);

  it("awaits recordGroup termination before removing cwd in claudeCodeModels and before resolving createClaudeCodeDriver.close()", async () => {
    const readyDir = mkdtempSync(join(tmpdir(), "models-claude-group-"));
    tempDirs.push(readyDir);
    const modelsCwdFile = join(readyDir, "models-cwd.txt");
    const modelsGrandchildPidFile = join(readyDir, "models-grandchild.pid");
    const modelsCwdAliveOnSigtermFile = join(
      readyDir,
      "models-cwd-on-sigterm.txt"
    );

    const claudeModelsFixture = createManagedCliScript({
      name: "claude-models-group",
      pollMs: 5000,
      script: (watchdog) => `
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
const cwd = process.cwd();
writeFileSync(${JSON.stringify(modelsCwdFile)}, cwd, "utf8");
const gc = spawn(
  process.execPath,
  ["--input-type=module", "-e", ${JSON.stringify(
    grandchildCode(
      watchdog,
      `import { existsSync, writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => {\n  writeFileSync(${JSON.stringify(modelsCwdAliveOnSigtermFile)}, String(existsSync(process.cwd())), "utf8");\n});`,
      `writeFileSync(${JSON.stringify(modelsGrandchildPidFile)}, String(process.pid), "utf8");`
    )
  )}],
  { cwd, stdio: "ignore" }
);
gc.unref();
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", async (chunk) => {
  buffer += chunk;
  let nl = buffer.indexOf("\\n");
  while (nl >= 0) {
    const line = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    if (line.trim()) {
      const msg = JSON.parse(line);
      if (msg.type === "control_request") {
        const deadline = Date.now() + 5000;
        while (!existsSync(${JSON.stringify(modelsGrandchildPidFile)}) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
        const response =
          msg.request?.subtype === "initialize"
            ? {
                account: {},
                agents: [],
                available_output_styles: [],
                commands: [],
                models: [{ value: "sonnet" }],
                output_style: "default",
              }
            : {};
        process.stdout.write(
          JSON.stringify({
            response: { request_id: msg.request_id, response, subtype: "success" },
            type: "control_response",
          }) + "\\n"
        );
      }
    }
    nl = buffer.indexOf("\\n");
  }
});
`,
      watchDir: false,
    });
    registerCleanup(() => claudeModelsFixture.remove({ graceMs: 100 }));

    const listed = await claudeCodeModels({
      binPath: claudeModelsFixture.bin,
      env: { HOME: readyDir, PATH: process.env.PATH ?? "" },
    });
    expect(
      listed.map((row) => row.id),
      "claudeCodeModels listed models"
    ).toEqual(["sonnet"]);
    const recordedCwd = readFileSync(modelsCwdFile, "utf8").trim();
    const modelsGrandchildPid = Number(
      readFileSync(modelsGrandchildPidFile, "utf8").trim()
    );
    expect(
      existsSync(recordedCwd),
      "claudeCodeModels removed temporary cwd after group stop"
    ).toBe(false);
    expect(
      readFileSync(modelsCwdAliveOnSigtermFile, "utf8").trim(),
      "temporary cwd still existed while recordGroup signalled process group"
    ).toBe("true");
    assertProcessGone(
      modelsGrandchildPid,
      "SIGTERM-ignoring grandchild dead before claudeCodeModels resolved"
    );

    const driverGrandchildPidFile = join(readyDir, "driver-grandchild.pid");
    const driverFixture = createManagedCliScript({
      name: "claude-driver-group",
      pollMs: 5000,
      script: (watchdog) => `
import { spawn } from "node:child_process";
process.on("SIGTERM", () => {});
spawn(
  process.execPath,
  ["--input-type=module", "-e", ${JSON.stringify(
    grandchildCode(
      watchdog,
      'import { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => {});',
      `writeFileSync(${JSON.stringify(driverGrandchildPidFile)}, String(process.pid), "utf8");`
    )
  )}],
  { stdio: "ignore" }
);
setInterval(() => {}, 60_000);
`,
      watchDir: false,
    });
    registerCleanup(() => driverFixture.remove({ graceMs: 100 }));

    let spawnedPid: number | undefined;
    const driver = createClaudeCodeDriver({
      agentId: "agent-group-close",
      createQuery: ({ options: sdkOptions }) =>
        createScriptedClaudeQuery(async () => {
          const spawned = sdkOptions?.spawnClaudeCodeProcess?.({
            args: [],
            command: driverFixture.bin,
            cwd: readyDir,
            env: process.env as Record<string, string>,
            signal: new AbortController().signal,
          });
          spawnedPid = (spawned as { readonly pid?: number } | undefined)?.pid;
          await new Promise(() => undefined);
        }).query,
      cwd: readyDir,
      modelId: "sonnet",
      spawnClaudeCodeProcess: (request) => spawnRecordedCli(request),
    });
    const stream = await driver.run(runOptions());
    const consumed = collect(stream).catch(() => []);
    await vi.waitFor(
      () => {
        expect(spawnedPid).toBeDefined();
        expect(existsSync(driverGrandchildPidFile)).toBe(true);
      },
      { interval: 20, timeout: 4000 }
    );
    const driverGrandchildPid = Number(
      readFileSync(driverGrandchildPidFile, "utf8").trim()
    );
    expect(
      [processAlive(spawnedPid as number), processAlive(driverGrandchildPid)],
      "driver child and grandchild alive before close()"
    ).toEqual([true, true]);

    await driver.close?.();
    await consumed;

    assertProcessGone(
      spawnedPid as number,
      "createClaudeCodeDriver.close() terminated parent"
    );
    assertProcessGone(
      driverGrandchildPid,
      "createClaudeCodeDriver.close() terminated grandchild"
    );

    const turnGrandchildPidFile = join(readyDir, "turn-grandchild.pid");
    const turnFixture = createManagedCliScript({
      name: "claude-turn-finish",
      pollMs: 5000,
      script: (watchdog) => `
import { spawn } from "node:child_process";
process.on("SIGTERM", () => {});
spawn(
  process.execPath,
  ["--input-type=module", "-e", ${JSON.stringify(
    grandchildCode(
      watchdog,
      'import { writeFileSync } from "node:fs";\nprocess.on("SIGTERM", () => {});',
      `writeFileSync(${JSON.stringify(turnGrandchildPidFile)}, String(process.pid), "utf8");`
    )
  )}],
  { stdio: "ignore" }
);
setInterval(() => {}, 60_000);
`,
      watchDir: false,
    });
    registerCleanup(() => turnFixture.remove({ graceMs: 100 }));

    let turnPid: number | undefined;
    const turnDriver = createClaudeCodeDriver({
      agentId: "agent-turn-finish",
      createQuery: ({ options: sdkOptions }) =>
        createScriptedClaudeQuery(async (emit) => {
          const spawned = sdkOptions?.spawnClaudeCodeProcess?.({
            args: [],
            command: turnFixture.bin,
            cwd: readyDir,
            env: process.env as Record<string, string>,
            signal: new AbortController().signal,
          });
          turnPid = (spawned as { readonly pid?: number } | undefined)?.pid;
          await vi.waitFor(
            () => {
              expect(existsSync(turnGrandchildPidFile)).toBe(true);
            },
            { interval: 20, timeout: 4000 }
          );
          await emit({
            is_error: false,
            stop_reason: "end_turn",
            subtype: "success",
            type: "result",
            usage: { input_tokens: 1, output_tokens: 1 },
          } as never);
        }).query,
      cwd: readyDir,
      modelId: "sonnet",
      spawnClaudeCodeProcess: (request) => spawnRecordedCli(request),
    });
    await collect(await turnDriver.run(runOptions()));
    const turnGrandchildPid = Number(
      readFileSync(turnGrandchildPidFile, "utf8").trim()
    );
    assertProcessGone(
      turnPid as number,
      "normal Claude turn completion stopped recorded parent"
    );
    assertProcessGone(
      turnGrandchildPid,
      "normal Claude turn completion stopped recorded grandchild"
    );

    const concurrentFixture = createManagedCliScript({
      name: "claude-concurrent-stop",
      pollMs: 5000,
      script: "process.on('SIGTERM', () => {}); setInterval(() => {}, 60_000);",
      watchDir: false,
    });
    registerCleanup(() => concurrentFixture.remove({ graceMs: 100 }));
    const spawner = trackRecordedCliSpawner(spawnRecordedCli);
    const concurrentChild = spawner.spawn({
      args: [],
      command: concurrentFixture.bin,
      cwd: readyDir,
      env: process.env as Record<string, string>,
      signal: new AbortController().signal,
    }) as { readonly pid?: number };
    const concurrentPid = await waitForFixturePid(() =>
      concurrentFixture.pids()
    );
    expect(concurrentPid).toBe(concurrentChild.pid);
    const firstStop = spawner.stopAll();
    const secondStop = spawner.stopAll().then(() => {
      assertProcessGone(
        concurrentPid,
        "second concurrent stopAll() waited for in-flight teardown"
      );
    });
    await Promise.all([firstStop, secondStop]);

    const sharedAbort = new AbortController();
    const added: EventListenerOrEventListenerObject[] = [];
    const removed: EventListenerOrEventListenerObject[] = [];
    const addSpy = vi.spyOn(sharedAbort.signal, "addEventListener");
    const removeSpy = vi.spyOn(sharedAbort.signal, "removeEventListener");
    addSpy.mockImplementation((type, listener, opts) => {
      if (type === "abort" && listener !== null) {
        added.push(listener);
      }
      AbortSignal.prototype.addEventListener.call(
        sharedAbort.signal,
        type,
        listener,
        opts
      );
    });
    removeSpy.mockImplementation((type, listener, opts) => {
      if (type === "abort" && listener !== null) {
        removed.push(listener);
      }
      AbortSignal.prototype.removeEventListener.call(
        sharedAbort.signal,
        type,
        listener,
        opts
      );
    });
    const quickChild = spawn(process.execPath, ["-e", "process.exit(0)"], {
      detached: process.platform !== "win32",
      stdio: "ignore",
    });
    const stopQuick = recordGroup(quickChild, { signal: sharedAbort.signal });
    await stopQuick();
    expect(added.length, "abort listener registered").toBe(1);
    expect(removed, "recordGroup removed abort listener on settle").toEqual(
      added
    );
  }, 25_000);
});
