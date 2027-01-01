import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { nodeStartedAt, thisProcess } from "@foundry/lib/node/process-identity";
import {
  execFileRecorded,
  notPrivate,
  recordChild,
  recordGroup,
  recordManagedProcess,
  recordPath,
  recordSpawned,
  SPAWN_OWNER_ENV,
  SPAWN_RECORD_ENV,
  setSpawnRecovery,
  spawnRecordEnvironment,
} from "@foundry/lib/node/spawn-record";
import { tempDirSync } from "@foundry/lib/testing";
import { afterEach, expect, it, vi } from "vitest";
import { pidWritten } from "./helpers/pid-file";
import { stopLeftover } from "./helpers/process-cleanup";

const leftovers: { pid: number; started: string }[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  setSpawnRecovery(true);
  for (const { pid, started } of leftovers.splice(0)) {
    stopLeftover(pid, started);
  }
});

const scratch = () => tempDirSync("spawn-record-");

function json(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8"));
}

function exited(child: ChildProcess): Promise<unknown> {
  return child.exitCode === null && child.signalCode === null
    ? new Promise((done) => child.once("exit", done))
    : Promise.resolve();
}

async function goneSoon(pid: number): Promise<boolean> {
  for (let i = 0; i < 200; i += 1) {
    if (nodeStartedAt(pid) === null) {
      return true;
    }
    await new Promise((done) => setTimeout(done, 20));
  }
  return false;
}

it("records what this process spawns, for the test run and for recovery, and forgets each child once it exits", async () => {
  const root = scratch();
  const all = join(scratch(), "all", "nested");
  const recovery = join(root, "processes");
  const env = { [SPAWN_RECORD_ENV]: all, FOUNDRY_ROOT: `${root}/` };
  const owner = thisProcess();

  recordSpawned(process.pid, true, { env });
  expect(json(recordPath(all, process.pid)), "test-run record").toEqual({
    group: true,
    pid: process.pid,
    started: owner.started,
  });
  expect(json(recordPath(recovery, process.pid)), "recovery record").toEqual({
    group: true,
    owner,
    pid: process.pid,
    started: owner.started,
  });
  expect(
    [
      notPrivate(all, "directory"),
      notPrivate(recordPath(all, process.pid), "file"),
    ],
    "private"
  ).toEqual([undefined, undefined]);

  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  recordChild(child, false, { env: { FOUNDRY_ROOT: root } });
  const path = recordPath(recovery, child.pid ?? 0);
  expect(json(path), "child recorded").toEqual({
    group: false,
    owner,
    pid: child.pid,
    started: nodeStartedAt(child.pid ?? 0),
  });
  child.kill("SIGKILL");
  await exited(child);
  expect(existsSync(path), "forgotten on exit").toBe(false);

  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await exited(gone);
  recordSpawned(gone.pid, false, { env });
  recordSpawned(undefined, false, { env });
  expect(
    readdirSync(recovery).sort(),
    "nothing for a child already gone or never started"
  ).toEqual([`${String(process.pid)}.json`]);

  vi.stubEnv(SPAWN_RECORD_ENV, all);
  vi.stubEnv(SPAWN_OWNER_ENV, "owner");
  vi.stubEnv("FOUNDRY_ROOT", root);
  const { stdout } = await execFileRecorded(
    process.execPath,
    [
      "-e",
      `console.log(process.pid, process.env.${SPAWN_OWNER_ENV}, process.env.FOUNDRY_ROOT)`,
    ],
    { env: { PATH: process.env.PATH ?? "" } }
  );
  const [pid, carried, carriedRoot] = stdout.trim().split(" ");
  expect([carried, carriedRoot], "recorder's variables carried").toEqual([
    "owner",
    root,
  ]);
  expect(readdirSync(all), "exec recorded").toContain(`${pid}.json`);
  await vi.waitFor(() =>
    expect(
      existsSync(recordPath(recovery, Number(pid))),
      "exec forgotten"
    ).toBe(false)
  );
  await expect(
    execFileRecorded(process.execPath, [
      "-e",
      "console.log('out'); process.exit(3)",
    ]),
    "failed exec"
  ).rejects.toMatchObject({ code: 3, stdout: "out\n" });

  expect(
    spawnRecordEnvironment({
      [SPAWN_OWNER_ENV]: "o",
      [SPAWN_RECORD_ENV]: "",
      FOUNDRY_ROOT: "/srv/foundry",
      PATH: "/bin",
    }),
    "filtered environment"
  ).toEqual({ [SPAWN_OWNER_ENV]: "o", FOUNDRY_ROOT: "/srv/foundry" });
});

it("records nothing for recovery when turned off, told not to, or under a test runner with no root", () => {
  const root = scratch();
  setSpawnRecovery(false);
  recordSpawned(process.pid, false, { env: { FOUNDRY_ROOT: root } });
  setSpawnRecovery(true);
  recordSpawned(process.pid, false, {
    env: { FOUNDRY_ROOT: root },
    recovery: false,
  });
  recordSpawned(process.pid, false, { env: { VITEST: "true" } });
  recordSpawned(process.pid, false, { env: {}, recovery: false });
  expect(readdirSync(root), "nothing recorded").toEqual([]);
});

it("records under the user's Foundry directory outside a test runner", async () => {
  vi.resetModules();
  const home = scratch();
  vi.stubEnv("HOME", home);
  const fresh = await import("@foundry/lib/node/spawn-record");
  fresh.recordSpawned(process.pid, false, { env: {} });
  expect(readdirSync(join(home, ".foundry", "processes")), "home").toEqual([
    `${String(process.pid)}.json`,
  ]);
});

it("refuses a shared directory, a file in its place, and a planted link, without throwing", () => {
  const shared = join(scratch(), "shared");
  mkdirSync(shared);
  chmodSync(shared, 0o755);
  const file = join(scratch(), "file");
  writeFileSync(file, "a file");
  vi.spyOn(process.stderr, "write").mockReturnValue(true);

  for (const dir of [shared, file]) {
    expect(
      () =>
        recordSpawned(process.pid, false, {
          env: { [SPAWN_RECORD_ENV]: dir },
          recovery: false,
        }),
      dir
    ).not.toThrow();
  }
  expect(
    [readdirSync(shared), readFileSync(file, "utf8")],
    "untouched"
  ).toEqual([[], "a file"]);
  expect(
    [
      notPrivate(shared, "directory"),
      notPrivate(file, "directory"),
      notPrivate(join(shared, "x"), "file"),
    ],
    "why not private"
  ).toEqual([
    `${shared} is open to group or others (mode 755)`,
    `${file} is not a directory`,
    expect.stringContaining(
      `${join(shared, "x")} cannot be read: Error: ENOENT`
    ),
  ]);

  const dir = scratch();
  const victim = join(scratch(), "victim");
  writeFileSync(victim, "untouched");
  const path = recordPath(dir, process.pid);
  symlinkSync(victim, path);
  symlinkSync(victim, `${path}.new`);
  expect(notPrivate(path, "file"), "a link").toBe(`${path} is a symbolic link`);
  recordSpawned(process.pid, false, {
    env: { [SPAWN_RECORD_ENV]: dir },
    recovery: false,
  });
  expect(readFileSync(victim, "utf8"), "victim").toBe("untouched");
  expect(
    [lstatSync(path).isFile(), json(path).pid],
    "record replaced the link"
  ).toEqual([true, process.pid]);
});

it("stops a recorded group when its call aborts or its leader exits, and forgets it once it is empty", async () => {
  for (const ending of ["abort", "exit"] as const) {
    const root = scratch();
    const control = new AbortController();
    const child = spawn(
      "/bin/sh",
      [
        "-c",
        `sleep 60 & echo $! > '${root}/pid'; ${ending === "abort" ? "wait" : "read _; exit 0"}`,
      ],
      { detached: true, stdio: ["pipe", "ignore", "ignore"] }
    );
    const stop = recordGroup(child, {
      env: { FOUNDRY_ROOT: root },
      signal: control.signal,
    });
    const sleep = await pidWritten(join(root, "pid"));
    const started = nodeStartedAt(sleep);
    if (typeof started === "string") {
      leftovers.push({ pid: sleep, started });
    }
    expect(readdirSync(join(root, "processes")), ending).toEqual([
      `${String(child.pid)}.json`,
    ]);
    if (ending === "abort") {
      control.abort();
    } else {
      child.stdin.end();
      await exited(child);
    }
    expect(await stop(), ending).toEqual({ emptied: true, saved: true });
    expect(await goneSoon(sleep), `${ending}: member gone`).toBe(true);
    expect(
      readdirSync(join(root, "processes")),
      `${ending}: forgotten`
    ).toEqual([]);
  }
  expect(
    await recordManagedProcess({
      exitCode: null,
      kill: () => true,
      off: () => undefined,
      once: () => undefined,
      pid: undefined,
      signalCode: null,
    } as never)(),
    "a managed process that never started"
  ).toEqual({ emptied: true, saved: true });

  const managedRoot = scratch();
  const managedAbort = new AbortController();
  const managedChild = spawn(
    "/bin/sh",
    ["-c", `sleep 60 & echo $! > '${managedRoot}/pid'; wait`],
    { detached: true, stdio: "ignore" }
  );
  const stopManaged = recordManagedProcess(managedChild, {
    env: { FOUNDRY_ROOT: managedRoot },
    signal: managedAbort.signal,
  });
  try {
    const managedSleep = await pidWritten(join(managedRoot, "pid"));
    const managedStarted = nodeStartedAt(managedSleep);
    if (typeof managedStarted === "string") {
      leftovers.push({ pid: managedSleep, started: managedStarted });
    }
    managedAbort.abort();
    expect(await goneSoon(managedSleep), "managed grandchild gone").toBe(true);
    expect(await stopManaged(), "managed process group emptied").toEqual({
      emptied: true,
      saved: true,
    });
  } finally {
    await stopManaged();
  }
});

it("honors FOUNDRY_PROCESSES_DIR for recovery records and carries it in spawnRecordEnvironment", () => {
  const root = scratch();
  const customProcesses = join(scratch(), "custom-processes");
  const env = {
    FOUNDRY_PROCESSES_DIR: customProcesses,
    FOUNDRY_ROOT: root,
  };

  recordSpawned(process.pid, true, { env });
  expect(
    existsSync(recordPath(customProcesses, process.pid)),
    "written under FOUNDRY_PROCESSES_DIR"
  ).toBe(true);
  expect(
    existsSync(recordPath(join(root, "processes"), process.pid)),
    "not written under default FOUNDRY_ROOT/processes"
  ).toBe(false);
  expect(
    spawnRecordEnvironment(env),
    "carries FOUNDRY_PROCESSES_DIR to child processes"
  ).toEqual(env);
});
