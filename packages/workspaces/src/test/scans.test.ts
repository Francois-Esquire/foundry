import { execFile } from "node:child_process";
import {
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { scanDirectory } from "@foundry/workspaces";
import {
  nodeFileSystem,
  workspaces as nodeWorkspaces,
} from "@foundry/workspaces/node";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { describe, expect, it } from "vitest";
import { fileAt } from "./helpers/catalog";
import { makeRoot, type Tree } from "./helpers/disk";
import { runGit } from "./helpers/git";
import { filePaths, hosted, idAt, one as single } from "./helpers/host";

describe("directory scans", () => {
  it("follows ignore rules, catalogs special entries unopened and never reads through links", async () => {
    const outside = await makeRoot({ "secret.md": "secret\n" });
    const root = await makeRoot({
      ".DS_Store": "x",
      ".foundry/state.json": "{}",
      ".gitignore": "*.log\n/top-only.md\n",
      "a.log": "ignored",
      "keep/.gitignore": "!important.log\n*.tmp\n",
      "keep/important.log": "kept",
      "keep/top-only.md": "kept below the root",
      "keep/x.tmp": "ignored",
      "sibling/y.tmp": "not ignored here",
      "top-only.md": "ignored at the root",
    });
    await symlink(join(outside, "secret.md"), join(root, "file-link"));
    await symlink(outside, join(root, "dir-link"));
    await runGit(root, "init", "-q");
    await new Promise<void>((resolve, reject) => {
      execFile("mkfifo", [join(root, "pipe")], (error) =>
        error ? reject(error) : resolve()
      );
    });
    const server = createServer();
    await new Promise<void>((resolve) => {
      server.listen(join(root, "sock"), resolve);
    });
    try {
      const hub = nodeWorkspaces();
      const workspace = await hub.load({ path: root });
      const entries = await workspace.entries();
      expect(
        entries.map((entry) => `${entry.type} ${entry.path}`),
        "catalog"
      ).toEqual([
        "file .gitignore",
        "symlink dir-link",
        "symlink file-link",
        "directory keep",
        "file keep/.gitignore",
        "file keep/important.log",
        "file keep/top-only.md",
        "pipe pipe",
        "directory sibling",
        "file sibling/y.tmp",
        "socket sock",
      ]);
      for (const path of ["file-link", "pipe"]) {
        const entry = entries.find((candidate) => candidate.path === path);
        expect(entry && (await workspace.read(entry.id)), path).toMatchObject({
          kind: "stale",
        });
      }

      const kept = fileAt(entries, "keep/important.log");
      await rm(join(root, "keep/important.log"));
      await symlink(
        join(outside, "secret.md"),
        join(root, "keep/important.log")
      );
      expect(
        await workspace.read(kept.id),
        "a file swapped for a link"
      ).toEqual({
        kind: "unreadable",
        reason: "Refusing to follow a symlink at keep/important.log",
      });
      expect(
        await workspace.save({
          expectedDigest: kept.digest,
          fileId: kept.id,
          text: "x",
        }),
        "save through a swapped link"
      ).toMatchObject({ kind: "stale" });
      const topOnly = fileAt(entries, "keep/top-only.md");
      await rename(join(root, "keep"), join(outside, "keep"));
      await symlink(join(outside, "keep"), join(root, "keep"));
      expect(
        await workspace.read(topOnly.id),
        "a parent swapped for a link"
      ).toMatchObject({ kind: "unreadable" });
      expect(
        await readFile(join(outside, "secret.md"), "utf8"),
        "outside untouched"
      ).toBe("secret\n");
      await hub.closeAll();
    } finally {
      await new Promise((resolve) => {
        server.close(resolve);
      });
    }
  });

  it("scopes nested ignore rules to their own directory, anchors, negations and the baseline set", async () => {
    const scanned = async (tree: Tree) =>
      (await scanDirectory(nodeFileSystem, await makeRoot(tree))).map(
        (facts) => facts.path
      );

    expect(
      await scanned({
        ".DS_Store": "junk",
        ".git/HEAD": "ref",
        "node_modules/left-pad/index.js": "1",
        "README.md": "hi",
      }),
      "baseline"
    ).toEqual(["README.md"]);
    expect(
      await scanned({
        ".gitignore": "*.log\n",
        "pkg/.gitignore": "!keep.log\n",
        "pkg/keep.log": "wanted",
        "pkg/other.log": "noise",
        "root.log": "noise",
      }),
      "nested negation"
    ).toEqual([".gitignore", "pkg", "pkg/.gitignore", "pkg/keep.log"]);
    expect(
      await scanned({
        "pkg/.gitignore": "/local.json\n",
        "pkg/local.json": "{}",
        "pkg/sub/local.json": "{}",
      }),
      "leading slash anchors to the declaring directory"
    ).toEqual(["pkg", "pkg/.gitignore", "pkg/sub", "pkg/sub/local.json"]);
    expect(
      await scanned({
        "left/.gitignore": "secret.txt\n",
        "left/secret.txt": "x",
        "right/secret.txt": "x",
      }),
      "no leak into a sibling"
    ).toEqual(["left", "left/.gitignore", "right", "right/secret.txt"]);
  });
});

describe("identity across a refresh", () => {
  it("keeps the id and birth of a File through a move only one story explains", async () => {
    const { root, workspace, files } = await hosted({
      "src/notes.md": "unique content",
    });
    await mkdir(join(root, "docs"));
    await rename(join(root, "src/notes.md"), join(root, "docs/notes.txt"));

    const view = await workspace.refresh();
    const moved = single(view.entries.filter((entry) => entry.type === "file"));

    expect(moved).toMatchObject({
      createdAt: single(files).createdAt,
      id: single(files).id,
      mime: "text/plain",
      name: "notes.txt",
      path: "docs/notes.txt",
    });
  });

  it("gives new ids when two Files sharing one fingerprint both move", async () => {
    const { root, workspace, files } = await hosted({
      "a.md": "identical",
      "b.md": "identical",
    });
    await mkdir(join(root, "moved"));
    await rename(join(root, "a.md"), join(root, "moved/a.md"));
    await rename(join(root, "b.md"), join(root, "moved/b.md"));

    const view = await workspace.refresh();

    expect(filePaths(view.entries)).toEqual(["moved/a.md", "moved/b.md"]);
    for (const entry of view.entries) {
      expect(files.map((file) => file.id)).not.toContain(entry.id);
    }
  });

  it("treats a copy, a one-to-many and a many-to-one group as arrivals, not moves", async () => {
    const copied = await hosted({ "a.md": "shared bytes" });
    await writeFile(join(copied.root, "copy.md"), "shared bytes");
    const afterCopy = (await copied.workspace.refresh()).entries;
    expect(idAt(afterCopy, "a.md"), "copy keeps the original").toBe(
      idAt(copied.before, "a.md")
    );
    expect(idAt(afterCopy, "copy.md"), "copy is new").not.toBe(
      idAt(copied.before, "a.md")
    );

    const split = await hosted({ "single.md": "same" });
    await rm(join(split.root, "single.md"));
    await writeFile(join(split.root, "x.md"), "same");
    await writeFile(join(split.root, "y.md"), "same");
    const afterSplit = (await split.workspace.refresh()).entries;
    expect(
      afterSplit.map((entry) => entry.id),
      "one-to-many"
    ).not.toContain(idAt(split.before, "single.md"));

    const merged = await hosted({ "a.md": "same", "b.md": "same" });
    await rm(join(merged.root, "a.md"));
    await rm(join(merged.root, "b.md"));
    await writeFile(join(merged.root, "x.md"), "same");
    const afterMerge = (await merged.workspace.refresh()).entries;
    expect(
      [idAt(merged.before, "a.md"), idAt(merged.before, "b.md")],
      "many-to-one"
    ).not.toContain(idAt(afterMerge, "x.md"));
  });

  it("never hands an empty File's identity to another empty File", async () => {
    const { root, workspace, before } = await hosted({ ".gitkeep": "" });
    await rm(join(root, ".gitkeep"));
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/index.ts"), "");

    const view = await workspace.refresh();

    expect(filePaths(view.entries)).toEqual(["src/index.ts"]);
    expect(idAt(view.entries, "src/index.ts")).not.toBe(
      idAt(before, ".gitkeep")
    );
  });

  it("loses identity when a File is moved and edited in one observation", async () => {
    const { root, workspace, before } = await hosted({
      "src/notes.md": "before",
    });
    await rm(join(root, "src/notes.md"));
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs/notes.md"), "after edit");

    const view = await workspace.refresh();

    expect(idAt(view.entries, "docs/notes.md")).not.toBe(
      idAt(before, "src/notes.md")
    );
  });

  it("lets the path decide when another File's bytes land on it", async () => {
    const { root, workspace, before } = await hosted({
      "a.md": "aaaaa",
      "b.md": "bbbb",
    });
    await writeFile(join(root, "a.md"), "bbbb");
    await rm(join(root, "b.md"));

    const view = await workspace.refresh();

    expect(view.entries).toEqual([
      expect.objectContaining({ bytes: 4, id: idAt(before, "a.md") }),
    ]);
  });

  it("keeps an entry's id while its type changes at the same path", async () => {
    const { root, workspace, before } = await hosted({ entry: "file" });
    const id = idAt(before, "entry");

    await rm(join(root, "entry"));
    await mkdir(join(root, "entry"));
    expect((await workspace.refresh()).entries, "directory").toEqual([
      expect.objectContaining({ id, type: "directory" }),
    ]);

    await rm(join(root, "entry"), { recursive: true });
    await symlink("../missing", join(root, "entry"));
    expect((await workspace.refresh()).entries, "symlink").toEqual([
      expect.objectContaining({ id, target: "../missing", type: "symlink" }),
    ]);

    await rm(join(root, "entry"));
    await writeFile(join(root, "entry"), "file again");
    const [entry] = (await workspace.refresh()).entries;
    expect(entry, "file").toMatchObject({ id, type: "file" });
    expect(entry, "no symlink target carried over").not.toHaveProperty(
      "target"
    );
  });

  it("never matches a move across Workspace ownership", async () => {
    const store = new MemoryWorkspaceStore();
    const left = await hosted({ "twin.md": "identical bytes" }, { store });
    const right = await hosted({ "other.md": "unrelated" }, { store });
    await rm(join(left.root, "twin.md"));
    await writeFile(join(right.root, "twin.md"), "identical bytes");

    const view = await right.workspace.refresh();

    expect(view.entries.map((entry) => entry.id)).not.toContain(
      idAt(left.before, "twin.md")
    );
  });

  it("deletes rows a nested ignore rule added later excludes", async () => {
    const { root, workspace } = await hosted({
      "pkg/keep.ts": "1",
      "pkg/local.json": "{}",
    });
    await writeFile(join(root, "pkg/.gitignore"), "local.json\n");

    expect(filePaths((await workspace.refresh()).entries)).toEqual([
      "pkg/.gitignore",
      "pkg/keep.ts",
    ]);
  });
});
