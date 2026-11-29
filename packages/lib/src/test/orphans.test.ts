import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ProcessTable, stopOrphans } from "@foundry/lib/node/orphans";
import {
  nodeStartedAt,
  type ProcessIdentity,
} from "@foundry/lib/node/process-identity";
import {
  recordChild,
  recordPath,
  type SpawnRecord,
  writePrivate,
} from "@foundry/lib/node/spawn-record";
import { startScript } from "@foundry/lib/testing/child-script";
import { anotherStart } from "@foundry/lib/testing/process-identity";
import { afterEach, expect, it } from "vitest";
import { pidWritten } from "./helpers/pid-file";
import { stopLeftover } from "./helpers/process-cleanup";

type Started = ProcessIdentity & { readonly started: string };

const children: ChildProcess[] = [];
const leftovers: Started[] = [];
const made: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
  for (const { pid, started } of leftovers.splice(0)) {
    stopLeftover(pid, started);
  }
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
  for (const dir of made.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "orphans-"));
  made.push(dir);
  return dir;
}

function identityOf(pid: number | undefined): Started {
  const started = pid === undefined ? undefined : nodeStartedAt(pid);
  if (pid === undefined || typeof started !== "string") {
    throw new Error("the process did not start");
  }
  return { pid, started };
}

function sleeper(detached = false): { child: ChildProcess; identity: Started } {
  const child = spawn("sleep", ["60"], { detached, stdio: "ignore" });
  children.push(child);
  return { child, identity: identityOf(child.pid) };
}

function record(dir: string, entry: SpawnRecord): void {
  writePrivate(recordPath(dir, entry.pid), JSON.stringify(entry));
}

function exited(child: ChildProcess): Promise<NodeJS.Signals | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.signalCode);
  }
  return new Promise((settle) =>
    child.once("exit", (_code, signal) => settle(signal))
  );
}

async function kill(child: ChildProcess): Promise<void> {
  child.kill("SIGKILL");
  await exited(child);
}

async function stubbornGroup(
  dir: string
): Promise<{ helper: Started; leader: ChildProcess; identity: Started }> {
  const script = join(dir, "helper.js");
  const ready = join(dir, "ready");
  writeFileSync(
    script,
    `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(ready)}, String(process.pid)); setInterval(() => {}, 1000);`
  );
  const leader = spawn(
    "/bin/sh",
    ["-c", `'${process.execPath}' '${script}' & wait`],
    {
      detached: true,
      stdio: "ignore",
    }
  );
  children.push(leader);
  const helper = identityOf(await pidWritten(ready));
  leftovers.push(helper);
  return { helper, identity: identityOf(leader.pid), leader };
}

async function stubborn(): Promise<Started> {
  const child = await startScript(
    'process.on("SIGTERM", () => {}); console.log(process.pid); setInterval(() => {}, 1000);',
    []
  );
  cleanups.push(() => child.stop(0));
  const pid = Number(await child.line());
  return identityOf(pid);
}

it("stops every orphan a dead owner left, its own children, and whole groups, and keeps all else", async () => {
  const dir = scratch();
  const owner = sleeper();
  const living = sleeper();
  const orphan = sleeper();
  const grandchild = sleeper();
  const leader = sleeper(true);
  const follower = sleeper();
  const kept = sleeper();
  const unowned = sleeper();
  const impostor = sleeper();
  const ignoring = await stubborn();
  const group = await stubbornGroup(scratch());
  const cutShort = await stubbornGroup(scratch());
  const dead = { group: false, owner: owner.identity };

  record(dir, { ...orphan.identity, ...dead });
  record(dir, { ...grandchild.identity, group: false, owner: orphan.identity });
  record(dir, { ...leader.identity, ...dead, group: true });
  record(dir, { ...follower.identity, ...dead, group: true });
  record(dir, { ...kept.identity, group: false, owner: living.identity });
  record(dir, { ...unowned.identity, group: false });
  record(dir, { ...dead, pid: impostor.identity.pid, started: anotherStart() });
  record(dir, {
    ...dead,
    pid: process.pid,
    started: identityOf(process.pid).started,
  });
  record(dir, { ...ignoring, ...dead });
  record(dir, { ...group.identity, ...dead, group: true });
  record(dir, {
    ...cutShort.identity,
    ...dead,
    group: true,
    members: [cutShort.identity, cutShort.helper],
  });
  await kill(owner.child);
  await kill(cutShort.leader);

  const stop = await stopOrphans(dir, { graceMs: 200, killMs: 2000 });

  expect(new Set(stop.stopped), "stopped").toEqual(
    new Set([
      orphan.identity.pid,
      grandchild.identity.pid,
      leader.identity.pid,
      ignoring.pid,
      group.identity.pid,
      cutShort.identity.pid,
    ])
  );
  expect(
    stop.stopped.indexOf(grandchild.identity.pid),
    "followed down"
  ).toBeGreaterThan(stop.stopped.indexOf(orphan.identity.pid));
  expect(stop.problems, "problems").toEqual([
    `process ${String(follower.identity.pid)} was recorded leading its own group and no longer does; not signalled`,
  ]);
  expect(
    [
      await exited(orphan.child),
      await exited(grandchild.child),
      await exited(leader.child),
    ],
    "signalled"
  ).toEqual(["SIGTERM", "SIGTERM", "SIGTERM"]);
  expect(
    [ignoring, group.helper, cutShort.helper].map(({ pid }) =>
      nodeStartedAt(pid)
    ),
    "killed"
  ).toEqual([null, null, null]);
  expect(
    [follower, kept, unowned, impostor].map(({ child }) => child.signalCode),
    "left running"
  ).toEqual([null, null, null, null]);
  expect(
    [kept, unowned, follower].map(({ identity }) =>
      existsSync(recordPath(dir, identity.pid))
    ),
    "records kept"
  ).toEqual([true, true, true]);
  expect(
    [orphan, grandchild, leader, impostor].map(({ identity }) =>
      existsSync(recordPath(dir, identity.pid))
    ),
    "records forgotten"
  ).toEqual([false, false, false, false]);
  expect(
    [ignoring.pid, group.identity.pid, cutShort.identity.pid].map((pid) =>
      existsSync(recordPath(dir, pid))
    ),
    "group records forgotten"
  ).toEqual([false, false, false]);
  expect(existsSync(recordPath(dir, process.pid)), "this process kept").toBe(
    true
  );
  expect(
    await stopOrphans(dir, { graceMs: 0, killMs: 0 }),
    "a second start"
  ).toEqual({
    problems: stop.problems,
    stopped: [],
  });
}, 20_000);

it("keeps the record of a group whose leader is gone and whose members it cannot prove", async () => {
  const dir = scratch();
  const owner = sleeper();
  const group = await stubbornGroup(scratch());
  record(dir, { ...group.identity, group: true, owner: owner.identity });
  await kill(owner.child);
  await kill(group.leader);

  const stop = await stopOrphans(dir, { graceMs: 100, killMs: 100 });

  expect(stop, "pending").toEqual({
    problems: [
      `group ${String(group.identity.pid)}'s leader is gone and its 1 remaining member(s) cannot be proved its; not signalled, pending, its record kept`,
    ],
    stopped: [],
  });
  expect(nodeStartedAt(group.helper.pid), "member untouched").toBe(
    group.helper.started
  );
  expect(existsSync(recordPath(dir, group.identity.pid)), "record kept").toBe(
    true
  );
});

it("recovers after a crash: a child this process recorded is an orphan for the next start", async () => {
  const root = scratch();
  const dir = join(root, "processes");
  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  children.push(child);
  recordChild(child, false, { env: { FOUNDRY_ROOT: root } });
  const path = recordPath(dir, child.pid ?? 0);
  const crashed = sleeper();
  const entry = JSON.parse(readFileSync(path, "utf8")) as SpawnRecord;
  writePrivate(path, JSON.stringify({ ...entry, owner: crashed.identity }));
  await kill(crashed.child);

  expect(
    await stopOrphans(dir, { graceMs: 2000, killMs: 1000 }),
    "recovered"
  ).toEqual({
    problems: [],
    stopped: [child.pid],
  });
  expect(await exited(child), "stopped").toBe("SIGTERM");
  expect(existsSync(path), "forgotten").toBe(false);
});

it("signals nothing and reads nothing it should not: no table, open records, junk, or no directory", async () => {
  const dir = scratch();
  const owner = sleeper();
  const child = sleeper();
  record(dir, { ...child.identity, group: false, owner: owner.identity });
  await kill(owner.child);
  const blind: ProcessTable = {
    alive: () => true,
    kill: () => {
      throw new Error("never signalled");
    },
    look: () => undefined,
    members: () => undefined,
    sleep: () => Promise.resolve(),
  };
  expect(await stopOrphans(dir, { system: blind }), "no process table").toEqual(
    {
      problems: ["ps could not list the recorded processes"],
      stopped: [],
    }
  );
  expect(child.child.signalCode, "not signalled").toBeNull();

  const junk = scratch();
  writeFileSync(join(junk, "1.json"), "{}", { mode: 0o644 });
  writePrivate(join(junk, "2.json"), JSON.stringify({ pid: "two" }));
  writePrivate(join(junk, "3.json"), "{damaged");
  writePrivate(join(junk, "notes.txt"), "not a record");
  const read = await stopOrphans(junk);
  expect(read, "junk").toEqual({
    problems: [
      expect.stringContaining("is open to group or others"),
      `${join(junk, "2.json")} is not a process record`,
      expect.stringContaining(
        `cannot read the process record ${join(junk, "3.json")}`
      ),
    ],
    stopped: [],
  });
  expect(await stopOrphans(join(junk, "missing")), "no directory").toEqual({
    problems: [],
    stopped: [],
  });
  expect(
    await stopOrphans(join(junk, "notes.txt")),
    "a file for a directory"
  ).toEqual({
    problems: [
      expect.stringContaining(
        `cannot list the records in ${join(junk, "notes.txt")}`
      ),
    ],
    stopped: [],
  });
});
