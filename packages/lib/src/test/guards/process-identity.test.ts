import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  groupMembers,
  isGone,
  type ProcessLookup,
  procListing,
  procStat,
  psLine,
  psListing,
  type SeenProcess,
  sameProcess,
  thisProcess,
} from "@foundry/lib/node/process-identity";
import { startedAt } from "@foundry/lib/process-identity";
import { tempDirSync } from "@foundry/lib/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stopLeftover } from "../helpers/process-cleanup";

const MADE_UP = "ps:Sun Nov 15 08:00:00 2026";

const LATER = "ps:Sun Nov 15 09:00:00 2026";

const BOOT = "6f1c2a7e-2b9d-4c2e-9a51-0d3b7c8e9f10";

const STAT_REST =
  "1 4242 4242 0 -1 4194560 120 0 0 0 3 1 0 0 20 0 1 0 987654 1000 200";

const LINUX_START = /^linux:[0-9a-f-]{36}:\d+$/;

const PS_START = /^ps:\w{3} \w{3} +\d+ \d\d:\d\d:\d\d \d{4}$/;

const PROCESS_IDENTITY = fileURLToPath(
  import.meta.resolve("@foundry/lib/node/process-identity")
);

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
