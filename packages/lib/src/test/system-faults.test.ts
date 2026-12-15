import { spawn } from "node:child_process";
import { fstatSync, rmSync, statSync, writeFileSync } from "node:fs";
import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomicSync } from "@foundry/lib/node/atomic-file";
import {
  acquireFileLock,
  lockContents,
  tryFileLock,
} from "@foundry/lib/node/file-lock";
import { isGone, nodeStartedAt } from "@foundry/lib/node/process-identity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exitedPid } from "./helpers/locks";

const PROC_STAT = /^\/proc\/(\d+)\/stat$/;

const faults = vi.hoisted(() => ({
  afterWrite: undefined as ((file: unknown) => void) | undefined,
  beforeRead: undefined as
    | { readonly path: string; nth: number; readonly run: () => void }
    | undefined,
  beforeRemoval: undefined as
    | { readonly path: string; readonly run: () => void }
    | undefined,
  failWrite: false,
  unread: new Set<number>(),
}));

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  const runBeforeRead = (file: string) => {
    const hook = faults.beforeRead;
    if (hook && file === hook.path) {
      hook.nth -= 1;
      if (hook.nth === 0) {
        faults.beforeRead = undefined;
        hook.run();
      }
    }
  };
  return {
    ...actual,
    openSync: ((path: unknown, flags?: unknown, ...rest: unknown[]) => {
      if (flags === "r") {
        runBeforeRead(String(path));
      }
      return (actual.openSync as (...args: unknown[]) => number)(
        path,
        flags,
        ...rest
      );
    }) as typeof actual.openSync,
    readFileSync: ((path: unknown, ...rest: unknown[]) => {
      const file = String(path);
      runBeforeRead(file);
      const proc = PROC_STAT.exec(file);
      if (proc && faults.unread.has(Number(proc[1]))) {
        throw Object.assign(new Error("missing"), { code: "ENOENT" });
      }
      return (actual.readFileSync as (...args: unknown[]) => unknown)(
        path,
        ...rest
      );
    }) as typeof actual.readFileSync,
    rmSync: (...args: Parameters<typeof actual.rmSync>) => {
      const hook = faults.beforeRemoval;
      if (hook && args[0] === hook.path) {
        faults.beforeRemoval = undefined;
        hook.run();
      }
      actual.rmSync(...args);
    },
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
      actual.writeFileSync(...args);
      faults.afterWrite?.(args[0]);
    },
    writeSync: (...args: Parameters<typeof actual.writeSync>) => {
      if (faults.failWrite) {
        faults.failWrite = false;
        throw new Error("disk full");
      }
      return actual.writeSync(...args);
    },
  };
});

vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  return {
    ...actual,
    spawnSync: ((command: string, args: readonly string[], options: object) => {
      const pids = (args.at(-1) ?? "").split(",").map(Number);
      if (command === "ps" && pids.some((pid) => faults.unread.has(pid))) {
        return {
          output: [],
          pid: 0,
          signal: null,
          status: 1,
          stderr: "",
          stdout: "",
        };
      }
      return actual.spawnSync(command, args, options);
    }) as typeof actual.spawnSync,
  };
});

let directory: string;
let lock: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "lib-system-faults-"));
  lock = join(directory, "state.lock");
});

afterEach(async () => {
  faults.afterWrite = undefined;
  faults.beforeRead = undefined;
  faults.beforeRemoval = undefined;
  faults.failWrite = false;
  faults.unread.clear();
  await rm(directory, { force: true, recursive: true });
});

describe("a file lock under racing processes and failing disks", () => {
  it("removes a lock whose holder could not be recorded, so it cannot wedge", async () => {
    faults.failWrite = true;
    await expect(acquireFileLock(lock), "failed write").rejects.toThrow(
      "disk full"
    );
    expect(await readdir(directory), "nothing left").toEqual([]);

    const release = await acquireFileLock(lock, { waitMs: 30 });
    await release();
  });

  it("does not let a breaker remove the lock another breaker took", async () => {
    const dead = exitedPid();
    await writeFile(lock, String(dead));
    let other: ReturnType<typeof tryFileLock> | undefined;
    faults.beforeRemoval = {
      path: lock,
      run: () => {
        other = tryFileLock(lock, { breakStale: true });
      },
    };

    const attempt = tryFileLock(lock, { breakStale: true });

    expect(other, "the other breaker waits its turn").toMatchObject({
      holder: dead,
    });
    expect("release" in attempt, "taken").toBe(true);
    if ("release" in attempt) {
      attempt.release();
    }
    expect(await readdir(directory), "released").toEqual([]);
  });

  it("takes a lock released between its attempt and the read of its holder", async () => {
    await writeFile(lock, String(process.pid));
    faults.beforeRead = {
      nth: 1,
      path: lock,
      run: () => rmSync(lock),
    };

    expect(tryFileLock(lock), "taken").toHaveProperty("release");
    expect(await readFile(lock, "utf8"), "held here").toBe(lockContents());
  });

  it("leaves a lock alone that changed hands before its breaker's turn came", async () => {
    await writeFile(lock, String(exitedPid()));
    const other = process.ppid;
    faults.beforeRead = {
      nth: 2,
      path: lock,
      run: () => writeFileSync(lock, String(other)),
    };

    expect(
      tryFileLock(lock, { breakStale: true }),
      "held by the other"
    ).toMatchObject({
      holder: other,
    });
    expect(await readFile(lock, "utf8"), "untouched").toBe(String(other));
  });
});

it("writes the bytes into a temporary that already has the requested mode", async () => {
  const modes: number[] = [];
  faults.afterWrite = (file) => {
    const stats =
      typeof file === "number" ? fstatSync(file) : statSync(String(file));
    modes.push(stats.mode % 0o1_0000);
  };
  const path = join(directory, "token");
  const umask = process.umask(0o000);
  try {
    writeFileAtomicSync(path, "secret", { mode: 0o600 });
  } finally {
    process.umask(umask);
    faults.afterWrite = undefined;
  }

  expect(modes, "while writing").toEqual([0o600]);
  expect((await stat(path)).mode % 0o1_0000, "after").toBe(0o600);
  expect(await readdir(directory), "no temporary").toEqual(["token"]);
});

describe("a process whose start cannot be read", () => {
  it("is not taken for gone while it lives", async () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    try {
      const pid = child.pid ?? 0;
      const started = nodeStartedAt(pid);
      expect(typeof started, "read").toBe("string");
      faults.unread.add(pid);
      expect(nodeStartedAt(pid), "unread").toBeUndefined();
      expect(isGone({ pid, started: started ?? null }), "not gone").toBe(false);
    } finally {
      const exited = new Promise((done) => child.once("exit", done));
      child.kill("SIGKILL");
      await exited;
    }
  });

  it("is taken for gone once its pid answers no signal", async () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore" });
    const pid = child.pid ?? 0;
    const started = nodeStartedAt(pid);
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    faults.unread.add(pid);
    expect(isGone({ pid, started: started ?? null }), "gone").toBe(true);
  });
});
