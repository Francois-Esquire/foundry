import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireFileLock,
  FileLockTimeoutError,
  holdsLock,
  lockContents,
  lockHolder,
  lockOwner,
  tryFileLock,
  withFileLock,
} from "@foundry/lib/node/file-lock";
import { thisProcess } from "@foundry/lib/node/process-identity";
import { anotherStart } from "@foundry/lib/testing";
import { afterEach, beforeEach, expect, it } from "vitest";
import { exitedPid, lockedBy } from "./helpers/locks";

let directory: string;
let lock: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "lib-file-lock-"));
  lock = join(directory, "state.lock");
});

afterEach(async () => {
  await rm(directory, { force: true, recursive: true });
});

const old = () => new Date(Date.now() - 60_000);

it("guards a state directory: taken, waited for, refused, released, and taken again", async () => {
  const release = await acquireFileLock(lock);
  expect(await readFile(lock, "utf8"), "pid alone").toBe(lockContents());
  expect(Number(lockContents()), "this pid").toBe(process.pid);
  expect((await stat(lock)).mode % 0o1000, "private").toBe(0o600);
  expect(
    JSON.parse(await readFile(`${lock}.owner`, "utf8")),
    "start beside it"
  ).toMatchObject({ pid: process.pid, started: thisProcess().started });
  expect(
    [lockHolder(lock), lockOwner(lock), holdsLock(lock)],
    "held here"
  ).toEqual([process.pid, thisProcess(), true]);
  expect(tryFileLock(lock, { breakStale: true }), "one try, held").toEqual({
    holder: process.pid,
    owner: thisProcess(),
  });
  await expect(
    acquireFileLock(lock, { breakStale: true, waitMs: 20 }),
    "a live holder is never broken"
  ).rejects.toMatchObject({
    holder: process.pid,
    message: `${lock} is locked by process ${String(process.pid)}`,
    path: lock,
  });

  const order: string[] = [];
  const waiting = withFileLock(
    lock,
    () => {
      order.push("second");
      return Promise.resolve("done");
    },
    { retryMs: 1 }
  );
  order.push("first released");
  await release();
  expect(await waiting, "waiter ran").toBe("done");
  expect(order, "in turn").toEqual(["first released", "second"]);
  expect(await readdir(directory), "released").toEqual([]);
  expect([lockHolder(lock), holdsLock(lock)], "free").toEqual([
    undefined,
    false,
  ]);

  await release();
  const again = tryFileLock(lock);
  expect("release" in again, "taken again").toBe(true);
  await release();
  expect(lockHolder(lock), "a spent release frees nothing").toBe(process.pid);
  await writeFile(lock, "999999999");
  if ("release" in again) {
    again.release();
  }
  expect(await readFile(lock, "utf8"), "never another's lock").toBe(
    "999999999"
  );
  await rm(lock);

  await expect(
    withFileLock(lock, () => Promise.reject(new Error("boom"))),
    "failed operation"
  ).rejects.toThrow("boom");
  expect(await readdir(directory), "released after failure").toEqual([]);
});

it("breaks a stale lock only when asked, and only one whose holder is proved gone", async () => {
  const cases: [string, () => Promise<void>, boolean][] = [
    ["a dead holder", () => writeFile(lock, String(exitedPid())), true],
    [
      "an earlier process with this pid",
      () => lockedBy(lock, { pid: process.pid, started: anotherStart() }),
      true,
    ],
    [
      "a lock left empty for over 30s",
      async () => {
        await writeFile(lock, "");
        await utimes(lock, old(), old());
      },
      true,
    ],
    ["a lock its creator is still writing", () => writeFile(lock, ""), false],
    [
      "a live holder with no recorded start",
      () => writeFile(lock, String(process.pid)),
      false,
    ],
    ["a lock naming no holder", () => writeFile(lock, "not a pid"), false],
    [
      "a lock it cannot read",
      async () => {
        await mkdir(lock);
        await utimes(lock, old(), old());
      },
      false,
    ],
    [
      "a lock whose breaker's turn file was left abandoned for over 30s",
      async () => {
        await writeFile(lock, String(exitedPid()));
        await writeFile(`${lock}.break`, "");
        await utimes(`${lock}.break`, old(), old());
      },
      true,
    ],
    [
      "a lock whose breaker died holding .break",
      async () => {
        await writeFile(lock, String(exitedPid()));
        await writeFile(`${lock}.break`, String(exitedPid()));
      },
      true,
    ],
    [
      "a lock whose live breaker paused over 30s holding .break",
      async () => {
        await writeFile(lock, String(exitedPid()));
        await writeFile(`${lock}.break`, String(process.pid));
        await utimes(`${lock}.break`, old(), old());
      },
      false,
    ],
    [
      "a lock whose breaker's turn file was left",
      async () => {
        await writeFile(lock, String(exitedPid()));
        await writeFile(`${lock}.break`, "");
      },
      false,
    ],
  ];

  for (const [what, leave, broken] of cases) {
    await rm(directory, { force: true, recursive: true });
    await mkdir(directory);
    await leave();
    const left = await readFile(lock, "utf8").catch(() => "(directory)");
    const unasked = tryFileLock(lock);
    expect({ taken: "release" in unasked, what }, "not asked").toEqual({
      taken: false,
      what,
    });
    const asked = tryFileLock(lock, { breakStale: true });
    expect({ taken: "release" in asked, what }, "asked").toEqual({
      taken: broken,
      what,
    });
    if ("release" in asked) {
      expect(lockHolder(lock), what).toBe(process.pid);
      asked.release();
    } else {
      expect(
        await readFile(lock, "utf8").catch(() => "(directory)"),
        what
      ).toBe(left);
      await expect(
        acquireFileLock(lock, { breakStale: true, waitMs: 10 }),
        what
      ).rejects.toBeInstanceOf(FileLockTimeoutError);
    }
  }
  await rm(lock);
  await mkdir(lock);
  expect(
    tryFileLock(lock, { breakStale: true }),
    "what an unreadable lock reports"
  ).toEqual({ holder: undefined });
  await rm(lock, { recursive: true });
  await writeFile(lock, "");
  expect(tryFileLock(lock), "what an empty lock reports").toEqual({
    empty: true,
    holder: undefined,
  });
  expect(
    new FileLockTimeoutError(lock, undefined).message,
    "no holder named"
  ).toBe(`${lock} is locked`);
});

it("lets many waiters take a dead holder's lock in turn, one at a time", async () => {
  await writeFile(lock, String(exitedPid()));
  let holding = 0;
  let most = 0;

  await Promise.all(
    Array.from({ length: 12 }, () =>
      withFileLock(
        lock,
        async () => {
          holding += 1;
          most = Math.max(most, holding);
          await new Promise((done) => setTimeout(done, 1));
          holding -= 1;
        },
        { breakStale: true, retryMs: 1 }
      )
    )
  );

  expect(most, "one at a time").toBe(1);
  expect(await readdir(directory), "released").toEqual([]);
});

it("fails where no lock can be made", async () => {
  await expect(
    acquireFileLock(join(directory, "missing", "state.lock")),
    "no directory"
  ).rejects.toThrow(expect.objectContaining({ code: "ENOENT" }));
});
