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
import {
  hasErrorCode,
  isMissingPath,
  readJsonFile,
  syncDirectory,
  syncDirectorySync,
  writeFileAtomic,
  writeFileAtomicSync,
} from "@foundry/lib/node/atomic-file";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

interface WriteOptions {
  readonly createDirectory?: boolean;
  readonly fsync?: boolean;
  readonly mode?: number;
}

const writers: readonly (readonly [
  string,
  (
    path: string,
    contents: string | Uint8Array,
    options?: WriteOptions
  ) => Promise<void>,
])[] = [
  [
    "writeFileAtomic",
    (path, contents, options) => writeFileAtomic(path, contents, options),
  ],
  [
    "writeFileAtomicSync",
    async (path, contents, options) => {
      await Promise.resolve();
      writeFileAtomicSync(path, contents, options);
    },
  ],
];

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "lib-atomic-file-"));
});

afterEach(async () => {
  await rm(directory, { force: true, recursive: true });
});

const permissions = async (path: string) => (await stat(path)).mode % 0o1_0000;

async function withUmask(
  mask: number,
  work: () => Promise<void>
): Promise<void> {
  const previous = process.umask(mask);
  try {
    await work();
  } finally {
    process.umask(previous);
  }
}

describe.each(writers)("a state file kept with %s", (_, write) => {
  it("is created, replaced, flushed, and read back with exact modes and no temporary left", async () => {
    const state = join(directory, "nested", "state.json");

    await write(state, JSON.stringify({ version: 1 }), {
      createDirectory: true,
    });
    expect(await readJsonFile(state), "created").toEqual({ version: 1 });
    await write(state, JSON.stringify({ version: 2 }), {
      fsync: true,
      mode: 0o600,
    });
    expect(await readJsonFile(state), "replaced").toEqual({ version: 2 });
    expect(await permissions(state), "private").toBe(0o600);
    await withUmask(0o277, () => write(state, "{}", { mode: 0o640 }));
    expect(await permissions(state), "mode despite umask").toBe(0o640);
    await write(state, new TextEncoder().encode('{"bytes":true}'));
    expect(await readJsonFile(state), "bytes").toEqual({ bytes: true });

    const script = join(directory, "tool.sh");
    await withUmask(0o077, () =>
      write(script, "#!/bin/sh\n", { mode: 0o4755 })
    );
    expect(await permissions(script), "set-user-ID kept").toBe(0o4755);
    const sealed = join(directory, "sealed");
    await write(sealed, "sealed", { fsync: true, mode: 0o400 });
    expect(
      [await readFile(sealed, "utf8"), await permissions(sealed)],
      "read-only"
    ).toEqual(["sealed", 0o400]);

    expect(await readdir(join(directory, "nested")), "no temporaries").toEqual([
      "state.json",
    ]);
    expect((await readdir(directory)).sort(), "beside").toEqual([
      "nested",
      "sealed",
      "tool.sh",
    ]);

    await write(state, "{damaged");
    await expect(readJsonFile(state), "damaged").rejects.toBeInstanceOf(
      SyntaxError
    );
    expect(
      await readJsonFile(join(directory, "missing.json")),
      "absent"
    ).toBeUndefined();
  });

  it("leaves the target and no temporary behind when the rename fails", async () => {
    const blocked = join(directory, "blocked");
    await write(join(blocked, "inner"), "x", { createDirectory: true });

    await expect(
      write(blocked, "lost"),
      "rename onto a directory"
    ).rejects.toThrow();
    await expect(
      write(join(directory, "none", "x"), "lost"),
      "missing directory"
    ).rejects.toThrow();
    expect(await readdir(directory), "directory").toEqual(["blocked"]);
    expect(await readdir(blocked), "target").toEqual(["inner"]);
  });
});

it("makes a private directory for a journal, and syncs only what can be synced", async () => {
  const journal = join(directory, "private", "journal.json");
  await writeFileAtomic(journal, "[]", { directoryMode: 0o700, fsync: true });
  expect(await permissions(join(directory, "private")), "directory mode").toBe(
    0o700
  );

  expect(
    () => syncDirectorySync(join(directory, "private")),
    "sync"
  ).not.toThrow();
  await expect(syncDirectory(directory), "async sync").resolves.toBeUndefined();
  expect(
    () => syncDirectorySync(join(directory, "missing")),
    "sync missing"
  ).toThrow(expect.objectContaining({ code: "ENOENT" }));
  await expect(
    syncDirectory(join(directory, "missing")),
    "async sync missing"
  ).rejects.toThrow(expect.objectContaining({ code: "ENOENT" }));
  await expect(
    readJsonFile(directory),
    "a directory is not absent"
  ).rejects.toThrow(expect.objectContaining({ code: "EISDIR" }));
});

it("tells a missing path from other failures by its system error code", async () => {
  const failure = (path: string) =>
    readFile(path).catch((error: unknown) => error);
  const file = join(directory, "file");
  await writeFile(file, "");
  const missing = await failure(join(directory, "missing"));
  const underFile = await failure(join(file, "child"));
  const aDirectory = await failure(directory);

  expect(
    [hasErrorCode(missing, "ENOENT"), hasErrorCode(missing, "EEXIST")],
    "by code"
  ).toEqual([true, false]);
  expect(
    [
      hasErrorCode(new Error("ENOENT"), "ENOENT"),
      hasErrorCode({ code: "ENOENT" }, "ENOENT"),
    ],
    "not system errors"
  ).toEqual([false, false]);
  expect(
    [missing, underFile, aDirectory, new Error("ENOENT")].map(isMissingPath),
    "missing"
  ).toEqual([true, true, false, false]);
});
