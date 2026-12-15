import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { type ProcessTable, stopOrphans } from "@foundry/lib/node/orphans";
import {
  nodeStartedAt,
  type SeenProcess,
} from "@foundry/lib/node/process-identity";
import {
  forgetRecord,
  recordPath,
  type SpawnRecord,
  writePrivate,
} from "@foundry/lib/node/spawn-record";
import { tempDirSync } from "@foundry/lib/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stopLeftover } from "../helpers/process-cleanup";

const MADE_UP = "ps:Sun Nov 15 08:00:00 2026";

const LATER = "ps:Sun Nov 15 09:00:00 2026";

const FORGET_ASIDE = /^\.\d+\.json\..+\.forget\.json$/;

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

const OWNER = { pid: 4_200_000, started: MADE_UP };

function record(dir: string, entry: SpawnRecord): void {
  writePrivate(recordPath(dir, entry.pid), JSON.stringify(entry));
}

describe("stopOrphans", () => {
  it("keeps, and reports, a record whose start is of another kind than the system reads", async () => {
    const dir = scratch();
    record(dir, {
      group: false,
      owner: { pid: 456, started: null },
      pid: 123,
      started: "Sun Nov 15 12:00:00 2026",
    });
    const stop = await stopOrphans(dir, {
      system: {
        alive: (pid) => pid === 123,
        kill: () => {
          throw new Error("never signalled");
        },
        look: () =>
          new Map([
            [123, { pgid: 123, started: "ps:Sun Nov 15 12:00:00 2026" }],
          ]),
        members: () => new Map(),
        sleep: () => Promise.resolve(),
      },
    });
    expect(stop).toEqual({
      problems: [
        "process 123 runs, and its record names a start of another kind than this system reads; not signalled, its record kept",
      ],
      stopped: [],
    });
    expect(existsSync(recordPath(dir, 123))).toBe(true);
  });

  it("keeps the record of an orphan that will not stop, and says so", async () => {
    const dir = scratch();
    const unkillable = spawn("sleep", ["60"], { stdio: "ignore" });
    children.push(unkillable);
    const pid = unkillable.pid ?? 0;
    const started = nodeStartedAt(pid) ?? MADE_UP;
    record(dir, { group: false, owner: OWNER, pid, started });
    const refused = await stopOrphans(dir, {
      graceMs: 10,
      killMs: 10,
      system: {
        alive: (each) => each === pid,
        kill: () => undefined,
        look: (pids) =>
          new Map(
            pids
              .filter((each) => each === pid)
              .map((each) => [each, { pgid: each, started }])
          ),
        members: () => new Map(),
        sleep: () => Promise.resolve(),
      },
    });
    expect(refused).toEqual({
      problems: [`process ${String(pid)} would not stop; its record is kept`],
      stopped: [],
    });
    expect(existsSync(recordPath(dir, pid))).toBe(true);
  });

  function madeUpTable(
    processes: Map<number, SeenProcess>,
    afterKill: (target: number, name: NodeJS.Signals) => void = () => undefined,
    unlisted: ReadonlySet<number> = new Set()
  ): {
    readonly sent: [number, NodeJS.Signals][];
    readonly table: ProcessTable;
  } {
    const sent: [number, NodeJS.Signals][] = [];
    const pick = (keep: (pid: number, seen: SeenProcess) => boolean) =>
      new Map([...processes].filter(([pid, seen]) => keep(pid, seen)));
    return {
      sent,
      table: {
        alive: (pid) => processes.has(pid) || unlisted.has(pid),
        kill(target, name) {
          sent.push([target, name]);
          for (const [pid, seen] of processes) {
            const reached = target < 0 ? seen.pgid === -target : pid === target;
            if (reached && seen.exited !== true) {
              processes.delete(pid);
            }
          }
          afterKill(target, name);
        },
        look: (pids) => pick((pid) => pids.includes(pid)),
        members: (pgid) => pick((_pid, seen) => seen.pgid === pgid),
        sleep: () => Promise.resolve(),
      },
    };
  }

  it("takes a recorded process that has exited and is not reaped (a zombie) for gone, and signals nothing", async () => {
    const dir = scratch();
    record(dir, {
      group: false,
      owner: OWNER,
      pid: 4_200_001,
      started: MADE_UP,
    });
    const { sent, table } = madeUpTable(
      new Map([
        [4_200_001, { exited: true, pgid: 4_200_001, started: MADE_UP }],
      ])
    );
    expect(await stopOrphans(dir, { system: table })).toEqual({
      problems: [],
      stopped: [],
    });
    expect(sent).toEqual([]);
    expect(existsSync(recordPath(dir, 4_200_001))).toBe(false);
  });

  it("takes an owner that has exited and is not reaped (a zombie) for gone, so its children are stopped", async () => {
    const dir = scratch();
    record(dir, {
      group: false,
      owner: OWNER,
      pid: 4_200_002,
      started: MADE_UP,
    });
    const { sent, table } = madeUpTable(
      new Map([
        [OWNER.pid, { exited: true, pgid: OWNER.pid, started: MADE_UP }],
        [4_200_002, { pgid: OWNER.pid, started: MADE_UP }],
      ])
    );
    expect(
      await stopOrphans(dir, { graceMs: 0, killMs: 0, system: table })
    ).toEqual({ problems: [], stopped: [4_200_002] });
    expect(sent).toEqual([[4_200_002, "SIGTERM"]]);
  });

  it("forgets a group whose leader is gone once only exited, unreaped members (zombies) are left", async () => {
    const dir = scratch();
    record(dir, {
      group: true,
      members: [{ pid: 4_200_004, started: MADE_UP }],
      owner: OWNER,
      pid: 4_200_003,
      started: MADE_UP,
    });
    const { sent, table } = madeUpTable(
      new Map([
        [4_200_004, { exited: true, pgid: 4_200_003, started: MADE_UP }],
      ])
    );
    expect(await stopOrphans(dir, { system: table })).toEqual({
      problems: [],
      stopped: [],
    });
    expect(sent).toEqual([]);
    expect(existsSync(recordPath(dir, 4_200_003))).toBe(false);
  });

  it("proves a group again before it records or signals it: one whose id went to another group meanwhile gets nothing, and is known empty", async () => {
    const dir = scratch();
    const leader = 4_200_010;
    record(dir, { group: true, owner: OWNER, pid: leader, started: MADE_UP });
    const processes = new Map<number, SeenProcess>([
      [leader, { pgid: leader, started: MADE_UP }],
    ]);
    const { sent, table } = madeUpTable(processes);
    let looked = false;
    const system: ProcessTable = {
      ...table,
      look(pids) {
        const seen = table.look(pids);
        if (!looked) {
          looked = true;
          processes.clear();
          processes.set(leader, { pgid: leader, started: LATER });
          processes.set(4_200_011, { pgid: leader, started: LATER });
        }
        return seen;
      },
    };

    const stop = await stopOrphans(dir, { graceMs: 0, killMs: 0, system });

    expect(sent).toEqual([]);
    expect(stop).toEqual({ problems: [], stopped: [] });
    expect(existsSync(recordPath(dir, leader))).toBe(false);
  });

  it("signals a group by its id only while a recorded member is proved in it: not once its id is another group's, which proves it empty", async () => {
    const dir = scratch();
    const leader = 4_200_020;
    const stubborn = 4_200_021;
    record(dir, { group: true, owner: OWNER, pid: leader, started: MADE_UP });
    const processes = new Map<number, SeenProcess>([
      [leader, { pgid: leader, started: MADE_UP }],
      [stubborn, { pgid: leader, started: MADE_UP }],
    ]);
    const { sent, table } = madeUpTable(processes, (target, name) => {
      if (target === -leader && name === "SIGTERM") {
        processes.set(leader, { pgid: leader, started: LATER });
        processes.set(4_200_022, { pgid: leader, started: LATER });
      }
    });

    const stop = await stopOrphans(dir, {
      graceMs: 0,
      killMs: 0,
      system: table,
    });

    expect(sent).toEqual([[-leader, "SIGTERM"]]);
    expect(stop.problems).toEqual([]);
    expect(existsSync(recordPath(dir, leader))).toBe(false);
  });

  it("never takes an owner a signal still reaches for gone because the listing left it out, and says so", async () => {
    const dir = scratch();
    const child = 4_200_120;
    const owner = { pid: 4_200_121, started: MADE_UP };
    record(dir, { group: false, owner, pid: child, started: MADE_UP });
    const { sent, table } = madeUpTable(
      new Map([[child, { pgid: child, started: MADE_UP }]]),
      () => undefined,
      new Set([owner.pid])
    );
    expect(
      await stopOrphans(dir, { graceMs: 0, killMs: 0, system: table })
    ).toEqual({
      problems: [
        expect.stringContaining(
          `owner ${String(owner.pid)} of process ${String(child)} cannot be told gone or running: it is not listed but a signal still reaches it`
        ),
      ],
      stopped: [],
    });
    expect(sent).toEqual([]);
    expect(existsSync(recordPath(dir, child))).toBe(true);
  });

  it("forgets a record left aside by a removal cut short, by the file it read it from", async () => {
    const dir = scratch();
    const gone = {
      group: false,
      owner: OWNER,
      pid: 4_200_140,
      started: MADE_UP,
    };
    const path = recordPath(dir, gone.pid);
    record(dir, gone);
    expect(() =>
      forgetRecord(path, gone, {
        link: () => {
          throw new Error("the host stopped");
        },
        read: () => {
          throw new Error("the host stopped");
        },
        remove: () => {
          throw new Error("the host stopped");
        },
        rename: (from, to) => renameSync(from, to),
      })
    ).toThrow("the host stopped");
    expect(readdirSync(dir)).toEqual([expect.stringMatching(FORGET_ASIDE)]);
    const { sent, table } = madeUpTable(new Map());
    expect(await stopOrphans(dir, { system: table })).toEqual({
      problems: [],
      stopped: [],
    });
    expect(sent).toEqual([]);
    expect(readdirSync(dir)).toEqual([]);

    const orphan = { ...gone, pid: 4_200_141 };
    const aside = join(dir, `.${String(orphan.pid)}.json.left.forget.json`);
    writePrivate(aside, JSON.stringify(orphan));
    const running = madeUpTable(
      new Map([[orphan.pid, { pgid: orphan.pid, started: MADE_UP }]])
    );
    expect(
      await stopOrphans(dir, { graceMs: 0, killMs: 0, system: running.table })
    ).toEqual({ problems: [], stopped: [orphan.pid] });
    expect(running.sent).toEqual([[orphan.pid, "SIGTERM"]]);
    expect(readdirSync(dir)).toEqual([]);
  });

  function judged(
    listed: Map<number, SeenProcess>,
    answering: ReadonlySet<number>
  ): { readonly sent: unknown[]; readonly table: ProcessTable } {
    const sent: unknown[] = [];
    return {
      sent,
      table: {
        alive: (pid) => listed.has(pid) || answering.has(pid),
        kill: (...args) => {
          sent.push(args);
          throw new Error("nothing here may be signalled");
        },
        look: (pids) =>
          new Map([...listed].filter(([pid]) => pids.includes(pid))),
        members: (pgid) =>
          new Map([...listed].filter(([, seen]) => seen.pgid === pgid)),
        sleep: () => Promise.resolve(),
      },
    };
  }

  it("keeps, and reports, the record of a process the listing leaves out that a signal still reaches, whoever it is: child, leader or member", async () => {
    const child = 4_200_150;
    const leader = 4_200_151;
    const member = 4_200_152;
    const owner = { pid: 4_200_159, started: MADE_UP };
    const cases: [string, SpawnRecord, number][] = [
      ["child", { group: false, owner, pid: child, started: MADE_UP }, child],
      ["leader", { group: true, owner, pid: leader, started: MADE_UP }, leader],
      [
        "member",
        {
          group: true,
          members: [{ pid: member, started: MADE_UP }],
          owner,
          pid: leader,
          started: MADE_UP,
        },
        member,
      ],
    ];
    for (const [kind, entry, answering] of cases) {
      const dir = scratch();
      record(dir, entry);
      const { sent, table } = judged(new Map(), new Set([answering]));
      const stop = await stopOrphans(dir, {
        graceMs: 0,
        killMs: 0,
        system: table,
      });
      expect({ kind, sent, stopped: stop.stopped }).toEqual({
        kind,
        sent: [],
        stopped: [],
      });
      expect({ kind, problems: stop.problems }).toEqual({
        kind,
        problems: [expect.stringContaining("a signal still reaches it")],
      });
      expect({ kept: existsSync(recordPath(dir, entry.pid)), kind }).toEqual({
        kept: true,
        kind,
      });
    }
  });

  it("forgets the record of a process gone on proof: unlisted with no signal reaching it, or listed exited and unreaped though a signal reaches it", async () => {
    const pid = 4_200_160;
    const owner = { pid: 4_200_169, started: MADE_UP };
    for (const [kind, listed] of [
      ["unlisted", new Map<number, SeenProcess>()],
      [
        "zombie",
        new Map<number, SeenProcess>([
          [pid, { exited: true, pgid: pid, started: MADE_UP }],
        ]),
      ],
    ] as const) {
      for (const group of [false, true]) {
        const dir = scratch();
        record(dir, { group, owner, pid, started: MADE_UP });
        const { sent, table } = judged(listed, new Set());
        expect({
          group,
          kind,
          stop: await stopOrphans(dir, { system: table }),
        }).toEqual({ group, kind, stop: { problems: [], stopped: [] } });
        expect(sent).toEqual([]);
        expect({ group, kept: existsSync(recordPath(dir, pid)), kind }).toEqual(
          {
            group,
            kept: false,
            kind,
          }
        );
      }
    }
  });

  it("does not take an orphan for gone, once signalled, while it is unlisted but a signal still reaches it", async () => {
    const dir = scratch();
    const pid = 4_200_170;
    record(dir, { group: false, owner: OWNER, pid, started: MADE_UP });
    let listed = true;
    const sent: unknown[] = [];
    const table: ProcessTable = {
      alive: (each) => each === pid,
      kill: (...args) => {
        sent.push(args);
        listed = false;
      },
      look: (pids) =>
        new Map(
          listed && pids.includes(pid)
            ? [[pid, { pgid: pid, started: MADE_UP }]]
            : []
        ),
      members: () => new Map(),
      sleep: () => Promise.resolve(),
    };
    const stop = await stopOrphans(dir, {
      graceMs: 0,
      killMs: 0,
      system: table,
    });
    expect(sent).toEqual([[pid, "SIGTERM"]]);
    expect(stop.stopped).toEqual([]);
    expect(stop.problems).toEqual([
      expect.stringContaining("a signal still reaches it"),
    ]);
    expect(existsSync(recordPath(dir, pid))).toBe(true);
  });

  it("stops a recorded member that still runs as recorded though it left the group, and keeps the record until it is gone", async () => {
    const dir = scratch();
    const leader = 4_200_600;
    const member = 4_200_601;
    record(dir, {
      group: true,
      members: [
        { pid: leader, started: MADE_UP },
        { pid: member, started: MADE_UP },
      ],
      owner: OWNER,
      pid: leader,
      started: MADE_UP,
    });
    const { sent, table } = madeUpTable(
      new Map([[member, { pgid: member, started: MADE_UP }]])
    );
    const stop = await stopOrphans(dir, {
      graceMs: 0,
      killMs: 0,
      system: table,
    });
    expect(sent).toEqual([[member, "SIGTERM"]]);
    expect(stop).toEqual({ problems: [], stopped: [leader] });
    expect(existsSync(recordPath(dir, leader))).toBe(false);

    const kept = scratch();
    record(kept, {
      group: true,
      members: [{ pid: member, started: MADE_UP }],
      owner: OWNER,
      pid: leader,
      started: MADE_UP,
    });
    const stubborn = judged(
      new Map([[member, { pgid: member, started: MADE_UP }]]),
      new Set()
    );
    const refused = await stopOrphans(kept, {
      graceMs: 0,
      killMs: 0,
      system: { ...stubborn.table, kill: () => undefined },
    });
    expect(refused.problems).toEqual([expect.stringContaining(String(member))]);
    expect(existsSync(recordPath(kept, leader))).toBe(true);
  });

  it("takes a group whose leader's pid a new process holds for empty: no member of it can be left", async () => {
    const dir = scratch();
    const leader = 4_200_610;
    record(dir, {
      group: true,
      members: [{ pid: leader, started: MADE_UP }],
      owner: OWNER,
      pid: leader,
      started: MADE_UP,
    });
    const { sent, table } = madeUpTable(
      new Map([[leader, { pgid: leader, started: LATER }]])
    );
    expect(
      await stopOrphans(dir, { graceMs: 0, killMs: 0, system: table })
    ).toEqual({
      problems: [],
      stopped: [],
    });
    expect(sent).toEqual([]);
    expect(existsSync(recordPath(dir, leader))).toBe(false);
  });

  it("reports, every time, an orphan kept because its owner cannot be told gone or running", async () => {
    for (const [kind, owner] of [
      [
        "a start without its kind",
        { pid: 4_200_620, started: "Sun Nov 15 07:00:00 2026" },
      ],
      ["no start", { pid: 4_200_620, started: null }],
    ] as const) {
      const dir = scratch();
      const child = 4_200_621;
      record(dir, { group: false, owner, pid: child, started: MADE_UP });
      const { sent, table } = madeUpTable(
        new Map([
          [owner.pid, { pgid: owner.pid, started: LATER }],
          [child, { pgid: 1, started: MADE_UP }],
        ])
      );
      for (let start = 0; start < 2; start += 1) {
        const stop = await stopOrphans(dir, { system: table });
        expect({ kind, problems: stop.problems }).toEqual({
          kind,
          problems: [expect.stringContaining(`owner ${String(owner.pid)}`)],
        });
      }
      expect(sent).toEqual([]);
      expect(existsSync(recordPath(dir, child))).toBe(true);
    }
  });

  it("keeps, and reports, a group the listing shows empty while a signal still reaches it", async () => {
    const dir = scratch();
    const leader = 4_200_700;
    record(dir, {
      group: true,
      members: [],
      owner: OWNER,
      pid: leader,
      started: MADE_UP,
    });
    const sent: unknown[] = [];
    const table: ProcessTable = {
      alive: (pid) => pid === -leader,
      kill: (...args) => {
        sent.push(args);
      },
      look: () => new Map(),
      members: () => new Map(),
      sleep: () => Promise.resolve(),
    };
    const stop = await stopOrphans(dir, {
      graceMs: 0,
      killMs: 0,
      system: table,
    });
    expect(sent).toEqual([]);
    expect(stop.stopped).toEqual([]);
    expect(stop.problems).toEqual([
      expect.stringContaining(
        `group ${String(leader)} is not listed but a signal still reaches it`
      ),
    ]);
    expect(existsSync(recordPath(dir, leader))).toBe(true);
  });

  it("rejects records with pid <= 1 or member pid <= 1 without signalling anything", async () => {
    const dir = scratch();
    record(dir, { group: false, owner: OWNER, pid: 0, started: MADE_UP });
    record(dir, { group: false, owner: OWNER, pid: 1, started: MADE_UP });
    record(dir, {
      group: true,
      members: [{ pid: 0, started: MADE_UP }],
      owner: OWNER,
      pid: 4_200_750,
      started: MADE_UP,
    });
    const sent: unknown[] = [];
    const table: ProcessTable = {
      alive: () => true,
      kill: (...args) => {
        sent.push(args);
        throw new Error("must never signal pid <= 1");
      },
      look: () => new Map(),
      members: () => new Map(),
      sleep: () => Promise.resolve(),
    };
    const stop = await stopOrphans(dir, {
      graceMs: 0,
      killMs: 0,
      system: table,
    });
    expect(sent, "no signal sent").toEqual([]);
    expect(stop.stopped, "nothing stopped").toEqual([]);
    expect(
      [...stop.problems].sort(),
      "all three rejected as invalid records"
    ).toEqual(
      [
        `${recordPath(dir, 0)} is not a process record`,
        `${recordPath(dir, 1)} is not a process record`,
        `${recordPath(dir, 4_200_750)} is not a process record`,
      ].sort()
    );
  });
});
