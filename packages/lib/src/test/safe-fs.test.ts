import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertSafeRelativePath,
  chmodContainedDirectory,
  compareHandlesByContent,
  ensureContainedDirectory,
  hashHandleSha256,
  isPathWithinRoot,
  openConfinedFileRead,
  openContainedFile,
  openContainedWriteFile,
  openRegularFileRead,
  readContainedDirectory,
  readContainedLink,
  readHandleBounded,
  readHandleRange,
  resolveCanonicalRoots,
  resolveConfinedPath,
  SafeFsError,
  writeContainedFile,
  writeHandleBytes,
} from "@foundry/lib/node/safe-fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

let directory: string;
let root: string;
let outside: string;

beforeEach(async () => {
  directory = await realpath(await mkdtemp(join(tmpdir(), "lib-safe-fs-")));
  root = join(directory, "root");
  outside = join(directory, "outside");
  await mkdir(root, { recursive: true });
  await mkdir(outside, { recursive: true });
});

afterEach(async () => {
  await rm(directory, { force: true, recursive: true });
});

async function collect(chunks: AsyncIterable<Uint8Array>): Promise<string> {
  const parts: Buffer[] = [];
  for await (const chunk of chunks) {
    parts.push(Buffer.from(chunk));
  }
  return Buffer.concat(parts).toString("utf8");
}

describe("path containment helpers", () => {
  it("checks root boundaries and normalizes safe relative paths", () => {
    expect(isPathWithinRoot(root, root), "root itself").toBe(true);
    expect(isPathWithinRoot(root, join(root, "a", "b")), "child").toBe(true);
    expect(isPathWithinRoot(root, outside), "sibling").toBe(false);
    expect(isPathWithinRoot(root, `${root}-other`), "prefix sibling").toBe(
      false
    );

    expect(assertSafeRelativePath("a/b/c.txt"), "posix").toBe("a/b/c.txt");
    expect(assertSafeRelativePath("a\\b\\"), "windows separator").toBe("a/b");

    for (const invalid of [
      "",
      "/",
      "\\",
      ".",
      "..",
      "a/../b",
      "a/./b",
      "a//b",
      "bad\0name",
    ]) {
      expect(
        () => assertSafeRelativePath(invalid),
        `rejects ${JSON.stringify(invalid)}`
      ).toThrow(SafeFsError);
    }
  });

  it("resolves canonical roots and confines candidate paths", async () => {
    const insideFile = join(root, "note.txt");
    const outsideFile = join(outside, "secret.txt");
    await writeFile(insideFile, "hello");
    await writeFile(outsideFile, "secret");
    await symlink(outsideFile, join(root, "escape.txt"));
    await symlink(insideFile, join(root, "alias.txt"));
    const loopA = join(directory, "loop-a");
    const loopB = join(directory, "loop-b");
    await symlink(loopB, loopA);
    await symlink(loopA, loopB);

    const roots = await resolveCanonicalRoots([
      root,
      join(directory, "missing"),
      loopA,
    ]);
    expect(roots, "existing canonical roots skip missing and ELOOP").toEqual([
      root,
    ]);
    expect(await resolveCanonicalRoots([]), "empty roots").toEqual([]);

    expect(
      await resolveConfinedPath(insideFile, [root, loopA]),
      "direct child unaffected by ELOOP sibling root"
    ).toBe(insideFile);
    expect(
      await resolveConfinedPath(loopA, [root]),
      "ELOOP candidate returns null"
    ).toBeNull();
    expect(
      await resolveConfinedPath(join(root, "alias.txt"), [root]),
      "in-root symlink"
    ).toBe(insideFile);
    expect(
      await resolveConfinedPath(join(root, "escape.txt"), [root]),
      "escaping symlink"
    ).toBeNull();
    expect(
      await resolveConfinedPath(outsideFile, [root]),
      "outside root"
    ).toBeNull();
    expect(
      await resolveConfinedPath("relative.txt", [root]),
      "relative path"
    ).toBeNull();
    expect(
      await resolveConfinedPath(insideFile, []),
      "no allowed roots"
    ).toBeNull();
  });
});

describe("regular and confined file reads", () => {
  it("opens regular files, enforces noFollow, and refuses directories and FIFOs", async () => {
    const file = join(root, "data.txt");
    await writeFile(file, "0123456789");
    const link = join(root, "data-link.txt");
    await symlink(file, link);

    const opened = await openRegularFileRead(file);
    try {
      expect(await collect(readHandleRange(opened.handle)), "full").toBe(
        "0123456789"
      );
      expect(
        await collect(
          readHandleRange(opened.handle, { chunkBytes: 2, end: 7, start: 2 })
        ),
        "range"
      ).toBe("23456");
      await expect(
        collect(
          readHandleRange(opened.handle, { end: 20, start: 0, strict: true })
        ),
        "strict past eof"
      ).rejects.toThrow("File source ended early");
    } finally {
      await opened.handle.close();
    }

    await expect(
      openRegularFileRead(link, { noFollow: true }),
      "rejects symlink with noFollow"
    ).rejects.toMatchObject({ code: "not_regular_file" });

    await expect(
      openRegularFileRead(root),
      "rejects directory"
    ).rejects.toMatchObject({ code: "not_regular_file" });

    if (process.platform !== "win32") {
      const fifo = join(root, "pipe.fifo");
      execFileSync("mkfifo", [fifo]);
      await expect(
        openRegularFileRead(fifo),
        "rejects readerless FIFO without hanging"
      ).rejects.toMatchObject({ code: "not_regular_file" });
    }
  });

  it("opens confined files and rejects paths escaping allowed roots", async () => {
    const insideFile = join(root, "ok.txt");
    const outsideFile = join(outside, "nope.txt");
    await writeFile(insideFile, "allowed");
    await writeFile(outsideFile, "blocked");
    await symlink(outsideFile, join(root, "link.txt"));

    const opened = await openConfinedFileRead(insideFile, [root]);
    try {
      expect(opened.canonical, "canonical").toBe(insideFile);
      expect(await collect(readHandleRange(opened.handle)), "contents").toBe(
        "allowed"
      );
    } finally {
      await opened.handle.close();
    }

    await expect(
      openConfinedFileRead(outsideFile, [root]),
      "outside"
    ).rejects.toMatchObject({ code: "outside_root" });
    await expect(
      openConfinedFileRead(join(root, "link.txt"), [root]),
      "symlink escape"
    ).rejects.toMatchObject({ code: "outside_root" });
  });
});

describe("contained directory, file, and link operations", () => {
  it("creates, writes, reads, chmods, lists, and reads links within a root", async () => {
    const nested = await ensureContainedDirectory(root, "a/b");
    expect(nested, "created nested directory").toBe(join(root, "a", "b"));

    await chmodContainedDirectory(root, "a/b", 0o750);
    if (process.platform !== "win32") {
      expect((await stat(nested)).mode % 0o1000, "chmod applied").toBe(0o750);
    }

    const payload = new TextEncoder().encode("hello contained world");
    await writeContainedFile(root, "a/b/file.txt", payload);
    expect(
      await readFile(join(root, "a", "b", "file.txt"), "utf8"),
      "written"
    ).toBe("hello contained world");

    const writeHandle = await openContainedWriteFile(root, "a/b/file.txt");
    try {
      await writeHandleBytes(
        writeHandle,
        new TextEncoder().encode("replaced"),
        "a/b/file.txt"
      );
    } finally {
      await writeHandle.close();
    }

    const readHandle = await openContainedFile(root, "a/b/file.txt");
    try {
      const bytes = await readHandleBounded(readHandle, { maxBytes: 64 });
      expect(Buffer.from(bytes).toString("utf8"), "bounded read").toBe(
        "replaced"
      );
    } finally {
      await readHandle.close();
    }

    await symlink("../target", join(root, "a", "b", "rel-link"));
    expect(await readContainedLink(root, "a/b/rel-link"), "link target").toBe(
      "../target"
    );

    const entries = await readContainedDirectory(root, nested);
    expect(
      entries.map((entry) => entry.name).sort(),
      "directory entries"
    ).toEqual(["file.txt", "rel-link"]);
  });

  it("refuses symlink traversal and symlink writes inside a contained root", async () => {
    const outsideTarget = join(outside, "target.txt");
    await writeFile(outsideTarget, "original");
    await symlink(outside, join(root, "escaped-dir"));
    await symlink(outsideTarget, join(root, "escaped-file.txt"));

    await expect(
      openContainedFile(root, "escaped-dir/target.txt"),
      "read through symlink dir"
    ).rejects.toMatchObject({ code: "not_directory" });
    await expect(
      openContainedFile(root, "escaped-file.txt"),
      "read symlink leaf"
    ).rejects.toMatchObject({ code: "not_regular_file" });
    await expect(
      writeContainedFile(root, "escaped-file.txt", new Uint8Array([1])),
      "write symlink leaf"
    ).rejects.toMatchObject({ code: "not_regular_file" });
    await expect(
      ensureContainedDirectory(root, "escaped-dir/sub"),
      "mkdir through symlink dir"
    ).rejects.toMatchObject({ code: "not_directory" });
    await expect(
      readContainedDirectory(root, join(root, "escaped-dir")),
      "readdir symlink"
    ).rejects.toMatchObject({ code: "not_directory" });
    await expect(
      readContainedLink(root, "escaped-dir/target.txt"),
      "readlink through symlink dir"
    ).rejects.toMatchObject({ code: "not_directory" });

    expect(
      await readFile(outsideTarget, "utf8"),
      "outside target untouched"
    ).toBe("original");

    if (process.platform !== "win32") {
      await chmod(outside, 0o755);
    }
  });
});

describe("bounded reads, comparisons, and hashing", () => {
  it("enforces size limits and cancellation while reading, comparing, and hashing handles", async () => {
    const fileA = join(root, "a.bin");
    const fileB = join(root, "b.bin");
    const fileC = join(root, "c.bin");
    const data = Buffer.from("foundry safe-fs payload ".repeat(500));
    await writeFile(fileA, data);
    await writeFile(fileB, data);
    await writeFile(fileC, Buffer.concat([data, Buffer.from("!")]));

    const expectedDigest = createHash("sha256").update(data).digest("hex");

    const openA = await openRegularFileRead(fileA);
    const openB = await openRegularFileRead(fileB);
    const openC = await openRegularFileRead(fileC);
    try {
      await expect(
        readHandleBounded(openA.handle, { maxBytes: 16 }),
        "exceeds size limit"
      ).rejects.toMatchObject({
        bytes: data.byteLength,
        code: "size_limit",
        limit: 16,
      });

      expect(
        await compareHandlesByContent(openA.handle, openB.handle),
        "identical contents"
      ).toBe(true);

      const secondA = await openRegularFileRead(fileA);
      try {
        expect(
          await compareHandlesByContent(secondA.handle, openC.handle),
          "different contents"
        ).toBe(false);
      } finally {
        await secondA.handle.close();
      }

      const hashed = await hashHandleSha256(openA.handle, { chunkBytes: 1024 });
      expect(hashed, "sha256 digest and byte count").toEqual({
        bytes: data.byteLength,
        digest: expectedDigest,
      });

      const controller = new AbortController();
      controller.abort(new Error("stop"));
      await expect(
        readHandleBounded(openA.handle, { signal: controller.signal }),
        "aborted read"
      ).rejects.toMatchObject({ code: "aborted" });
      await expect(
        hashHandleSha256(openA.handle, { signal: controller.signal }),
        "aborted hash"
      ).rejects.toMatchObject({ code: "aborted" });
    } finally {
      await Promise.all([
        openA.handle.close(),
        openB.handle.close(),
        openC.handle.close(),
      ]);
    }
  });
});
