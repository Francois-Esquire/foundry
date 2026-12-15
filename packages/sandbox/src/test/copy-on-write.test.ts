import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stageCopyOnWrite } from "@foundry/sandbox/node";
import { describe, expect, it, onTestFinished } from "vitest";

const decode = (bytes: Uint8Array | undefined): string =>
  new TextDecoder().decode(bytes);

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(dir, { force: true, recursive: true }));
  return dir;
}

describe("copy-on-write staging", () => {
  it("stages a real copy-on-write clone, tracks added, modified, and deleted entries without touching the host, reads and extracts changes within limits, and disposes cleanly", async () => {
    const root = await makeTempDir("sandbox-cow-sweep-");
    const source = join(root, "source");
    const stagingRoot = join(root, "staging");
    const outsideSecret = join(root, "outside-secret.txt");
    await writeFile(outsideSecret, "do-not-read");

    await mkdir(join(source, "src/nested"), { recursive: true });
    await writeFile(join(source, "README.md"), "original readme\n");
    await writeFile(join(source, "obsolete.txt"), "remove me");
    await writeFile(join(source, "src/same-size.txt"), "alpha");
    await writeFile(
      join(source, "src/nested/keep.bin"),
      new Uint8Array([1, 2, 3, 4])
    );
    await chmod(join(source, "src/same-size.txt"), 0o644);
    const fixedTimeSec = 1_700_000_000;
    await utimes(join(source, "src/same-size.txt"), fixedTimeSec, fixedTimeSec);
    await symlink("README.md", join(source, "link.txt"));

    const staged = await stageCopyOnWrite(source, { stagingRoot });
    onTestFinished(() => staged.dispose());

    if (process.platform !== "win32") {
      const containerStat = await lstat(dirname(staged.path));
      // biome-ignore lint/suspicious/noBitwiseOperators: POSIX mode mask verifies private 0o700 permissions.
      expect(containerStat.mode & 0o777, "stage container dir is 0o700").toBe(
        0o700
      );
    }

    if (process.platform === "darwin") {
      expect(staged.strategy, "macOS APFS clonefile strategy").toBe(
        "clonefile"
      );
    } else {
      expect(["reflink", "copy"], "portable CoW strategy").toContain(
        staged.strategy
      );
    }

    const initialDiff = await staged.diff();
    expect(
      {
        added: initialDiff.added,
        deleted: initialDiff.deleted,
        modified: initialDiff.modified,
      },
      "clean clone has no diff"
    ).toEqual({ added: [], deleted: [], modified: [] });

    const originalSameSizeStat = await lstat(
      join(staged.path, "src/same-size.txt"),
      { bigint: true }
    );
    await writeFile(join(staged.path, "README.md"), "updated readme content\n");
    await writeFile(join(staged.path, "src/same-size.txt"), "omega");
    await utimes(
      join(staged.path, "src/same-size.txt"),
      fixedTimeSec,
      fixedTimeSec
    );
    const restoredSameSizeStat = await lstat(
      join(staged.path, "src/same-size.txt"),
      { bigint: true }
    );
    expect(
      restoredSameSizeStat.mtimeNs,
      "same-size edit keeps exact mtimeNs before diff"
    ).toBe(originalSameSizeStat.mtimeNs);
    await writeFile(join(staged.path, "src/new.ts"), "export const n = 1;\n");
    await unlink(join(staged.path, "obsolete.txt"));
    await unlink(join(staged.path, "link.txt"));
    await symlink("src/same-size.txt", join(staged.path, "link.txt"));
    await symlink("src/new.ts", join(staged.path, "new-link.txt"));

    await writeFile(
      join(source, "src/nested/keep.bin"),
      new Uint8Array([9, 9, 9, 9])
    );
    await writeFile(join(source, "host-only-edit.txt"), "host change");

    expect(
      await readFile(join(source, "README.md"), "utf8"),
      "host README untouched"
    ).toBe("original readme\n");
    expect(
      await readFile(join(source, "src/same-size.txt"), "utf8"),
      "host same-size file untouched"
    ).toBe("alpha");
    expect(
      await readFile(join(source, "obsolete.txt"), "utf8"),
      "host deleted file still exists"
    ).toBe("remove me");
    expect(
      await readlink(join(source, "link.txt")),
      "host symlink target untouched"
    ).toBe("README.md");
    await expect(
      lstat(join(source, "src/new.ts")),
      "host does not receive staged additions"
    ).rejects.toThrow();

    const fullDiff = await staged.diff();
    expect(fullDiff.added, "added files and symlinks").toEqual([
      "new-link.txt",
      "src/new.ts",
    ]);
    expect(
      fullDiff.modified,
      "modified files (including same-size and symlink)"
    ).toEqual(["README.md", "link.txt", "src/same-size.txt"]);
    expect(fullDiff.deleted, "deleted files").toEqual(["obsolete.txt"]);

    const srcOnly = await staged.diff({ include: ["src"] });
    expect(
      {
        added: srcOnly.added,
        deleted: srcOnly.deleted,
        modified: srcOnly.modified,
      },
      "include filter scopes to subtree"
    ).toEqual({
      added: ["src/new.ts"],
      deleted: [],
      modified: ["src/same-size.txt"],
    });

    const filteredDiff = await staged.diff({
      exclude: ["*.md", "src/new.ts", "link.txt"],
    });
    expect(
      {
        added: filteredDiff.added,
        deleted: filteredDiff.deleted,
        modified: filteredDiff.modified,
      },
      "exclude filter omits matching paths"
    ).toEqual({
      added: ["new-link.txt"],
      deleted: ["obsolete.txt"],
      modified: ["src/same-size.txt"],
    });

    expect(
      decode(await fullDiff.read("src/same-size.txt")),
      "diff.read returns updated bytes"
    ).toBe("omega");

    for (const badPath of [
      "../outside-secret.txt",
      "src/../../outside-secret.txt",
      "/etc/hosts",
      "",
      "src",
      "link.txt",
    ]) {
      await expect(
        fullDiff.read(badPath),
        `diff.read rejects ${JSON.stringify(badPath)}`
      ).rejects.toMatchObject({ code: "invalid_contract" });
    }

    await symlink(root, join(staged.path, "escape-dir"));
    const withSymlinkDirDiff = await staged.diff();
    expect(
      withSymlinkDirDiff.added,
      "diff records symlinked directory as symlink without enumerating outside target"
    ).toEqual(["escape-dir", "new-link.txt", "src/new.ts"]);
    await expect(
      fullDiff.read("escape-dir/outside-secret.txt"),
      "diff.read rejects symlinked parent escaping root"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    await unlink(join(staged.path, "escape-dir"));

    const extracted = await fullDiff.extract();
    expect(
      Object.keys(extracted).sort(),
      "extract returns only added and modified regular files"
    ).toEqual(["README.md", "src/new.ts", "src/same-size.txt"]);
    expect(decode(extracted["README.md"]), "extracted modified content").toBe(
      "updated readme content\n"
    );
    expect(
      decode(extracted["src/same-size.txt"]),
      "extracted same-size edit"
    ).toBe("omega");
    expect(decode(extracted["src/new.ts"]), "extracted added content").toBe(
      "export const n = 1;\n"
    );

    await expect(
      fullDiff.extract({ maxFiles: 2 }),
      "extract enforces maxFiles"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    await expect(
      fullDiff.extract({ maxBytes: 10 }),
      "extract enforces maxBytes"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    await staged.dispose();
    await staged.dispose();
    await expect(
      stat(staged.path),
      "staged directory removed after dispose"
    ).rejects.toThrow();

    await expect(
      staged.diff(),
      "diff rejected after dispose"
    ).rejects.toMatchObject({ code: "invalid_transition" });
    await expect(
      fullDiff.read("src/same-size.txt"),
      "read rejected after dispose"
    ).rejects.toMatchObject({ code: "invalid_transition" });
    await expect(
      fullDiff.extract(),
      "extract rejected after dispose"
    ).rejects.toMatchObject({ code: "invalid_transition" });
  });

  it("skips excluded directories and globs during staging and keeps them out of diffs", async () => {
    const root = await makeTempDir("sandbox-cow-exclude-");
    const source = join(root, "source");
    const stagingRoot = join(root, "staging");

    await mkdir(join(source, "node_modules/pkg"), { recursive: true });
    await mkdir(join(source, "src/generated/deep"), { recursive: true });
    await writeFile(
      join(source, "node_modules/pkg/index.js"),
      "module.exports = 1;"
    );
    await writeFile(join(source, "scratch.tmp"), "temp");
    await writeFile(
      join(source, "src/generated/deep/out.ts"),
      "export const g = 1;"
    );
    await writeFile(join(source, "src/keep.ts"), "export const keep = true;\n");
    await symlink("keep.ts", join(source, "src/link.ts"));

    const staged = await stageCopyOnWrite(source, {
      exclude: ["node_modules", "*.tmp", "src/generated"],
      stagingRoot,
    });
    onTestFinished(() => staged.dispose());

    await expect(
      lstat(join(staged.path, "node_modules")),
      "node_modules skipped"
    ).rejects.toThrow();
    await expect(
      lstat(join(staged.path, "scratch.tmp")),
      "glob *.tmp skipped"
    ).rejects.toThrow();
    await expect(
      lstat(join(staged.path, "src/generated")),
      "path pattern src/generated skipped"
    ).rejects.toThrow();
    expect(
      await readFile(join(staged.path, "src/keep.ts"), "utf8"),
      "non-excluded file copied"
    ).toBe("export const keep = true;\n");
    expect(
      await readlink(join(staged.path, "src/link.ts")),
      "non-excluded symlink preserved"
    ).toBe("keep.ts");

    const clean = await staged.diff();
    expect(
      { added: clean.added, deleted: clean.deleted, modified: clean.modified },
      "staging excludes are honored by diff"
    ).toEqual({ added: [], deleted: [], modified: [] });

    await writeFile(
      join(staged.path, "src/keep.ts"),
      "export const keep = false;\n"
    );
    await writeFile(join(staged.path, "ephemeral.tmp"), "ignore me");

    const after = await staged.diff();
    expect(
      { added: after.added, deleted: after.deleted, modified: after.modified },
      "only non-excluded edits appear in diff"
    ).toEqual({
      added: [],
      deleted: [],
      modified: ["src/keep.ts"],
    });
  });

  it("refuses stagingRoot inside source, non-directory sources, and aborted signals", async () => {
    const root = await makeTempDir("sandbox-cow-validation-");
    const source = join(root, "source");
    const regularFile = join(root, "not-a-dir.txt");
    await mkdir(source, { recursive: true });
    await writeFile(join(source, "file.txt"), "ok");
    await writeFile(regularFile, "plain file");

    await expect(
      stageCopyOnWrite(source, { stagingRoot: source }),
      "stagingRoot equal to source"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    const nestedInside = join(source, "nested/stage");
    await expect(
      stageCopyOnWrite(source, { stagingRoot: nestedInside }),
      "stagingRoot nested inside source"
    ).rejects.toMatchObject({ code: "invalid_contract" });
    await expect(
      lstat(join(source, "nested")),
      "rejected nested stagingRoot does not mutate source"
    ).rejects.toThrow();

    const dotDotPrefixedInside = join(source, "..stage");
    await expect(
      stageCopyOnWrite(source, { stagingRoot: dotDotPrefixedInside }),
      "stagingRoot starting with '..' inside source is still rejected"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    if (process.platform !== "win32") {
      const worldWritableRoot = join(root, "world-writable-staging");
      await mkdir(worldWritableRoot, { recursive: true });
      await chmod(worldWritableRoot, 0o777);
      await expect(
        stageCopyOnWrite(source, { stagingRoot: worldWritableRoot }),
        "world-writable non-sticky stagingRoot is rejected"
      ).rejects.toMatchObject({ code: "invalid_contract" });
    }

    await expect(
      stageCopyOnWrite(regularFile),
      "non-directory source rejected"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      stageCopyOnWrite(source, { signal: aborted.signal }),
      "aborted stageCopyOnWrite"
    ).rejects.toMatchObject({ code: "cancelled" });

    const staged = await stageCopyOnWrite(source, {
      stagingRoot: join(root, "staging"),
    });
    onTestFinished(() => staged.dispose());

    await expect(
      staged.diff({ signal: aborted.signal }),
      "aborted diff"
    ).rejects.toMatchObject({ code: "cancelled" });

    const diff = await staged.diff();
    await expect(
      diff.extract({ signal: aborted.signal }),
      "aborted extract"
    ).rejects.toMatchObject({ code: "cancelled" });
  });

  it("respects root and nested .gitignore rules by default and allows opting out", async () => {
    const root = await makeTempDir("cow-gitignore-");
    const source = join(root, "repo");
    await mkdir(join(source, ".worktrees", "wt-1"), { recursive: true });
    await mkdir(join(source, "target"), { recursive: true });
    await mkdir(join(source, "src", "gen"), { recursive: true });
    await writeFile(join(source, ".gitignore"), ".worktrees/\n/target\n");
    await writeFile(join(source, "src", ".gitignore"), "gen/\n");
    await writeFile(join(source, "src", "index.ts"), "export const ok = 1;\n");
    await writeFile(join(source, ".worktrees", "wt-1", "huge.txt"), "skip\n");
    await writeFile(join(source, "target", "artifact.bin"), "skip\n");
    await writeFile(join(source, "src", "gen", "out.ts"), "skip\n");

    const staged = await stageCopyOnWrite(source, {
      stagingRoot: join(root, "staging-default"),
    });
    onTestFinished(() => staged.dispose());

    expect(await readFile(join(staged.path, "src", "index.ts"), "utf8")).toBe(
      "export const ok = 1;\n"
    );
    await expect(stat(join(staged.path, ".worktrees"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(stat(join(staged.path, "target"))).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(stat(join(staged.path, "src", "gen"))).rejects.toMatchObject({
      code: "ENOENT",
    });

    const unfiltered = await stageCopyOnWrite(source, {
      respectGitignore: false,
      stagingRoot: join(root, "staging-all"),
    });
    onTestFinished(() => unfiltered.dispose());
    expect(
      await readFile(
        join(unfiltered.path, ".worktrees", "wt-1", "huge.txt"),
        "utf8"
      )
    ).toBe("skip\n");
  });

  it("hardens .gitignore reading, preserves .git under exclude+gitignore, applies gitignore in diff, and rejects group-writable stagingRoot", async () => {
    const root = await makeTempDir("cow-isolation-");
    const outsideSecret = join(root, "outside-secret.txt");
    await writeFile(outsideSecret, "secret-pattern\n");

    const symlinkRepo = join(root, "symlink-gitignore-repo");
    await mkdir(symlinkRepo, { recursive: true });
    await symlink(outsideSecret, join(symlinkRepo, ".gitignore"));
    await expect(
      stageCopyOnWrite(symlinkRepo, { stagingRoot: join(root, "stg-sym") }),
      "symlinked .gitignore is rejected"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    const repo = join(root, "repo");
    await mkdir(join(repo, ".git", "info"), { recursive: true });
    await mkdir(join(repo, ".git", "logs"), { recursive: true });
    await mkdir(join(repo, ".git", "objects", "pack"), { recursive: true });
    await mkdir(join(repo, "target"), { recursive: true });
    await writeFile(join(repo, ".gitignore"), "*.log\npack*\ntarget/\n");
    await writeFile(join(repo, ".git", "info", "exclude"), "*.local\n");
    await writeFile(join(repo, ".git", "logs", "HEAD.log"), "git-log-data\n");
    await writeFile(
      join(repo, ".git", "objects", "pack", "pack-abc.idx"),
      "pack-data\n"
    );
    await writeFile(join(repo, "app.ts"), "export const a = 1;\n");
    await writeFile(join(repo, "notes.local"), "ignored by info/exclude\n");
    await writeFile(join(repo, "scratch.tmp"), "excluded\n");

    const staged = await stageCopyOnWrite(repo, {
      exclude: ["*.tmp"],
      stagingRoot: join(root, "stg-git"),
    });
    onTestFinished(() => staged.dispose());

    expect(
      await readFile(join(staged.path, ".git", "logs", "HEAD.log"), "utf8"),
      ".git/logs preserved even when exclude + .gitignore are both active"
    ).toBe("git-log-data\n");
    expect(
      await readFile(
        join(staged.path, ".git", "objects", "pack", "pack-abc.idx"),
        "utf8"
      ),
      ".git/objects/pack preserved even when .gitignore matches pack*"
    ).toBe("pack-data\n");
    await expect(
      lstat(join(staged.path, "notes.local")),
      ".git/info/exclude honored during staging"
    ).rejects.toThrow();

    await mkdir(join(staged.path, "target"), { recursive: true });
    await writeFile(join(staged.path, "target", "build.bin"), "ignored-out");
    await writeFile(join(staged.path, "later.local"), "ignored-local");
    await writeFile(join(staged.path, "app.ts"), "export const a = 2;\n");

    const diff = await staged.diff();
    expect(
      { added: diff.added, deleted: diff.deleted, modified: diff.modified },
      "diff applies staged .gitignore and .git/info/exclude rules"
    ).toEqual({
      added: [],
      deleted: [],
      modified: ["app.ts"],
    });

    if (process.platform !== "win32") {
      const groupWritable = join(root, "group-writable");
      await mkdir(groupWritable, { recursive: true });
      await chmod(groupWritable, 0o770);
      await expect(
        stageCopyOnWrite(repo, { stagingRoot: groupWritable }),
        "group-writable stagingRoot rejected"
      ).rejects.toMatchObject({ code: "invalid_contract" });
    }

    await Promise.all([staged.dispose(), staged.dispose()]);
    await expect(
      lstat(staged.path),
      "concurrent dispose completes removal"
    ).rejects.toThrow();

    const worktreeRepo = join(root, "linked-worktree");
    await mkdir(worktreeRepo, { recursive: true });
    await writeFile(
      join(worktreeRepo, ".git"),
      "gitdir: /tmp/main/.git/worktrees/feature\n"
    );
    await writeFile(join(worktreeRepo, ".gitignore"), "*.ignored\n");
    await writeFile(join(worktreeRepo, "keep.txt"), "kept\n");
    await writeFile(join(worktreeRepo, "skip.ignored"), "ignored\n");
    const outsideTarget = join(root, "outside-secret.txt");
    await writeFile(outsideTarget, "host-secret");
    await symlink(outsideTarget, join(worktreeRepo, "escape-link"));
    if (process.platform !== "win32") {
      await writeFile(join(worktreeRepo, "readonly.txt"), "immutable");
      await chmod(join(worktreeRepo, "readonly.txt"), 0o444);
    }

    const worktreeStaged = await stageCopyOnWrite(worktreeRepo, {
      stagingRoot: join(root, "stg-worktree"),
    });
    onTestFinished(async () => {
      if (process.platform !== "win32") {
        await chmod(join(worktreeRepo, "readonly.txt"), 0o644).catch(
          () => undefined
        );
        await chmod(join(worktreeStaged.path, "readonly.txt"), 0o644).catch(
          () => undefined
        );
      }
      await worktreeStaged.dispose();
    });
    expect(
      await readFile(join(worktreeStaged.path, ".git"), "utf8"),
      "linked worktree .git pointer file is staged without throwing"
    ).toBe("gitdir: /tmp/main/.git/worktrees/feature\n");
    expect(
      (await lstat(join(worktreeStaged.path, "escape-link"))).isSymbolicLink(),
      "filtered staging preserves symlinks verbatim instead of copying target bytes"
    ).toBe(true);
    expect(
      await readlink(join(worktreeStaged.path, "escape-link")),
      "filtered staging keeps original symlink target"
    ).toBe(outsideTarget);
    await expect(
      lstat(join(worktreeStaged.path, "skip.ignored")),
      "linked worktree .gitignore honored"
    ).rejects.toThrow();

    const symlinkGitRepo = join(root, "symlink-git-repo");
    await mkdir(symlinkGitRepo, { recursive: true });
    await symlink(outsideTarget, join(symlinkGitRepo, ".git"));
    await expect(
      stageCopyOnWrite(symlinkGitRepo, {
        stagingRoot: join(root, "stg-sym-git"),
      }),
      "symlinked .git is still rejected"
    ).rejects.toMatchObject({ code: "invalid_contract" });

    const nestedIgnoreRepo = join(root, "nested-nm-ignore");
    await mkdir(join(nestedIgnoreRepo, "node_modules", "pkg"), {
      recursive: true,
    });
    await writeFile(
      join(nestedIgnoreRepo, "node_modules", "pkg", ".gitignore"),
      "*.cache\n"
    );
    await writeFile(
      join(nestedIgnoreRepo, "node_modules", "pkg", "drop.cache"),
      "ignored"
    );
    await writeFile(
      join(nestedIgnoreRepo, "node_modules", "pkg", "index.js"),
      "export {};\n"
    );
    const nestedStaged = await stageCopyOnWrite(nestedIgnoreRepo, {
      stagingRoot: join(root, "stg-nm-ignore"),
    });
    onTestFinished(() => nestedStaged.dispose());
    await expect(
      lstat(join(nestedStaged.path, "node_modules", "pkg", "drop.cache")),
      "nested .gitignore inside node_modules is discovered and applied"
    ).rejects.toThrow();
    expect(
      await readFile(
        join(nestedStaged.path, "node_modules", "pkg", "index.js"),
        "utf8"
      ),
      "non-ignored file inside node_modules is kept"
    ).toBe("export {};\n");
  });
});
