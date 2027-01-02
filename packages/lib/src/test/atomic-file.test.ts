import {
  chmodSync,
  lstatSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
  ensureOwnedDirectory,
  ensurePrivateDirectory,
  hasErrorCode,
  isMissingPath,
  lstatOrNull,
  readJsonFile,
  realpathOrNull,
  statOrNull,
  syncDirectory,
  syncDirectorySync,
  writeFileAtomic,
  writeFileAtomicSync,
  writePrivateFileAtomic,
} from "@foundry/lib/node/atomic-file";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

it("enforces POSIX ownership, mode, and symlink safety in ensureOwnedDirectory, ensurePrivateDirectory, and writePrivateFileAtomic", async () => {
  const modeOf = (path: string) => lstatSync(path).mode % 0o1000;
  const nested = join(directory, "deep", "owned");
  ensureOwnedDirectory(nested, { recursive: true });
  expect(modeOf(nested), "created owned dir mode").toBe(0o700);

  chmodSync(nested, 0o750);
  ensureOwnedDirectory(nested);
  expect(
    modeOf(nested),
    "existing 0o750 preserved by ensureOwnedDirectory"
  ).toBe(0o750);
  ensurePrivateDirectory(nested);
  expect(modeOf(nested), "tightened to 0o700 by ensurePrivateDirectory").toBe(
    0o700
  );

  const groupWritable = join(directory, "gw");
  mkdirSync(groupWritable);
  chmodSync(groupWritable, 0o770);
  expect(
    () => ensureOwnedDirectory(groupWritable),
    "rejects group-writable directory"
  ).toThrow("group- or world-writable");
  expect(modeOf(groupWritable), "rejected directory mode untouched").toBe(
    0o770
  );

  const linkDir = join(directory, "link-dir");
  symlinkSync(nested, linkDir);
  expect(
    () => ensurePrivateDirectory(linkDir),
    "rejects symlink directory"
  ).toThrow("unsafe directory");
  expect(
    () => writePrivateFileAtomic(linkDir, "secret.json", "x"),
    "rejects symlink parent directory"
  ).toThrow("unsafe directory");
  const notDir = join(directory, "not-a-dir");
  writeFileSync(notDir, "file");
  expect(
    () => writePrivateFileAtomic(notDir, "secret.json", "x"),
    "rejects non-directory parent"
  ).toThrow("unsafe directory");
  expect(
    () => writePrivateFileAtomic(groupWritable, "secret.json", "x"),
    "rejects group-writable parent directory"
  ).toThrow("group- or world-writable");

  writePrivateFileAtomic(nested, "secret.json", '{"v":1}\n');
  expect(
    [
      await readFile(join(nested, "secret.json"), "utf8"),
      modeOf(join(nested, "secret.json")),
    ],
    "created private file"
  ).toEqual(['{"v":1}\n', 0o600]);
  writePrivateFileAtomic(nested, "secret.json", '{"v":2}\n');
  expect(await readFile(join(nested, "secret.json"), "utf8"), "replaced").toBe(
    '{"v":2}\n'
  );
  expect(await readdir(nested), "no temp files left").toEqual(["secret.json"]);

  const outside = join(directory, "outside.txt");
  writeFileSync(outside, "keep");
  symlinkSync(outside, join(nested, "link.json"));
  mkdirSync(join(nested, "subdir"));
  expect(
    () => writePrivateFileAtomic(nested, "link.json", "overwrite"),
    "rejects symlink target"
  ).toThrow("unsafe file");
  expect(
    () => writePrivateFileAtomic(nested, "subdir", "overwrite"),
    "rejects directory target"
  ).toThrow("unsafe file");
  expect(await readFile(outside, "utf8"), "symlink target untouched").toBe(
    "keep"
  );

  for (const badName of ["", ".", "..", "a/b", "a\\b", "bad\0name"]) {
    expect(
      () => writePrivateFileAtomic(nested, badName, "x"),
      `rejects invalid fileName "${badName}"`
    ).toThrow("Invalid private file name");
  }
  expect(
    (await readdir(nested)).filter((name) => name.endsWith(".tmp")),
    "no temp files left after errors"
  ).toEqual([]);

  const platform = vi
    .spyOn(process, "platform", "get")
    .mockReturnValue("win32");
  try {
    expect(
      () => ensureOwnedDirectory(groupWritable),
      "skips POSIX mode-bit rejection on win32"
    ).not.toThrow();
    expect(
      () => writePrivateFileAtomic(groupWritable, "win.json", '{"win":true}\n'),
      "writes private file on win32 without POSIX mode failure"
    ).not.toThrow();
  } finally {
    platform.mockRestore();
  }
});

it("streams AsyncIterable chunks atomically and cleans up or preserves temporaryPath on failure", async () => {
  const target = join(directory, "streamed.txt");
  const customTemp = join(directory, "custom.tmp");
  async function* chunks() {
    yield new TextEncoder().encode("hello ");
    yield new TextEncoder().encode("streamed ");
    yield new TextEncoder().encode("world");
  }
  await writeFileAtomic(target, chunks(), {
    fsync: true,
    mode: 0o600,
    temporaryPath: customTemp,
  });
  expect(await readFile(target, "utf8"), "streamed contents").toBe(
    "hello streamed world"
  );
  expect(await permissions(target), "streamed mode").toBe(0o600);
  expect(await readdir(directory), "custom temp cleaned up").toEqual([
    "streamed.txt",
  ]);

  const existingTemp = join(directory, "occupied.tmp");
  await writeFile(existingTemp, "keep-me");
  await expect(
    writeFileAtomic(join(directory, "other.txt"), "new", {
      temporaryPath: existingTemp,
    }),
    "rejects occupied temporaryPath"
  ).rejects.toThrow(expect.objectContaining({ code: "EEXIST" }));
  expect(
    await readFile(existingTemp, "utf8"),
    "pre-existing temporaryPath preserved"
  ).toBe("keep-me");

  async function* failingChunks() {
    yield new TextEncoder().encode("partial");
    const error = Object.assign(new Error("stream eexist"), { code: "EEXIST" });
    throw error;
  }
  await expect(
    writeFileAtomic(target, failingChunks()),
    "propagates stream failure"
  ).rejects.toThrow("stream eexist");
  expect(await readFile(target, "utf8"), "target unchanged after failure").toBe(
    "hello streamed world"
  );
  expect(
    (await readdir(directory)).filter((name) => name.endsWith(".tmp")),
    "no temp left after stream failure even when stream throws EEXIST"
  ).toEqual(["occupied.tmp"]);
});

it("returns null for missing paths in statOrNull, lstatOrNull, and realpathOrNull", async () => {
  const file = join(directory, "present.txt");
  await writeFile(file, "ok");
  const broken = join(directory, "broken-link");
  symlinkSync(join(directory, "nowhere"), broken);

  expect((await statOrNull(file))?.isFile(), "existing file stat").toBe(true);
  expect(
    await statOrNull(join(directory, "missing")),
    "missing stat"
  ).toBeNull();
  expect(
    await statOrNull(join(file, "child")),
    "ENOTDIR stat returns null"
  ).toBeNull();

  expect(
    (await lstatOrNull(broken))?.isSymbolicLink(),
    "broken link lstat"
  ).toBe(true);
  expect(await statOrNull(broken), "broken link stat returns null").toBeNull();
  expect(
    await lstatOrNull(join(directory, "missing")),
    "missing lstat"
  ).toBeNull();

  expect(await realpathOrNull(file), "existing realpath").toBeTruthy();
  expect(await realpathOrNull(broken), "broken link realpath").toBeNull();
  expect(
    await realpathOrNull(join(directory, "missing")),
    "missing realpath"
  ).toBeNull();
});
