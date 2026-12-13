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
  type ManagedCliScript,
  type ManagedCliWatchdog,
  ManagedProcessScope,
} from "../helpers/fake-cli";

const WATCHDOG_URL = new URL("../fixtures/child-watchdog.ts", import.meta.url)
  .href;
const SLEEPER = "setInterval(() => {}, 60_000);";
const SIGTERM_SLEEPER = `process.on("SIGTERM", () => {});\n${SLEEPER}`;
const SIGNAL_POLL_SCRIPT = `
import { existsSync } from "node:fs";
import { join } from "node:path";
const marker = join(process.argv[2], "never-created");
const poll = () => {
  if (existsSync(marker)) process.exit(0);
  setTimeout(poll, 20);
};
poll();
`;

const cleanups: (() => Promise<void> | void)[] = [];
const tempDirs: string[] = [];

const registerCleanup = (fn: () => Promise<void> | void): void => {
  cleanups.push(fn);
};

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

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

const isDescendantDeadOrZombie = (pid: number): boolean =>
  killZeroCode(pid) === "ESRCH"
    ? nodeStartedAt(pid) === null
    : nodeStartedAt(pid) === null &&
      lookProcesses([pid])?.get(pid)?.exited === true;

const assertProcessGone = (pid: number, label: string): void => {
  expect(
    isDescendantDeadOrZombie(pid),
    `${label}: ESRCH or exited zombie with null startedAt`
  ).toBe(true);
};

const assertFixtureFilesRemoved = (
  fixture: Pick<ManagedCliScript, "ledgerFile" | "root">,
  label: string
): void => {
  expect(existsSync(fixture.root), `${label}: fixture root removed`).toBe(
    false
  );
  expect(existsSync(fixture.ledgerFile), `${label}: ledger removed`).toBe(
    false
  );
};

async function waitForDirectProcessGone(
  pid: number,
  label: string,
  timeoutMs = 3000
): Promise<void> {
  await vi.waitFor(() => assertDirectProcessGone(pid, label), {
    interval: 25,
    timeout: timeoutMs,
  });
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
      assertProcessGone(pid, label);
    },
    { interval: 25, timeout: timeoutMs }
  );
}

async function waitForFixturePid(
  pids: () => number[],
  exclude?: number,
  timeoutMs = 3000
): Promise<number> {
  let pid: number | undefined;
  await vi.waitFor(
    () => {
      const current = pids().filter((id) => id !== exclude);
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

async function readPidFile(
  filePath: string,
  timeoutMs = 4000
): Promise<number> {
  let pid: number | undefined;
  await vi.waitFor(
    () => {
      expect(existsSync(filePath)).toBe(true);
      const raw = readFileSync(filePath, "utf8").trim();
      expect(raw.length).toBeGreaterThan(0);
      pid = Number(raw);
    },
    { interval: 20, timeout: timeoutMs }
  );
  if (pid === undefined) {
    throw new Error(`Expected PID in ${filePath}`);
  }
  return pid;
}

const waitForLedger = (fixture: Pick<ManagedCliScript, "ledgerFile">) =>
  vi.waitFor(() => expect(existsSync(fixture.ledgerFile)).toBe(true));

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
    SLEEPER,
  ].join("\n");
}

function makeGrandchildTreeFixture(
  name: string,
  grandchildPidFile: string,
  parentBehavior: "exit" | "hang" = "hang"
): ManagedCliScript {
  const fixture = createManagedCliScript({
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
    ? `const deadline = Date.now() + 5000;
while (!existsSync(${JSON.stringify(grandchildPidFile)}) && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 15));
}
process.stdout.write('{"ok":true}');
process.exit(0);`
    : SLEEPER
}
`,
    watchDir: false,
  });
  registerCleanup(() => fixture.remove({ graceMs: 100 }));
  return fixture;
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
    await waitForLedger(fake);
    expect(processAlive(pid), "detached codex child alive before remove").toBe(
      true
    );

    await fake.remove();

    assertDirectProcessGone(pid, "codex listHang child after remove");
    assertFixtureFilesRemoved(fake, "codex listHang");
  });

  it("reaps live child process when an assertion fails inside a local try/finally cleanup block", async () => {
    const fixture = createManagedCliScript({
      name: "assert-fail",
      script: SLEEPER,
    });
    registerCleanup(() => fixture.remove());
    fixture.track(
      spawn(fixture.bin, [], {
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      })
    );
    const pid = await waitForFixturePid(() => fixture.pids());
    await waitForLedger(fixture);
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
    assertFixtureFilesRemoved(fixture, "assert-fail");
  });

  it("terminates child processes on AbortController cancellation and timeoutMs expiration", async () => {
    const fixture = createManagedCliScript({
      name: "cancel-timeout",
      script: SLEEPER,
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
    const cancelPid = await waitForFixturePid(() => fixture.pids(), timeoutPid);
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
      script: SIGNAL_POLL_SCRIPT,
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
      script: SIGNAL_POLL_SCRIPT,
    });
    registerCleanup(() => ttlFixture.remove());
    ttlFixture.track(
      spawn(ttlFixture.bin, [ttlFixture.root], {
        detached: true,
        stdio: "ignore",
      })
    );
    const ttlPid = await waitForFixturePid(() => ttlFixture.pids());
    await waitForDirectProcessGone(ttlPid, "signal-waiter after maxLifetimeMs");
    await ttlFixture.remove();
    expect(existsSync(ttlFixture.root), "ttl fixture root removed").toBe(false);

    const pausedStdinFixture = createManagedCliScript({
      exitOnStdinEnd: true,
      name: "paused-stdin-exit",
      script: SLEEPER,
    });
    registerCleanup(() => pausedStdinFixture.remove());
    const pausedChild = pausedStdinFixture.track(
      spawn(pausedStdinFixture.bin, [], {
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      })
    );
    const pausedPid = await waitForFixturePid(() => pausedStdinFixture.pids());
    await waitForLedger(pausedStdinFixture);
    expect(
      processAlive(pausedPid),
      "paused-stdin child alive before stdin end"
    ).toBe(true);
    pausedChild.stdin.end();
    await waitForDirectProcessGone(
      pausedPid,
      "paused-stdin child exits autonomously on stdin EOF"
    );
    await pausedStdinFixture.remove();
  }, 15_000);

  it("handles temporary directory deletion via watchDir self-exit and via out-of-band ledger SIGKILL", async () => {
    const watched = createManagedCliScript({
      name: "watchdir-exit",
      pollMs: 25,
      script: SIGTERM_SLEEPER,
    });
    registerCleanup(() => watched.remove());
    watched.track(spawn(watched.bin, [], { detached: true, stdio: "ignore" }));
    const watchedPid = await waitForFixturePid(() => watched.pids());
    await waitForLedger(watched);
    rmSync(watched.root, { force: true, recursive: true });
    await waitForDirectProcessGone(
      watchedPid,
      "watchDir child after root deletion"
    );
    await watched.remove();
    expect(existsSync(watched.ledgerFile), "watched ledger removed").toBe(
      false
    );

    const ledgerBacked = createManagedCliScript({
      name: "ledger-survives-root-rm",
      pollMs: 5000,
      script: SIGTERM_SLEEPER,
      watchDir: false,
    });
    registerCleanup(() => ledgerBacked.remove({ graceMs: 100 }));
    spawn(ledgerBacked.bin, [], { detached: true, stdio: "ignore" });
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

    const readyDir = makeTempDir("models-sigkill-ready-");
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

const c = spawn(process.execPath, ["--input-type=module", "-e", childSource], { detached: true, stdio: "ignore" });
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

    await waitForDirectProcessGone(rPid, "killed mini-runner");
    await waitForDescendantGone(
      cPid,
      "detached SIGTERM-ignoring child after parent SIGKILL"
    );
    await waitForDescendantGone(
      gPid,
      "detached stdio:ignore SIGTERM-ignoring grandchild after parent SIGKILL"
    );
  }, 15_000);

  it("escalates SIGTERM to SIGKILL for a SIGTERM-ignoring child and grandchild before removing root", async () => {
    const readyDir = makeTempDir("models-sigterm-ready-");
    const grandchildPidFile = join(readyDir, "grandchild.pid");
    const fixture = makeGrandchildTreeFixture(
      "ignore-sigterm-tree",
      grandchildPidFile
    );

    const child = fixture.track(
      spawn(fixture.bin, [], { detached: true, stdio: "ignore" })
    );
    const childPid = await waitForFixturePid(() => fixture.pids());
    const grandchildPid = await readPidFile(grandchildPidFile, 3000);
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
    assertFixtureFilesRemoved(fixture, "after SIGKILL");
  });

  it("isolates concurrent independent fixtures so removing A leaves B alive and intact", async () => {
    const fixtureA = createManagedCliScript({
      name: "concurrent-a",
      script: SLEEPER,
    });
    const fixtureB = createManagedCliScript({
      name: "concurrent-b",
      script: SLEEPER,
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
    await Promise.all([waitForLedger(fixtureA), waitForLedger(fixtureB)]);

    await fixtureA.remove();
    assertDirectProcessGone(pidA, "fixture A child after fixtureA.remove()");
    assertFixtureFilesRemoved(fixtureA, "fixture A");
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
    assertFixtureFilesRemoved(fixtureB, "fixture B");
  });

  it("handles concurrent, repeated, and unused remove() calls idempotently", async () => {
    const fixture = createManagedCliScript({
      name: "idempotent-live",
      script: SLEEPER,
    });
    registerCleanup(() => fixture.remove());
    fixture.track(spawn(fixture.bin, [], { detached: true, stdio: "ignore" }));
    const pid = await waitForFixturePid(() => fixture.pids());

    await Promise.all([fixture.remove(), fixture.remove()]);
    await fixture.remove();
    assertDirectProcessGone(pid, "child after repeated remove calls");
    assertFixtureFilesRemoved(fixture, "live fixture");

    const unused = createManagedCliScript({
      name: "idempotent-unused",
      script: "process.exit(0);",
    });
    registerCleanup(() => unused.remove());

    await Promise.all([unused.remove(), unused.remove()]);
    await unused.remove();
    assertFixtureFilesRemoved(unused, "unused fixture");
  });

  it("kills SIGTERM-ignoring grandchildren in runCliOneShot before settling on normal exit, abort, and timeout", async () => {
    const readyDir = makeTempDir("models-oneshot-tree-");

    const normalPidFile = join(readyDir, "normal-grandchild.pid");
    const normalFixture = makeGrandchildTreeFixture(
      "oneshot-normal-exit",
      normalPidFile,
      "exit"
    );
    const normalResult = await runCliOneShot({
      args: [],
      binPath: normalFixture.bin,
      cwd: readyDir,
      env: process.env,
      label: "OneShotNormal",
      stdin: "",
      timeoutMs: 10_000,
    });
    expect(
      [normalResult.exitCode, normalResult.stdout],
      "normal exit result"
    ).toEqual([0, '{"ok":true}']);
    assertProcessGone(
      await readPidFile(normalPidFile),
      "normal exit killed SIGTERM-ignoring grandchild before resolving"
    );

    const abortPidFile = join(readyDir, "abort-grandchild.pid");
    const abortFixture = makeGrandchildTreeFixture(
      "oneshot-abort",
      abortPidFile
    );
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
    const timeoutFixture = makeGrandchildTreeFixture(
      "oneshot-timeout",
      timeoutPidFile
    );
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
    const readyDir = makeTempDir("models-claude-group-");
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
        const response = msg.request?.subtype === "initialize"
          ? { account: {}, agents: [], available_output_styles: [], commands: [], models: [{ value: "sonnet" }], output_style: "default" }
          : {};
        process.stdout.write(JSON.stringify({ response: { request_id: msg.request_id, response, subtype: "success" }, type: "control_response" }) + "\\n");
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
    expect(
      existsSync(readFileSync(modelsCwdFile, "utf8").trim()),
      "claudeCodeModels removed temporary cwd after group stop"
    ).toBe(false);
    expect(
      readFileSync(modelsCwdAliveOnSigtermFile, "utf8").trim(),
      "temporary cwd still existed while recordGroup signalled process group"
    ).toBe("true");
    assertProcessGone(
      Number(readFileSync(modelsGrandchildPidFile, "utf8").trim()),
      "SIGTERM-ignoring grandchild dead before claudeCodeModels resolved"
    );

    const spawnRecordedWithClaude = (
      agentId: string,
      fixture: ManagedCliScript,
      afterSpawn: (
        emit: (msg: never) => Promise<void>,
        pid: number | undefined
      ) => Promise<void>
    ) =>
      createClaudeCodeDriver({
        agentId,
        createQuery: ({ options: sdkOptions }) =>
          createScriptedClaudeQuery(async (emit) => {
            const spawned = sdkOptions?.spawnClaudeCodeProcess?.({
              args: [],
              command: fixture.bin,
              cwd: readyDir,
              env: process.env as Record<string, string>,
              signal: new AbortController().signal,
            });
            await afterSpawn(
              emit,
              (spawned as { readonly pid?: number } | undefined)?.pid
            );
          }).query,
        cwd: readyDir,
        modelId: "sonnet",
        spawnClaudeCodeProcess: (request) => spawnRecordedCli(request),
      });

    const driverGrandchildPidFile = join(readyDir, "driver-grandchild.pid");
    const driverFixture = makeGrandchildTreeFixture(
      "claude-driver-group",
      driverGrandchildPidFile
    );
    let spawnedPid: number | undefined;
    const driver = spawnRecordedWithClaude(
      "agent-group-close",
      driverFixture,
      async (_emit, pid) => {
        spawnedPid = pid;
        await new Promise(() => undefined);
      }
    );
    const consumed = collect(await driver.run(runOptions())).catch(() => []);
    await vi.waitFor(() => expect(spawnedPid).toBeDefined(), {
      interval: 20,
      timeout: 4000,
    });
    const driverGrandchildPid = await readPidFile(driverGrandchildPidFile);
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
    const turnFixture = makeGrandchildTreeFixture(
      "claude-turn-finish",
      turnGrandchildPidFile
    );
    let turnPid: number | undefined;
    const turnDriver = spawnRecordedWithClaude(
      "agent-turn-finish",
      turnFixture,
      async (emit, pid) => {
        turnPid = pid;
        await readPidFile(turnGrandchildPidFile);
        await emit({
          is_error: false,
          stop_reason: "end_turn",
          subtype: "success",
          type: "result",
          usage: { input_tokens: 1, output_tokens: 1 },
        } as never);
      }
    );
    await collect(await turnDriver.run(runOptions()));
    assertProcessGone(
      turnPid as number,
      "normal Claude turn completion stopped recorded parent"
    );
    assertProcessGone(
      Number(readFileSync(turnGrandchildPidFile, "utf8").trim()),
      "normal Claude turn completion stopped recorded grandchild"
    );

    const concurrentFixture = createManagedCliScript({
      name: "claude-concurrent-stop",
      pollMs: 5000,
      script: SIGTERM_SLEEPER,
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
    await Promise.all([
      spawner.stopAll(),
      spawner.stopAll().then(() => {
        assertProcessGone(
          concurrentPid,
          "second concurrent stopAll() waited for in-flight teardown"
        );
      }),
    ]);

    const sharedAbort = new AbortController();
    const added: EventListenerOrEventListenerObject[] = [];
    const removed: EventListenerOrEventListenerObject[] = [];
    vi.spyOn(sharedAbort.signal, "addEventListener").mockImplementation(
      (type, listener, opts) => {
        if (type === "abort" && listener !== null) {
          added.push(listener);
        }
        AbortSignal.prototype.addEventListener.call(
          sharedAbort.signal,
          type,
          listener,
          opts
        );
      }
    );
    vi.spyOn(sharedAbort.signal, "removeEventListener").mockImplementation(
      (type, listener, opts) => {
        if (type === "abort" && listener !== null) {
          removed.push(listener);
        }
        AbortSignal.prototype.removeEventListener.call(
          sharedAbort.signal,
          type,
          listener,
          opts
        );
      }
    );
    const quickChild = spawn(process.execPath, ["-e", "process.exit(0)"], {
      detached: process.platform !== "win32",
      stdio: "ignore",
    });
    await recordGroup(quickChild, { signal: sharedAbort.signal })();
    expect(added.length, "abort listener registered").toBe(1);
    expect(removed, "recordGroup removed abort listener on settle").toEqual(
      added
    );
  }, 25_000);
});
