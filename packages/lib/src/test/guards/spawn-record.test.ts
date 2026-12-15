import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import {
  groupMembers,
  nodeStartedAt,
  type SeenProcess,
  thisProcess,
} from "@foundry/lib/node/process-identity";
import {
  forgetRecord,
  type GroupStopResult,
  type ProcessGroupOps,
  type RecordFiles,
  recordChild,
  recordGroup,
  recordPath,
  SPAWN_RECORD_ENV,
  type SpawnRecord,
  writePrivate,
} from "@foundry/lib/node/spawn-record";
import { tempDirSync } from "@foundry/lib/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pidWritten } from "../helpers/pid-file";
import { signalOwn, stopLeftover } from "../helpers/process-cleanup";

const MADE_UP = "ps:Sun Nov 15 08:00:00 2026";

const LATER = "ps:Sun Nov 15 09:00:00 2026";

const NEWER = "ps:Sun Nov 15 10:00:00 2026";

const children: ChildProcess[] = [];

const leftovers: { pid: number; started: string }[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
  for (const { pid, started } of leftovers.splice(0)) {
    stopLeftover(pid, started);
  }
});

const scratch = () => tempDirSync("lib-behavior-");

function exited(child: ChildProcess): Promise<unknown> {
  return child.exitCode === null && child.signalCode === null
    ? new Promise((done) => child.once("exit", done))
    : Promise.resolve();
}

async function realGroup(
  then: string,
  recorder: (child: ChildProcess, dir: string) => () => Promise<GroupStopResult>
): Promise<{
  readonly child: ChildProcess;
  readonly dir: string;
  readonly sleep: number;
  readonly stop: () => Promise<GroupStopResult>;
}> {
  const dir = scratch();
  const child = spawn(
    "/bin/sh",
    ["-c", `sleep 60 & echo $! > '${dir}/pid'; ${then}`],
    { detached: true, stdio: "ignore" }
  );
  const stop = recorder(child, dir);
  const sleep = await pidWritten(join(dir, "pid"));
  const started = nodeStartedAt(sleep);
  if (typeof started === "string") {
    leftovers.push({ pid: sleep, started });
  }
  return { child, dir, sleep, stop };
}

function records(dir: string): string[] {
  const at = join(dir, "processes");
  return existsSync(at)
    ? readdirSync(at).filter((name) => name.endsWith(".json"))
    : [];
}

describe("spawn records", () => {
  const PID = 4_200_090;
  const GONE = { group: false, pid: PID, started: MADE_UP };
  const SINCE = { ...GONE, started: LATER };

  function startsIn(dir: string): string[] {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")).started)
      .sort();
  }

  function hooked(before: (index: number) => void): RecordFiles {
    let index = 0;
    const step = <T>(work: () => T): T => {
      before(index);
      index += 1;
      return work();
    };
    return {
      link: (existing, path) => step(() => linkSync(existing, path)),
      read: (path) => step(() => readFileSync(path, "utf8")),
      remove: (path) => step(() => rmSync(path, { force: true })),
      rename: (from, to) => step(() => renameSync(from, to)),
    };
  }

  it("forgets a record only if what it removes names the process that is gone, wherever another's write lands", () => {
    let tried = 0;
    for (let at = 0; ; at += 1) {
      const dir = scratch();
      const path = recordPath(dir, PID);
      writePrivate(path, JSON.stringify(GONE));
      let landed = false;
      forgetRecord(
        path,
        GONE,
        hooked((index) => {
          if (index === at) {
            writePrivate(path, JSON.stringify(SINCE));
            landed = true;
          }
        })
      );
      if (!landed) {
        break;
      }
      tried += 1;
      expect({ at, starts: startsIn(dir) }).toEqual({
        at,
        starts: [SINCE.started],
      });
    }
    expect(tried, "every step").toBe(3);

    const dir = scratch();
    const path = recordPath(dir, PID);
    writePrivate(path, JSON.stringify(SINCE));
    forgetRecord(
      path,
      GONE,
      hooked((index) => {
        if (index === 2) {
          writePrivate(path, JSON.stringify({ ...GONE, started: NEWER }));
        }
      })
    );
    expect(startsIn(dir), "both kept").toEqual([SINCE.started, NEWER]);
    expect(
      JSON.parse(readFileSync(path, "utf8")).started,
      "newest in place"
    ).toBe(NEWER);

    const damaged = scratch();
    writePrivate(recordPath(damaged, PID), "{damaged");
    forgetRecord(recordPath(damaged, PID), GONE);
    expect(
      readFileSync(recordPath(damaged, PID), "utf8"),
      "damaged record kept"
    ).toBe("{damaged");
    expect(
      () => forgetRecord(recordPath(scratch(), PID), GONE),
      "already gone"
    ).not.toThrow();
  });

  it("keeps, as a child exits, a recovery record that names another process", async () => {
    const root = scratch();
    vi.stubEnv("FOUNDRY_ROOT", root);
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    children.push(child);
    recordChild(child);
    const path = recordPath(join(root, "processes"), child.pid ?? 0);
    writePrivate(
      path,
      JSON.stringify({
        ...JSON.parse(readFileSync(path, "utf8")),
        started: NEWER,
      })
    );
    child.kill("SIGKILL");
    await exited(child);
    expect(JSON.parse(readFileSync(path, "utf8")).started).toBe(NEWER);
  });

  it("reports, and keeps, the recovery record of an exited child it cannot remove", async () => {
    const root = scratch();
    const dir = join(root, "processes");
    vi.stubEnv("FOUNDRY_ROOT", root);
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    children.push(child);
    recordChild(child);
    const path = recordPath(dir, child.pid ?? 0);
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    chmodSync(dir, 0o500);
    try {
      child.kill("SIGKILL");
      await exited(child);
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(existsSync(path)).toBe(true);
    expect(stderr.mock.calls.flat().join("")).toContain(
      `could not remove the recovery record ${path}`
    );
  });

  it("reports once, and writes no record of, a process the listing leaves out while a signal still reaches it", async () => {
    vi.resetModules();
    const fresh = await import("@foundry/lib/node/spawn-record");
    const dir = scratch();
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    for (const pid of [4_200_190, 4_200_191]) {
      fresh.recordSpawned(pid, false, {
        env: { [SPAWN_RECORD_ENV]: dir },
        lookup: { alive: () => true, look: () => new Map() },
        recovery: false,
      });
    }
    fresh.recordSpawned(4_200_192, false, {
      env: { [SPAWN_RECORD_ENV]: dir },
      lookup: { alive: () => true, look: () => undefined },
      recovery: false,
    });
    const written = stderr.mock.calls.flat().join("");
    stderr.mockRestore();
    expect(readdirSync(dir)).toEqual([]);
    expect(written).toBe(
      `foundry: could not record process 4200190 in ${dir}: it is not listed, yet a signal reaches it\n`
    );
  });
});

describe("recordGroup", () => {
  it("keeps the record of a group that would not empty, its members written before the first signal, for the next start", async () => {
    const signalled: (NodeJS.Signals | 0)[] = [];
    let recordedAtTerm: SpawnRecord | undefined;
    const { child, dir, sleep, stop } = await realGroup("wait", (spawned, at) =>
      recordGroup(spawned, {
        env: { FOUNDRY_ROOT: at },
        graceMs: 30,
        killMs: 30,
        system: {
          kill: (_target, signal) => {
            signalled.push(signal);
            if (signal === "SIGTERM") {
              recordedAtTerm = JSON.parse(
                readFileSync(
                  recordPath(join(at, "processes"), spawned.pid ?? 0),
                  "utf8"
                )
              ) as SpawnRecord;
            }
          },
          members: groupMembers,
          sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
        },
      })
    );
    expect((await stop()).emptied).toBe(false);
    expect(recordedAtTerm?.members).toEqual(
      expect.arrayContaining([
        { pid: child.pid, started: nodeStartedAt(child.pid ?? 0) },
        { pid: sleep, started: nodeStartedAt(sleep) },
      ])
    );
    expect(recordedAtTerm?.owner).toEqual(thisProcess());
    expect(signalled).toContain("SIGTERM");
    expect(signalled).toContain("SIGKILL");
    expect(records(dir)).toEqual([`${String(child.pid)}.json`]);
    expect(existsSync(recordPath(join(dir, "processes"), child.pid ?? 0))).toBe(
      true
    );
    signalOwn(-(child.pid ?? 0), "SIGKILL");
  });

  function madeUpChild(pid: number): {
    readonly child: Parameters<typeof recordGroup>[0];
    readonly exit: () => void;
  } {
    let onExit: (() => void) | undefined;
    const child = {
      exitCode: null as number | null,
      once(event: string, listener: () => void) {
        if (event === "exit") {
          onExit = listener;
        }
        return child;
      },
      pid,
      signalCode: null as NodeJS.Signals | null,
    };
    return {
      child: child as unknown as Parameters<typeof recordGroup>[0],
      exit: () => {
        child.exitCode = 0;
        onExit?.();
      },
    };
  }

  it("sends no SIGKILL to a group id that went to another group during the grace period", async () => {
    const pgid = 4_200_040;
    const { child, exit } = madeUpChild(pgid);
    let members = new Map<number, SeenProcess>([
      [4_200_041, { pgid, started: MADE_UP }],
    ]);
    const sent: [number, NodeJS.Signals | 0][] = [];
    const system: ProcessGroupOps = {
      kill(target, signal) {
        sent.push([target, signal]);
        if (signal === "SIGTERM") {
          members = new Map([[4_200_042, { pgid, started: LATER }]]);
        }
      },
      members: () => members,
      sleep: () => Promise.resolve(),
    };
    const stop = recordGroup(child, {
      env: {},
      graceMs: 0,
      killMs: 0,
      recovery: false,
      system,
    });
    exit();
    expect((await stop()).emptied).toBe(false);
    expect(sent.filter(([, signal]) => signal !== 0)).toEqual([
      [-pgid, "SIGTERM"],
    ]);
  });

  it("takes a group left only with exited, unreaped members (zombies) for empty", async () => {
    const pgid = 4_200_050;
    const { child, exit } = madeUpChild(pgid);
    const sent: [number, NodeJS.Signals | 0][] = [];
    const system: ProcessGroupOps = {
      kill(target, signal) {
        sent.push([target, signal]);
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
      members: () =>
        new Map([[4_200_051, { exited: true, pgid, started: MADE_UP }]]),
      sleep: () => Promise.resolve(),
    };
    const stop = recordGroup(child, { env: {}, recovery: false, system });
    exit();
    expect((await stop()).emptied).toBe(true);
    expect(sent).toEqual([[-pgid, 0]]);
  });

  it("sends nothing to a group id another process leads once the leader is reaped: it was emptied before", async () => {
    const pgid = 4_200_060;
    const { child, exit } = madeUpChild(pgid);
    const sent: [number, NodeJS.Signals | 0][] = [];
    const system: ProcessGroupOps = {
      kill(target, signal) {
        sent.push([target, signal]);
      },
      members: () =>
        new Map([
          [pgid, { pgid, started: LATER }],
          [4_200_061, { pgid, started: LATER }],
        ]),
      sleep: () => Promise.resolve(),
    };
    const stop = recordGroup(child, { env: {}, recovery: false, system });
    exit();
    expect((await stop()).emptied).toBe(true);
    expect(sent).toEqual([[-pgid, 0]]);
  });

  function recordedIn(pgid: number): {
    readonly path: string;
    readonly root: string;
  } {
    const root = scratch();
    const dir = join(root, "processes");
    mkdirSync(dir, { mode: 0o700 });
    const path = recordPath(dir, pgid);
    writePrivate(
      path,
      JSON.stringify({
        group: true,
        owner: thisProcess(),
        pid: pgid,
        started: MADE_UP,
      })
    );
    return { path, root };
  }

  it("tries writing the members again once, and saves them when the second write goes through", async () => {
    const pgid = 4_200_070;
    const { path, root } = recordedIn(pgid);
    const { child, exit } = madeUpChild(pgid);
    const writes: string[] = [];
    const reports: string[] = [];
    let members = new Map<number, SeenProcess>([
      [4_200_071, { pgid, started: MADE_UP }],
    ]);
    const read: (readonly unknown[] | undefined)[] = [];
    const system: ProcessGroupOps = {
      kill(_target, signal) {
        if (signal === 0 && members.size === 0) {
          throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        }
        if (signal === "SIGTERM") {
          read.push(
            (JSON.parse(readFileSync(path, "utf8")) as SpawnRecord).members
          );
          members = new Map();
        }
      },
      members: () => members,
      report: (line) => reports.push(line),
      sleep: () => Promise.resolve(),
      write(at, text) {
        writes.push(at);
        if (writes.length === 1) {
          throw new Error("disk full");
        }
        writePrivate(at, text);
      },
    };
    const stop = recordGroup(child, {
      env: { FOUNDRY_ROOT: root },
      graceMs: 0,
      killMs: 0,
      system,
    });
    exit();
    expect(await stop()).toEqual({ emptied: true, saved: true });
    expect(writes).toEqual([path, path]);
    expect(reports).toEqual([]);
    expect(read).toEqual([[{ pid: 4_200_071, started: MADE_UP }]]);
  });

  it("reports members it could not save, says so, and stops its group all the same", async () => {
    const pgid = 4_200_080;
    const { path, root } = recordedIn(pgid);
    const { child, exit } = madeUpChild(pgid);
    const reports: string[] = [];
    const sent: [number, NodeJS.Signals | 0][] = [];
    let members = new Map<number, SeenProcess>([
      [4_200_081, { pgid, started: MADE_UP }],
    ]);
    let writes = 0;
    const system: ProcessGroupOps = {
      kill(target, signal) {
        if (signal === 0 && members.size === 0) {
          throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        }
        sent.push([target, signal]);
        if (signal === "SIGTERM") {
          members = new Map();
        }
      },
      members: () => members,
      report: (line) => reports.push(line),
      sleep: () => Promise.resolve(),
      write() {
        writes += 1;
        throw new Error("read-only file system");
      },
    };
    const stop = recordGroup(child, {
      env: { FOUNDRY_ROOT: root },
      graceMs: 0,
      killMs: 0,
      system,
    });
    exit();
    expect(await stop()).toEqual({ emptied: true, saved: false });
    expect(writes).toBe(2);
    expect(reports).toEqual([
      expect.stringContaining(
        `could not save the members of group ${String(pgid)} into its recovery record ${path}`
      ),
    ]);
    expect(reports[0]).toContain("read-only file system");
    expect(sent.filter(([, signal]) => signal !== 0)).toEqual([
      [-pgid, "SIGTERM"],
    ]);
  });

  it("keeps the record of a group the listing shows empty while a signal still reaches it, once its leader is reaped, and reports it", async () => {
    const pgid = 4_200_180;
    const { path, root } = recordedIn(pgid);
    const { child, exit } = madeUpChild(pgid);
    const reports: string[] = [];
    const sent: [number, NodeJS.Signals | 0][] = [];
    const system: ProcessGroupOps = {
      kill(target, signal) {
        sent.push([target, signal]);
      },
      members: () => new Map(),
      report: (line) => reports.push(line),
      sleep: () => Promise.resolve(),
    };
    const stop = recordGroup(child, {
      env: { FOUNDRY_ROOT: root },
      graceMs: 0,
      killMs: 0,
      system,
    });
    exit();
    expect((await stop()).emptied).toBe(false);
    expect(sent.filter(([, signal]) => signal !== 0)).toEqual([]);
    expect(existsSync(path)).toBe(true);
    expect(reports).toEqual([
      expect.stringContaining("a signal still reaches it"),
    ]);
  });

  it("stops its own unreaped leader's group even when the group cannot be listed, and reports a reaped one it cannot list", async () => {
    const pgid = 4_200_630;
    const reports: string[] = [];
    const sent: [number, NodeJS.Signals | 0][] = [];
    const system: ProcessGroupOps = {
      kill: (target, signal) => {
        sent.push([target, signal]);
      },
      members: () => undefined,
      report: (line) => reports.push(line),
      sleep: () => Promise.resolve(),
    };
    const held = madeUpChild(pgid);
    const stop = recordGroup(held.child, {
      env: {},
      graceMs: 0,
      killMs: 0,
      recovery: false,
      system,
    });
    expect((await stop()).emptied).toBe(false);
    expect(sent.filter(([, signal]) => signal !== 0)).toEqual([
      [-pgid, "SIGTERM"],
      [-pgid, "SIGKILL"],
    ]);
    expect(reports).toEqual([expect.stringContaining("could not be listed")]);

    reports.length = 0;
    sent.length = 0;
    const reaped = madeUpChild(pgid + 1);
    const later = recordGroup(reaped.child, {
      env: {},
      graceMs: 0,
      killMs: 0,
      recovery: false,
      system,
    });
    reaped.exit();
    expect(await later()).toEqual({ emptied: false, saved: true });
    expect(sent.filter(([, signal]) => signal !== 0)).toEqual([]);
    expect(reports).toEqual([expect.stringContaining("could not be listed")]);
  });

  it("does not take a leader whose exit has already happened for its own unreaped child", async () => {
    const pgid = 4_200_710;
    const reports: string[] = [];
    const sent: [number, NodeJS.Signals | 0][] = [];
    const system: ProcessGroupOps = {
      kill: (target, signal) => {
        sent.push([target, signal]);
      },
      members: () => undefined,
      report: (line) => reports.push(line),
      sleep: () => Promise.resolve(),
    };
    const child = {
      exitCode: 0,
      once() {
        return child;
      },
      pid: pgid,
      signalCode: null,
    } as unknown as Parameters<typeof recordGroup>[0];
    const stop = recordGroup(child, {
      env: {},
      graceMs: 0,
      killMs: 0,
      recovery: false,
      system,
    });
    expect((await stop()).emptied).toBe(false);
    expect(sent.filter(([, signal]) => signal !== 0)).toEqual([]);
    expect(reports).toEqual([expect.stringContaining("its leader is reaped")]);
  });

  it("does not overwrite a recovery record whose started timestamp changed (PID reuse)", async () => {
    const { child, dir, stop } = await realGroup("wait", (spawned, at) =>
      recordGroup(spawned, {
        env: { FOUNDRY_ROOT: at },
        graceMs: 20,
        killMs: 20,
        system: {
          kill: () => undefined,
          members: groupMembers,
          sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
        },
      })
    );
    const path = recordPath(join(dir, "processes"), child.pid ?? 0);
    const replacement: SpawnRecord = {
      group: true,
      owner: thisProcess(),
      pid: child.pid ?? 0,
      started: NEWER,
    };
    writePrivate(path, JSON.stringify(replacement));
    const result = await stop();
    expect(result.saved, "refused to overwrite another process's record").toBe(
      false
    );
    expect(
      JSON.parse(readFileSync(path, "utf8")),
      "replacement record kept untouched"
    ).toEqual(replacement);
    signalOwn(-(child.pid ?? 0), "SIGKILL");
  });
});
