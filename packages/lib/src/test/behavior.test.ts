import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withAbort } from "@foundry/lib/abort";
import { base64ToBytes, bytesToBase64 } from "@foundry/lib/encoding";
import type { Exactly } from "@foundry/lib/exactly";
import { globToRegExp } from "@foundry/lib/glob";
import { lockOwner } from "@foundry/lib/node/file-lock";
import { type ProcessTable, stopOrphans } from "@foundry/lib/node/orphans";
import {
  groupMembers,
  isGone,
  nodeStartedAt,
  type ProcessLookup,
  procListing,
  procStat,
  psLine,
  psListing,
  type SeenProcess,
  sameProcess,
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
import { startedAt } from "@foundry/lib/process-identity";
import { startScript } from "@foundry/lib/testing/child-script";
import { anotherStart } from "@foundry/lib/testing/process-identity";
import { afterEach, describe, expect, it, vi } from "vitest";
import { lockedBy } from "./helpers/locks";
import { pidWritten } from "./helpers/pid-file";
import { signalOwn, stopLeftover } from "./helpers/process-cleanup";

const MADE_UP = "ps:Sun Nov 15 08:00:00 2026";
const LATER = "ps:Sun Nov 15 09:00:00 2026";
const NEWER = "ps:Sun Nov 15 10:00:00 2026";
const BOOT = "6f1c2a7e-2b9d-4c2e-9a51-0d3b7c8e9f10";
const STAT_REST =
  "1 4242 4242 0 -1 4194560 120 0 0 0 3 1 0 0 20 0 1 0 987654 1000 200";
const FORGET_ASIDE = /^\.\d+\.json\..+\.forget\.json$/;
const LINUX_START = /^linux:[0-9a-f-]{36}:\d+$/;
const PS_START = /^ps:\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4}$/;
const PROCESS_IDENTITY = fileURLToPath(
  import.meta.resolve("@foundry/lib/node/process-identity")
);

const made: string[] = [];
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
  for (const dir of made.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "lib-behavior-"));
  made.push(dir);
  return dir;
}

function exited(child: ChildProcess): Promise<unknown> {
  return child.exitCode === null && child.signalCode === null
    ? new Promise((done) => child.once("exit", done))
    : Promise.resolve();
}

describe("withAbort", () => {
  it("passes work through, and rejects with the signal's or a supplied reason, even one that throws", async () => {
    const { signal } = new AbortController();
    const failure = new Error("failed");
    await expect(
      withAbort(Promise.resolve("done"), signal),
      "result"
    ).resolves.toBe("done");
    await expect(
      withAbort(Promise.reject(failure), signal),
      "rejection"
    ).rejects.toBe(failure);

    const never = new Promise<never>(() => undefined);
    const controller = new AbortController();
    const stopped = new Error("stopped");
    const racing = withAbort(never, controller.signal);
    controller.abort(stopped);
    await expect(racing, "mid-flight").rejects.toBe(stopped);

    const custom = new Error("custom");
    const other = new AbortController();
    const supplied = withAbort(never, other.signal, () => custom);
    const boom = new Error("reason failed");
    const throwing = withAbort(never, other.signal, () => {
      throw boom;
    });
    other.abort();
    await expect(supplied, "supplied reason").rejects.toBe(custom);
    await expect(throwing, "reason that throws").rejects.toBe(boom);
  });

  it("rejects an already aborted signal and absorbs the work's later rejection", async () => {
    const reason = new Error("already stopped");
    const late = Promise.reject(new Error("late"));
    await expect(withAbort(late, AbortSignal.abort(reason))).rejects.toBe(
      reason
    );
  });
});

describe("globToRegExp", () => {
  function sequence(seed: number): () => number {
    let state = seed;
    return () => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state / 2_147_483_648;
    };
  }
  const PATTERN_PIECES = [
    "a",
    "b",
    ".",
    "/",
    "*",
    "**",
    "**/",
    "?",
    "{a,b}",
    "{a*,**/b}",
    "{x}",
    "{",
    "}",
    ",",
  ];
  const PATH_PIECES = ["a", "b", ".", "/", "x", "{", "}", ",", "\n"];

  it("matches exactly what the equivalent backtracking regex matches", () => {
    const next = sequence(7);
    const pick = <T>(items: readonly T[]): T =>
      items[Math.floor(next() * items.length)] as T;
    for (let round = 0; round < 3000; round += 1) {
      const pattern = Array.from({ length: 1 + Math.floor(next() * 6) }, () =>
        pick(PATTERN_PIECES)
      ).join("");
      const glob = globToRegExp(pattern);
      const reference = new RegExp(glob.source);
      for (let probe = 0; probe < 8; probe += 1) {
        const path = Array.from({ length: Math.floor(next() * 8) }, () =>
          pick(PATH_PIECES)
        ).join("");
        expect([pattern, path, glob.test(path)]).toEqual([
          pattern,
          path,
          reference.test(path),
        ]);
      }
    }
  });

  it("reads a path one UTF-16 code unit at a time, as the regex does", () => {
    for (const [pattern, path] of [
      ["file?.ts", "file\u{1F600}.ts"],
      ["file??.ts", "file\u{1F600}.ts"],
      ["*.ts", "\u{1F600}.ts"],
      ["**", "a\nb"],
      ["**/*.ts", "a b/c.ts"],
      ["*", "a\rb"],
    ] as const) {
      const glob = globToRegExp(pattern);
      expect([pattern, glob.test(path)]).toEqual([
        pattern,
        new RegExp(glob.source).test(path),
      ]);
    }
  });

  it("keeps matching linear when wildcards overlap", () => {
    const path = Array.from({ length: 16 }, () => "a".repeat(255)).join("/");
    const started = performance.now();
    expect(globToRegExp("**a**a**a**a**b").test(path)).toBe(false);
    expect(globToRegExp("*a*a*a*a*a*a*b").test("a".repeat(255))).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("matches a brace with more alternatives than one call takes arguments", () => {
    const glob = globToRegExp(`a{${",".repeat(200_000)}}b`);
    expect([glob.test("ab"), glob.test("axb")]).toEqual([true, false]);
  });
});

it("encodes base64 values larger than an argument-spread call can hold", () => {
  const bytes = new Uint8Array(1024 * 1024 + 7);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = index % 251;
  }
  const decoded = base64ToBytes(bytesToBase64(bytes));
  expect(decoded).toHaveLength(bytes.length);
  expect(decoded.every((byte, index) => byte === bytes[index])).toBe(true);
});

it("keeps a type that agrees and collapses one that does not", () => {
  interface Shape {
    readonly count?: number;
    readonly id: string;
  }
  const agrees: Exactly<{ id: string; count?: number }, Shape> = { id: "a" };
  // @ts-expect-error
  const missing: Exactly<{ count?: number }, Shape> = { id: "a" };
  // @ts-expect-error
  const extra: Exactly<{ id: string; owner: string }, Shape> = { id: "a" };
  // @ts-expect-error
  const changed: Exactly<{ id: number }, Shape> = { id: "a" };
  const optionalExtra: Exactly<{ id: string; note?: string }, Shape> = {
    id: "a",
  };
  expect([agrees, missing, extra, changed, optionalExtra]).toHaveLength(5);
});

function lookup(
  alive: boolean,
  seen: SeenProcess | "absent" | undefined
): ProcessLookup {
  return {
    alive: () => alive,
    look: (pids) =>
      seen === undefined
        ? undefined
        : new Map(
            seen === "absent" ? [] : pids.map((pid) => [pid, seen] as const)
          ),
  };
}

describe("process identity", () => {
  it("reads a /proc start from the ticks since boot and the boot's id, whatever the command is called", () => {
    for (const command of ["sleep", "a b c", "evil) (x", ") ((", "(tricky)"]) {
      expect(
        [command, procStat(`4243 (${command}) S ${STAT_REST}`, ` ${BOOT}\n`)],
        command
      ).toEqual([command, { pgid: 4242, started: `linux:${BOOT}:987654` }]);
    }
    expect(
      [
        procStat("no parentheses here", BOOT),
        procStat("1 (x) S 1", BOOT),
        procStat(`4243 (sleep) S ${STAT_REST}`, "not-a-boot-id"),
        procStat(`4243 (sleep) S ${STAT_REST}`, ""),
        procStat(`4243 (sleep) ?? ${STAT_REST}`, BOOT),
      ],
      "not stat lines"
    ).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(
      [
        procStat(`4243 (sleep) Z ${STAT_REST}`, BOOT)?.exited,
        procStat(`4243 (sleep) X ${STAT_REST}`, BOOT)?.exited,
        procStat(`4243 (sleep) S ${STAT_REST}`, BOOT)?.exited,
      ],
      "exited and unreaped"
    ).toEqual([true, true, undefined]);
  });

  it("reads a ps line only in its exact shape: anything truncated, reordered or extra is not one", () => {
    expect(
      psLine("  4200201   4200201 Ss   Sun Nov  5 08:00:00 2026  "),
      "good"
    ).toEqual([
      4_200_201,
      { pgid: 4_200_201, started: "ps:Sun Nov 5 08:00:00 2026" },
    ]);
    expect(
      psLine("12768 11558 ?NE  Sun Nov 15 22:33:54 2026    ")?.[0],
      "odd state"
    ).toBe(12_768);
    expect(
      ["Z", "ZN"].map(
        (state) =>
          psLine(`  102   101 ${state}   Sun Nov 15 08:00:01 2026`)?.[1].exited
      ),
      "zombies"
    ).toEqual([true, true]);
    for (const line of [
      "",
      "   ",
      "not a line",
      "4200201 4200201 S Sun Nov 15 08:00:00",
      "4200201 4200201 S Sun Nov 15 08:00",
      "4200201 4200201 S Sun Nov 15",
      "4200201 S 4200201 Sun Nov 15 08:00:00 2026",
      "4200201 4200201 Sun Nov 15 08:00:00 2026",
      "4200201 4200201 S Sun Nov 15 08:00:00 2026 extra",
      "4200201 4200201 S 4200201 Sun Nov 15 08:00:00 2026",
      "4200201 4200201 S Sun Foo 15 08:00:00 2026",
      "4200201 4200201 S Nov Sun 15 08:00:00 2026",
      "4200201 4200201 S Sun Nov 32 08:00:00 2026",
      "4200201 4200201 S Sun Nov 0 08:00:00 2026",
      "4200201 4200201 S Sun Nov 15 25:00:00 2026",
      "4200201 4200201 S Sun Nov 15 08:61:00 2026",
      "4200201 4200201 S Sun Nov 15 08:00:61 2026",
      "4200201 4200201 S Sun Nov 15 08:00:00 26",
      "4200201 4200201 - Sun Nov 15 08:00:00 2026",
      "4200201 4200201 s Sun Nov 15 08:00:00 2026",
    ]) {
      expect({ line, parsed: psLine(line) }).toEqual({
        line,
        parsed: undefined,
      });
    }
  });

  it("takes a listing with any line it cannot read for one it cannot tell anything from", () => {
    const good = "  4200211   4200211 Ss   Sun Nov 15 08:00:00 2026";
    expect(psListing("")?.size, "empty").toBe(0);
    expect(
      psListing(`${good}\n  4200212   4200211 S    Sun Nov 15 08:00:00\n`),
      "truncated"
    ).toBeUndefined();
    expect(psListing("ps: something went wrong\n"), "an error").toBeUndefined();
    const truncated: ProcessLookup = {
      alive: () => true,
      look: () => psListing("4200213 1 S Sun Nov 15 08:00:00\n"),
    };
    expect(
      isGone({ pid: 4_200_213, started: MADE_UP }, truncated),
      "never gone on a bad listing"
    ).toBe(false);
  });

  it("passes over, in a /proc listing, a process another user keeps or that went mid-read, and fails only on one it cannot make sense of", () => {
    const failing = (code: string) => {
      throw Object.assign(new Error(code), { code });
    };
    const codes: Record<number, string> = {
      2: "EACCES",
      3: "EPERM",
      4: "ESRCH",
      5: "ENOENT",
    };
    const read = (pid: number): string => {
      const code = codes[pid];
      return code === undefined
        ? `${String(pid)} (sleep) S ${STAT_REST}`
        : failing(code);
    };
    expect(
      [...(procListing([1, 2, 3, 4, 5], read, BOOT) ?? []).keys()],
      "listed"
    ).toEqual([1]);
    expect(
      procListing(
        [1, 6],
        (pid) => (pid === 6 ? failing("EIO") : read(pid)),
        BOOT
      ),
      "EIO"
    ).toBeUndefined();
    expect(
      procListing([1, 7], (pid) => (pid === 7 ? "garbled" : read(pid)), BOOT),
      "garbled"
    ).toBeUndefined();
    expect(
      procListing(
        [8],
        () => {
          throw new Error("no code");
        },
        BOOT
      ),
      "an error without a code"
    ).toBeUndefined();
  });

  it("takes an exited, unreaped owner (a zombie) for gone though a signal still reaches it", () => {
    const zombie = lookup(true, { exited: true, pgid: 1, started: MADE_UP });
    expect(
      [
        isGone({ pid: 4_200_101, started: MADE_UP }, zombie),
        isGone({ pid: 4_200_102, started: null }, zombie),
        startedAt(4_200_103, zombie),
      ],
      "zombie"
    ).toEqual([true, true, null]);
  });

  it("never takes a running owner for gone when the system cannot say, or lists nothing for a pid that answers", () => {
    expect(
      [
        isGone(
          { pid: 4_200_111, started: MADE_UP },
          lookup(true, { pgid: 1, started: MADE_UP })
        ),
        isGone(
          { pid: 4_200_112, started: null },
          lookup(true, { pgid: 1, started: MADE_UP })
        ),
        isGone({ pid: 4_200_113, started: MADE_UP }, lookup(true, undefined)),
        isGone({ pid: 4_200_115, started: MADE_UP }, lookup(true, "absent")),
        isGone({ pid: 4_200_116, started: MADE_UP }, lookup(false, "absent")),
        isGone(
          { pid: 4_200_117, started: MADE_UP },
          lookup(true, { pgid: 1, started: LATER })
        ),
      ],
      "gone"
    ).toEqual([false, false, false, false, true, true]);
    expect(
      startedAt(4_200_114, lookup(true, undefined)),
      "no listing"
    ).toBeUndefined();
    expect(
      isGone({ pid: process.pid, started: "Sun Nov 15 12:00:00 2026" }),
      "a start without a kind"
    ).toBe(false);
  });

  it.runIf(process.platform === "linux")(
    "reads this process's start and group from /proc on Linux",
    () => {
      const stat = readFileSync(`/proc/${String(process.pid)}/stat`, "utf8");
      const pgid = Number(
        stat
          .slice(stat.lastIndexOf(")") + 1)
          .trim()
          .split(" ")[2]
      );
      expect(thisProcess().started).toMatch(LINUX_START);
      expect(groupMembers(pgid)?.has(process.pid)).toBe(true);
    }
  );

  it.runIf(process.platform !== "linux")(
    "reads a start from ps elsewhere",
    () => {
      expect(thisProcess().started).toMatch(PS_START);
    }
  );

  it.skipIf(process.platform === "linux")(
    "never takes a start it read a moment ago as proof that a pid's new process is gone",
    () => {
      const dir = scratch();
      const child = spawn("sleep", ["30"], { stdio: "ignore" });
      children.push(child);
      const pid = String(child.pid);
      const seen = join(dir, "seen");
      writeFileSync(seen, "Sun Nov 15 12:00:00 2026");
      writeFileSync(
        join(dir, "ps"),
        `#!/bin/sh\nif [ "$4" = "${pid}" ]; then printf '${pid} ${pid} S '; cat '${seen}'; else exec /bin/ps "$@"; fi\n`,
        { mode: 0o700 }
      );
      const script = join(dir, "check.ts");
      writeFileSync(
        script,
        `const { isGone } = await import(${JSON.stringify(PROCESS_IDENTITY)});
const { writeFileSync } = await import("node:fs");
const before = isGone({ pid: ${pid}, started: "ps:Sun Nov 15 12:00:00 2026" });
writeFileSync(${JSON.stringify(seen)}, "Sun Nov 15 12:01:00 2026");
const after = isGone({ pid: ${pid}, started: "ps:Sun Nov 15 12:01:00 2026" });
const former = isGone({ pid: ${pid}, started: "ps:Sun Nov 15 12:00:00 2026" });
console.log(JSON.stringify({ after, before, former }));`
      );
      const output = execFileSync("bun", [script], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
      });
      expect(JSON.parse(output.trim())).toEqual({
        after: false,
        before: false,
        former: true,
      });
    }
  );

  it("does no I/O when the Node adapter is imported, only when asked", () => {
    const dir = scratch();
    const marker = join(dir, "ps-called");
    writeFileSync(
      join(dir, "ps"),
      `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexec /bin/ps "$@"\n`,
      {
        mode: 0o700,
      }
    );
    const script = join(dir, "import-only.ts");
    writeFileSync(
      script,
      `import { existsSync } from "node:fs";
const mod = await import(${JSON.stringify(PROCESS_IDENTITY)});
const calledOnImport = existsSync(${JSON.stringify(marker)});
const self = mod.thisProcess();
console.log(JSON.stringify({ calledOnImport, pid: self.pid }));`
    );
    const output = execFileSync("bun", [script], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` },
    });
    const parsed = JSON.parse(output.trim()) as {
      calledOnImport: boolean;
      pid: number;
    };
    expect(parsed.calledOnImport).toBe(false);
    expect(parsed.pid).toBeGreaterThan(0);
  });

  it("gives each runtime's portable process its own start token even when the clock reads 0", async () => {
    vi.spyOn(Date, "now").mockReturnValue(0);
    vi.resetModules();
    const first = (
      await import("@foundry/lib/process-identity")
    ).portableProcess();
    vi.resetModules();
    const second = (
      await import("@foundry/lib/process-identity")
    ).portableProcess();
    expect([first.pid, second.pid]).toEqual([0, 0]);
    expect(first.started).not.toBe("1970-01-01T00:00:00.000Z");
    expect(first.started).not.toBe(second.started);
    expect([sameProcess(first, second), sameProcess(first, first)]).toEqual([
      false,
      true,
    ]);
  });
});

it("takes no lock holder's start from a note about another lock file, nor another pid", async () => {
  const lock = join(scratch(), "state.lock");
  await lockedBy(lock, { pid: process.pid, started: anotherStart() });
  const note = await readFile(`${lock}.owner`, "utf8");
  await rm(lock);
  await writeFile(lock, String(process.pid));
  await writeFile(`${lock}.owner`, note);
  expect(lockOwner(lock), "note about another file").toEqual({
    pid: process.pid,
    started: null,
  });
  await lockedBy(lock, { pid: process.pid + 1, started: "x" });
  await writeFile(lock, String(process.pid));
  expect(lockOwner(lock)?.started, "note about another pid").toBeNull();
  await writeFile(`${lock}.owner`, "{damaged");
  expect(lockOwner(lock)?.started, "damaged note").toBeNull();
});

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
});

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
});

describe("startScript", () => {
  it("reads lines in order, then the exit", async () => {
    const child = await startScript(
      'console.log("one"); console.log(process.argv[2]);',
      ["two"]
    );
    try {
      expect([await child.line(), await child.line()]).toEqual(["one", "two"]);
      await child.exited();
    } finally {
      await child.stop();
    }
  });

  it("rejects the wait at once for a script that fails before printing", async () => {
    const child = await startScript('throw new Error("broken");', []);
    try {
      await expect(child.line(), "line").rejects.toThrow("exited with 1");
      await expect(child.exited(), "exit").rejects.toThrow("exited with 1");
    } finally {
      await child.stop();
    }
  });

  it("kills, after a grace period, a script that ignores SIGTERM", async () => {
    const child = await startScript(
      'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);',
      []
    );
    try {
      expect(await child.line()).toBe("ready");
      await child.stop(200);
      await expect(child.exited(1000)).rejects.toThrow("exited with null");
    } finally {
      await child.stop(0);
    }
  });

  it("leaves the next line to the next wait after a wait times out, and bounds a wait on a script that hangs", async () => {
    const child = await startScript(
      'setTimeout(() => console.log("late"), 300); setInterval(() => {}, 1000);',
      []
    );
    try {
      await expect(child.line(50), "timed out").rejects.toThrow(
        "child script: no line in 50 ms"
      );
      expect(await child.line(), "next wait").toBe("late");
      await expect(child.exited(50), "exit wait").rejects.toThrow(
        "child script: no exit in 50 ms"
      );
    } finally {
      await child.stop();
    }
    await expect(child.exited(1000), "killed").rejects.toThrow(
      "exited with null"
    );
  });
});
