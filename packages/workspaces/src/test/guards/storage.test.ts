import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  StorageApplicationError,
  StorageConflictError,
} from "@foundry/core/storage";
import { sha256Hex } from "@foundry/lib/digest";
import {
  InvalidWorkspaceInputError,
  directory as portableDirectory,
  type SaveFileResult,
  type WorkspaceFileSystem,
  WorkspacePersistenceError,
  WorkspaceSourceUnavailableError,
  Workspaces,
} from "@foundry/workspaces";
import {
  nodeFileSystem,
  workspaces as nodeWorkspaces,
} from "@foundry/workspaces/node";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { describe, expect, it } from "vitest";
import { fileAt, paths } from "../helpers/catalog";
import { makeRoot, tempDirectory, writeTree } from "../helpers/disk";
import {
  createConfinedMemoryFs,
  delegate,
  digestOf,
  failingRead,
  fsError,
  host,
  hosted,
  one,
} from "../helpers/host";
import { fileEntry, registration, seed } from "../helpers/records";

describe("a failing or vanished source", () => {
  it("keeps the prior catalog exactly when a scan fails partway", async () => {
    const { root, store, workspace, before } = await hosted({
      "a.md": "first",
      "b.md": "second",
    });
    await writeFile(join(root, "c.md"), "third");
    const failing = host({ filesystem: failingRead("b.md", "EIO"), store });

    const view = await (await failing.open(workspace.id)).refresh();

    expect(view.source).toEqual({
      kind: "scan-failed",
      reason: "Could not read b.md",
    });
    expect(view.entries).toEqual(before);
    expect(await workspace.entries()).toEqual(before);
  });

  it("reports an unavailable root beside the catalog it still knows, naming no path", async () => {
    const { root, workspace, before } = await hosted({ "README.md": "hi" });
    await rm(root, { recursive: true });

    const view = await workspace.refresh();

    expect(view.source).toMatchObject({ kind: "unavailable" });
    expect(view.entries).toEqual(before);
    expect(JSON.stringify(view)).not.toContain(root);
  });

  it("names a refused root or file unreadable, a replaced root unavailable, and any other break a scan failure", async () => {
    const { root, store, workspace } = await hosted({
      "a.md": "one",
      "b.md": "two",
    });
    const refusingRoot: WorkspaceFileSystem = {
      ...nodeFileSystem,
      lstat: (path) =>
        path === root
          ? Promise.reject(fsError("EACCES"))
          : nodeFileSystem.lstat(path),
    };
    const sourceOver = async (filesystem: WorkspaceFileSystem) =>
      (await (await host({ filesystem, store }).open(workspace.id)).refresh())
        .source.kind;

    expect(await sourceOver(refusingRoot), "root lstat EACCES").toBe(
      "unreadable"
    );
    expect(await sourceOver(failingRead("b.md", "EACCES")), "file EACCES").toBe(
      "unreadable"
    );
    expect(await sourceOver(failingRead("b.md", "EIO")), "file EIO").toBe(
      "scan-failed"
    );

    await rm(root, { recursive: true });
    await writeFile(root, "not a directory");
    expect(await sourceOver(nodeFileSystem), "root became a file").toBe(
      "unavailable"
    );
  });

  it("creates nothing when the first scan fails or a directory cannot be listed", async () => {
    const root = await makeRoot({
      "keep.md": "kept",
      "later.md": "bye",
      "locked/inside.md": "hidden",
    });
    const store = new MemoryWorkspaceStore();
    const unlisted: WorkspaceFileSystem = {
      ...nodeFileSystem,
      readDirectory: (path) =>
        path.endsWith("locked")
          ? Promise.reject(fsError("EACCES"))
          : nodeFileSystem.readDirectory(path),
    };

    await expect(
      host({ filesystem: failingRead("later.md", "EIO"), store }).load({
        path: root,
      }),
      "failed read"
    ).rejects.toBeInstanceOf(WorkspaceSourceUnavailableError);
    await expect(
      host({ filesystem: unlisted, store }).load({ path: root }),
      "unlisted directory"
    ).rejects.toBeInstanceOf(WorkspaceSourceUnavailableError);
    expect((await store.listWorkspaces()).items).toEqual([]);
  });

  it("reports a broken source from a re-add the way a first add does, keeping the rows", async () => {
    const { root, store, workspace, before } = await hosted({
      "README.md": "hi",
    });

    await expect(
      host({ filesystem: failingRead("README.md", "EIO"), store }).load({
        path: root,
      })
    ).rejects.toBeInstanceOf(WorkspaceSourceUnavailableError);
    expect(await store.listEntries(workspace.id)).toEqual(before);
  });

  it("raises a persistence error and keeps the catalog when the catalog refuses the commit", async () => {
    const { root, store, workspace, before } = await hosted({
      "README.md": "first",
    });
    await writeFile(join(root, "second.md"), "more");
    const phantom = fileEntry(workspace.id, { path: "second.md" });
    let reads = 0;
    const racing = delegate(store, {
      listEntries: async (workspaceId) => {
        const rows = await store.listEntries(workspaceId);
        reads += 1;
        return reads === 2 ? [...rows, phantom] : rows;
      },
    });

    const failure = await (await host({ store: racing }).open(workspace.id))
      .refresh()
      .then(
        () => null,
        (error: unknown) => error as Error
      );

    expect(failure).toBeInstanceOf(WorkspacePersistenceError);
    expect(failure?.message).toBe(
      `Could not reconcile Workspace ${workspace.id}`
    );
    expect(String(failure?.cause)).toContain("Duplicate storage path");
    expect(await store.listEntries(workspace.id)).toEqual(before);
  });

  it("serves the stored catalog without reaching for the source at all", async () => {
    const { store, workspace, before } = await hosted({
      "README.md": "first",
      "src/app.ts": "1",
    });
    const reached: string[] = [];
    const refuse = (operation: string) => (path: string) => {
      reached.push(`${operation} ${path}`);
      return Promise.reject(new Error("the source must not be touched"));
    };
    const offline = host({
      filesystem: {
        lstat: refuse("lstat"),
        readDirectory: refuse("readDirectory"),
        readFile: refuse("readFile"),
        readLink: refuse("readLink"),
        realpath: refuse("realpath"),
        replaceFile: refuse("replaceFile"),
        separator: nodeFileSystem.separator,
      },
      store,
    });

    const reopened = await offline.open(workspace.id);

    expect(await reopened.entries()).toEqual(before);
    expect(await reopened.summary()).toEqual(await workspace.summary());
    expect((await offline.list()).items.map((item) => item.id)).toEqual([
      workspace.id,
    ]);
    expect(reached).toEqual([]);
  });

  it("keeps the catalog of a source that goes away, reports the source and still removes the Workspace", async () => {
    const root = await makeRoot({ "a.md": "a\n", "dir/b.md": "b\n" });
    const hub = nodeWorkspaces();
    const workspace = await hub.load({ path: root });
    const files = await workspace.files();
    const a = fileAt(files, "a.md");

    await rm(join(root, "dir"), { recursive: true });
    await writeTree(root, { dir: "now a file" });
    expect(
      await workspace.read(fileAt(files, "dir/b.md").id),
      "read under a parent that became a file"
    ).toMatchObject({ kind: "stale" });
    await rm(root, { recursive: true });

    const view = await workspace.refresh();
    expect(view.source, "refresh").toEqual({
      kind: "unavailable",
      reason: "The Workspace source directory could not be resolved",
    });
    expect(paths(view.entries), "prior catalog kept").toEqual([
      "a.md",
      "dir",
      "dir/b.md",
    ]);
    expect(await workspace.read(a.id), "read").toEqual({
      kind: "unavailable",
      reason: "The Workspace source directory could not be resolved",
    });
    expect(
      await workspace.save({
        expectedDigest: a.digest,
        fileId: a.id,
        text: "x",
      }),
      "save"
    ).toMatchObject({ kind: "failed" });
    expect(
      await workspace.createFile({ path: "c.md", text: "x" }),
      "create"
    ).toMatchObject({ kind: "failed" });

    await mkdir(root);
    await expect(
      hub.load({ path: root }),
      "a re-add over an empty root reconciles it"
    ).resolves.toBe(workspace);
    expect(paths(await workspace.entries()), "emptied").toEqual([]);
    await rm(root, { recursive: true });
    await symlink(await tempDirectory("elsewhere"), root);
    expect(
      (await workspace.refresh()).source,
      "a root that resolves elsewhere"
    ).toEqual({
      kind: "unavailable",
      reason:
        "The Workspace source directory no longer resolves to its own root",
    });
    await rm(root);
    await writeFile(root, "a file now");
    expect(
      (await workspace.refresh()).source.kind,
      "a root replaced by a file"
    ).toBe("unavailable");
    await workspace.remove();
    expect((await hub.list()).items, "removed").toEqual([]);
  });
});

const DECOMPOSED = `cafe${String.fromCodePoint(0x03_01)}.md`;
const COMPOSED = DECOMPOSED.normalize("NFC");

describe("roots, symlinks and names", () => {
  it("resolves a symlinked spelling of a root to the Workspace already registered", async () => {
    const root = await makeRoot({ "README.md": "hi" });
    const alias = join(await tempDirectory("alias"), "alias");
    await symlink(root, alias, "dir");
    const workspaces = host();

    const first = await workspaces.load({ path: root });

    expect((await workspaces.load({ path: alias })).id).toBe(first.id);
    expect((await workspaces.list()).items).toHaveLength(1);
  });

  it("refuses a selected root that is a file or does not resolve, echoing no path", async () => {
    const root = await makeRoot({ "README.md": "hi" });
    const workspaces = host();

    for (const selected of [join(root, "README.md"), join(root, "absent")]) {
      const failure = await workspaces.load({ path: selected }).then(
        () => null,
        (error: unknown) => error as Error
      );
      expect(failure, selected).toBeInstanceOf(InvalidWorkspaceInputError);
      expect(failure?.message, selected).not.toContain(root);
    }
  });

  it("refuses to read through a symlink that replaced a File or its parent", async () => {
    const { root, workspace, files } = await hosted({
      "pkg/notes.md": "inside",
      "README.md": "first",
    });
    const outside = await makeRoot({
      "pkg/notes.md": "classified",
      "secret.txt": "classified",
    });
    const notes = files.find((file) => file.path === "pkg/notes.md");
    const readme = files.find((file) => file.path === "README.md");
    if (!(notes && readme)) {
      throw new Error("expected both Files");
    }

    await rm(join(root, "README.md"));
    await symlink(join(outside, "secret.txt"), join(root, "README.md"));
    await rm(join(root, "pkg"), { recursive: true });
    await symlink(join(outside, "pkg"), join(root, "pkg"), "dir");

    const final = await workspace.read(readme.id);
    const parent = await workspace.read(notes.id);
    expect(final.kind, "final component").toBe("unreadable");
    expect(parent.kind, "parent directory").toBe("unreadable");
    expect(JSON.stringify([final, parent])).not.toContain(outside);
  });

  it("refuses to save through a final symlink or an ancestor that escapes the root", async () => {
    const { root, workspace, files } = await hosted({
      "dir/inner.md": "inside",
      "linked.md": "original",
      "target.md": "safe",
    });
    const outside = await makeRoot({ "inner.md": "outside truth" });
    const linked = files.find((file) => file.path === "linked.md");
    const inner = files.find((file) => file.path === "dir/inner.md");
    if (!(linked && inner)) {
      throw new Error("expected both Files");
    }
    await unlink(join(root, "linked.md"));
    await symlink(join(root, "target.md"), join(root, "linked.md"));
    await rm(join(root, "dir"), { recursive: true });
    await symlink(outside, join(root, "dir"));

    expect(
      await workspace.save({
        expectedDigest: await digestOf("original"),
        fileId: linked.id,
        text: "through the link",
      }),
      "final symlink"
    ).toMatchObject({ kind: "stale" });
    expect(
      await workspace.save({
        expectedDigest: await digestOf("inside"),
        fileId: inner.id,
        text: "escape attempt",
      }),
      "escaping ancestor"
    ).toMatchObject({ kind: "failed" });
    expect(await readFile(join(root, "target.md"), "utf8")).toBe("safe");
    expect(await readFile(join(outside, "inner.md"), "utf8")).toBe(
      "outside truth"
    );
  });

  it("refuses to create under a missing parent, an escaping path or a symlinked parent, and never overwrites", async () => {
    const { root, workspace } = await hosted({ "existing.txt": "keep" });
    const outside = await makeRoot({});
    await symlink(outside, join(root, "link"));

    for (const path of [
      "missing/new.txt",
      "../outside.txt",
      "link/new.txt",
      "existing.txt",
    ]) {
      expect(
        await workspace.createFile({ path, text: "no" }),
        path
      ).toMatchObject({ kind: "failed" });
    }
    expect(await readdir(outside)).toEqual([]);
    expect(await readFile(join(root, "existing.txt"), "utf8")).toBe("keep");
  });

  it("catalogs a decomposed name composed and reads it back from the source", async () => {
    const { workspace, files } = await hosted({ [DECOMPOSED]: "beans" });
    const file = one(files);

    expect(file).toMatchObject({ name: COMPOSED, path: COMPOSED });
    expect(await workspace.read(file.id)).toMatchObject({
      digest: await digestOf("beans"),
      kind: "text",
      text: "beans",
    });
  });

  it("finds a stored composed path on a source that keeps names byte-for-byte", async () => {
    const root = `/byte-exact-${crypto.randomUUID()}`;
    const onDisk = join(root, DECOMPOSED);
    const store = new MemoryWorkspaceStore();
    const record = registration({ path: root });
    const file = fileEntry(record.id, { path: COMPOSED });
    await seed(store, record, [file]);
    const missing = () => Promise.reject(fsError("ENOENT"));
    const byteExact: WorkspaceFileSystem = {
      lstat: (path) => {
        if (path === root) {
          return Promise.resolve({ type: "directory" });
        }
        return path === onDisk ? Promise.resolve({ type: "file" }) : missing();
      },
      readDirectory: (path) =>
        path === root
          ? Promise.resolve([{ name: DECOMPOSED, type: "file" }])
          : missing(),
      readFile: (path) =>
        path === onDisk
          ? Promise.resolve(new TextEncoder().encode("beans"))
          : missing(),
      readLink: missing,
      realpath: (path) =>
        path === root || path === onDisk ? Promise.resolve(path) : missing(),
      replaceFile: () => Promise.reject(new Error("a read never writes")),
      separator: "/",
    };

    const workspace = await host({ filesystem: byteExact, store }).open(
      record.id
    );

    expect(await workspace.read(file.id)).toMatchObject({
      kind: "text",
      text: "beans",
    });
  });

  it("reads a stored path that opens directly without listing any directory", async () => {
    const { store, workspace, files } = await hosted({
      "docs/guide.md": "plain",
    });
    const listed: string[] = [];
    const watching: WorkspaceFileSystem = {
      ...nodeFileSystem,
      readDirectory(path) {
        listed.push(path);
        return nodeFileSystem.readDirectory(path);
      },
    };
    const reader = await host({ filesystem: watching, store }).open(
      workspace.id
    );

    expect(await reader.read(one(files).id)).toMatchObject({ kind: "text" });
    expect(listed).toEqual([]);
  });

  it("tells a vanished root apart from one missing File, naming no path", async () => {
    const { root, workspace, files } = await hosted({
      "other.md": "second",
      "README.md": "first",
    });
    const [readme, other] = files;
    if (!(readme && other)) {
      throw new Error("expected two Files");
    }

    await rm(join(root, "other.md"));
    const missingFile = await workspace.read(other.id);
    await rm(root, { recursive: true });
    const unavailable = await workspace.read(readme.id);

    expect(missingFile).toMatchObject({ kind: "stale" });
    expect(unavailable).toMatchObject({ kind: "unavailable" });
    expect(JSON.stringify(unavailable)).not.toContain(root);
  });

  it("reads bytes that are not UTF-8 as binary, with or without a NUL", async () => {
    const { workspace, files } = await hosted({
      "blob.bin": new Uint8Array([0xff, 0xfe, 0x00, 1]),
      "broken.txt": new Uint8Array([0xc3, 0x28]),
    });
    const byPath = (path: string) =>
      one(files.filter((file) => file.path === path)).id;

    expect(await workspace.read(byPath("broken.txt")), "no NUL").toEqual({
      bytes: 2,
      digest: await sha256Hex(new Uint8Array([0xc3, 0x28])),
      kind: "binary",
      mime: "text/plain",
      type: "file",
    });
    expect(await workspace.read(byPath("blob.bin")), "with NUL").toEqual({
      bytes: 4,
      digest: await sha256Hex(new Uint8Array([0xff, 0xfe, 0x00, 1])),
      kind: "binary",
      mime: null,
      type: "file",
    });
  });

  it("uses the confined FS fast-path to skip O(depth) realpath/lstat RPCs", async () => {
    const harness = createConfinedMemoryFs(
      {
        "/root/a/b/c/d/file.txt": "deep value",
      },
      { confined: true, extraDirs: ["/root"] }
    );
    const workspaces = new Workspaces({ observe: false }).extend(
      portableDirectory({ filesystem: harness.fs })
    );
    const workspace = await workspaces.load({ path: "/root" });
    const [file] = await workspace.files();
    if (!file) {
      throw new Error("expected file");
    }

    harness.counts.lstat = 0;
    harness.counts.realpath = 0;
    harness.counts.readFile = 0;

    const read = await workspace.read(file.id);
    expect(read, "deep read").toMatchObject({
      kind: "text",
      text: "deep value",
    });
    expect(harness.counts.realpath, "no realpath RPCs").toBe(0);
    expect(harness.counts.lstat, "single lstat RPC").toBe(1);
    expect(harness.counts.readFile, "single readFile RPC").toBe(1);
  });

  it("blocks symlink traversal on non-confined storage without realpath and normalizes confined root slashes", async () => {
    const written = new Map<string, Uint8Array>();
    const nonConfinedNoRealpath: WorkspaceFileSystem = {
      async createFile(path, bytes) {
        written.set(path, new Uint8Array(bytes));
      },
      async lstat(path) {
        if (path === "/ws" || path === "/outside" || path === "/outside/sub") {
          return { type: "directory" };
        }
        if (path === "/ws/link") {
          return { type: "symlink" };
        }
        if (path === "/ws/link/sub") {
          return { type: "directory" };
        }
        throw Object.assign(new Error(`missing ${path}`), { code: "ENOENT" });
      },
      async readDirectory(path) {
        if (path === "/ws") {
          return [{ name: "link", type: "symlink" }];
        }
        return [];
      },
      readFile: () => Promise.reject(new Error("unexpected read")),
      readLink: () => Promise.resolve("/outside"),
      replaceFile: () => Promise.reject(new Error("unexpected replace")),
      separator: "/",
    };

    const workspaces = new Workspaces().extend(
      portableDirectory({ filesystem: nonConfinedNoRealpath })
    );
    const workspace = await workspaces.load({ path: "/ws" });
    const outcome = await workspace.createFile({
      path: "link/sub/evil.txt",
      text: "escape",
    });
    expect(outcome, "symlink traversal refused").toMatchObject({
      kind: "failed",
    });
    if (outcome.kind === "failed") {
      expect(outcome.reason.toLowerCase()).toContain("symlink");
    }
    expect(written.size, "nothing written").toBe(0);

    const confined = createConfinedMemoryFs(
      { "/ws/a.txt": "hello" },
      { confined: true, extraDirs: ["/ws"], omitRealpath: true }
    );
    const confinedRuntime = new Workspaces().extend(
      portableDirectory({ filesystem: confined.fs })
    );
    const first = await confinedRuntime.load({ path: "/ws" });
    const second = await confinedRuntime.load({ path: "/ws/" });
    expect(second.id, "trailing slash normalized").toBe(first.id);
    expect(
      (await confinedRuntime.listRegistrations()).items,
      "single registration"
    ).toHaveLength(1);
  });
});

function recordingReplace(base: WorkspaceFileSystem = nodeFileSystem) {
  const replaced: string[] = [];
  const filesystem: WorkspaceFileSystem = {
    ...base,
    replaceFile: (path, bytes) => {
      replaced.push(path);
      return base.replaceFile(path, bytes);
    },
  };
  return { filesystem, replaced };
}

describe("saves and creations against the source", () => {
  it("fails a save whose conflict-check read or replacement fails, naming only the relative path", async () => {
    const { root, store, workspace, files } = await hosted({
      "a.txt": "original",
    });
    const file = one(files);
    const saveOver = async (filesystem: WorkspaceFileSystem) =>
      (await host({ filesystem, store }).open(workspace.id)).save({
        expectedDigest: await digestOf("original"),
        fileId: file.id,
        text: "draft",
      });

    expect(
      await saveOver(failingRead("a.txt", "EACCES")),
      "read refused"
    ).toEqual({ kind: "failed", reason: "Could not read a.txt (EACCES)" });
    expect(
      await saveOver({
        ...nodeFileSystem,
        replaceFile: () => Promise.reject(fsError("EIO")),
      }),
      "replace failed"
    ).toEqual({ kind: "failed", reason: "Could not save a.txt (EIO)" });
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("original");
  });

  it("puts no absolute path in a conflict or a stale outcome", async () => {
    const { root, workspace, files } = await hosted({ "a.txt": "original" });
    const file = one(files);
    const save = async () =>
      workspace.save({
        expectedDigest: await digestOf("original"),
        fileId: file.id,
        text: "draft",
      });
    const results: SaveFileResult[] = [];

    await writeFile(join(root, "a.txt"), "changed");
    results.push(await save());
    await unlink(join(root, "a.txt"));
    results.push(await save());

    expect(results.map((result) => result.kind)).toEqual(["conflict", "stale"]);
    expect(JSON.stringify(results)).not.toContain(root);
    expect(JSON.stringify(results)).not.toContain(tmpdir());
  });

  it("refuses to save over bytes that became binary or a File that became a directory", async () => {
    const { root, workspace, files } = await hosted({
      "doc.md": "text",
      "swap.md": "text",
    });
    const idOf = (path: string) =>
      one(files.filter((file) => file.path === path)).id;
    await writeFile(join(root, "doc.md"), new Uint8Array([0xff, 0x00, 0x01]));
    await unlink(join(root, "swap.md"));
    await mkdir(join(root, "swap.md"));

    for (const path of ["doc.md", "swap.md"]) {
      expect(
        await workspace.save({
          expectedDigest: await digestOf("text"),
          fileId: idOf(path),
          text: "draft",
        }),
        path
      ).toMatchObject({ kind: "stale" });
    }
    expect(new Uint8Array(await readFile(join(root, "doc.md")))).toEqual(
      new Uint8Array([0xff, 0x00, 0x01])
    );
    expect((await lstat(join(root, "swap.md"))).isDirectory()).toBe(true);
  });

  it("refuses a draft that cannot round-trip as UTF-8 text", async () => {
    const { root, workspace, files } = await hosted({ "a.txt": "clean" });

    expect(
      await workspace.save({
        expectedDigest: await digestOf("clean"),
        fileId: one(files).id,
        text: ["nul", "inside"].join(String.fromCodePoint(0)),
      })
    ).toMatchObject({ kind: "failed" });
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("clean");
  });

  it("names no absolute path when a read is refused", async () => {
    const { root, store, workspace, files } = await hosted({
      "README.md": "first",
    });
    const refusing: WorkspaceFileSystem = {
      ...nodeFileSystem,
      readFile: (path) =>
        Promise.reject(
          fsError("EACCES", `EACCES: permission denied, open '${path}'`)
        ),
    };

    const result = await (
      await host({ filesystem: refusing, store }).open(workspace.id)
    ).read(one(files).id);

    expect(result).toEqual({
      kind: "unreadable",
      reason: "Could not read README.md (EACCES)",
    });
    expect(JSON.stringify(result)).not.toContain(root);
  });

  it("returns saved and refresh-required when the catalog commit throws, then a refresh catches up", async () => {
    const root = await makeRoot({ "README.md": "first" });
    const inner = new MemoryWorkspaceStore();
    const armed: string[] = [];
    const store = delegate(inner, {
      commit: (write) =>
        armed.includes("commit")
          ? Promise.reject(new Error("catalog write refused"))
          : inner.commit(write),
    });
    const { filesystem, replaced } = recordingReplace();
    const workspace = await host({ filesystem, store }).load({ path: root });
    const file = one(await workspace.files());
    armed.push("commit");

    expect(
      await workspace.save({
        expectedDigest: file.digest,
        fileId: file.id,
        text: "second",
      })
    ).toEqual({
      catalog: "refresh-required",
      kind: "saved",
      snapshot: { bytes: 6, digest: await digestOf("second"), text: "second" },
    });
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("second");
    expect(one(await inner.listEntries(workspace.id))).toMatchObject({
      digest: file.digest,
    });

    await (
      await host({ filesystem, store: inner }).open(workspace.id)
    ).refresh();
    expect(one(await inner.listEntries(workspace.id))).toMatchObject({
      digest: await digestOf("second"),
    });
    expect(replaced).toEqual([join(root, "README.md")]);
  });

  it("returns saved and refresh-required when the catalog no longer holds the row", async () => {
    const root = await makeRoot({ "README.md": "first" });
    const inner = new MemoryWorkspaceStore();
    const armed: string[] = [];
    let entryReadsAfterHide = 0;
    const store = delegate(inner, {
      getEntry: (workspaceId, entryId) => {
        if (armed.includes("hide")) {
          entryReadsAfterHide += 1;
          if (entryReadsAfterHide > 1) {
            return Promise.resolve(null);
          }
        }
        return inner.getEntry(workspaceId, entryId);
      },
      listEntries: (workspaceId) =>
        armed.includes("hide")
          ? Promise.resolve([])
          : inner.listEntries(workspaceId),
    });
    const workspace = await host({ store }).load({ path: root });
    const file = one(await workspace.files());
    armed.push("hide");

    expect(
      await workspace.save({
        expectedDigest: file.digest,
        fileId: file.id,
        text: "second",
      })
    ).toMatchObject({ catalog: "refresh-required", kind: "saved" });
  });

  it("marks a write the storage accepted but has not applied as pending", async () => {
    const { store, workspace, files } = await hosted({ "a.txt": "first" });
    const deferred = await host({
      filesystem: {
        ...nodeFileSystem,
        createFile: () => Promise.reject(new StorageApplicationError("queued")),
        replaceFile: () =>
          Promise.reject(new StorageApplicationError("queued")),
      },
      store,
    }).open(workspace.id);
    const pending = {
      application: "pending",
      catalog: "refresh-required",
      kind: "saved",
    };

    expect(
      await deferred.save({
        expectedDigest: one(files).digest,
        fileId: one(files).id,
        text: "second",
      }),
      "save"
    ).toMatchObject({
      ...pending,
      snapshot: { digest: await digestOf("second"), text: "second" },
    });
    expect(
      await deferred.createFile({ path: "b.txt", text: "new" }),
      "create"
    ).toMatchObject(pending);
    await expect(
      deferred.write("a.txt", "second"),
      "write replace propagates StorageApplicationError"
    ).rejects.toThrow(StorageApplicationError);
    await expect(
      deferred.write("b.txt", "new"),
      "write create propagates StorageApplicationError"
    ).rejects.toThrow(StorageApplicationError);
    expect(await store.listEntries(workspace.id)).toEqual(files);
  });

  it("turns a conflict the storage detects at replacement into a conflict or stale outcome", async () => {
    const { store, workspace, files } = await hosted({ "a.txt": "first" });
    const save = async (current: Uint8Array) =>
      (
        await host({
          filesystem: {
            ...nodeFileSystem,
            replaceFile: () =>
              Promise.reject(new StorageConflictError(current)),
          },
          store,
        }).open(workspace.id)
      ).save({
        expectedDigest: one(files).digest,
        fileId: one(files).id,
        text: "mine",
      });

    expect(await save(new TextEncoder().encode("theirs")), "text").toEqual({
      current: { bytes: 6, digest: await digestOf("theirs"), text: "theirs" },
      kind: "conflict",
    });
    expect(await save(new Uint8Array([0xff, 0x00])), "binary").toEqual({
      kind: "stale",
      reason: "File is no longer UTF-8 text",
    });
  });

  it("reports a save the catalog could not record, and recovers on refresh", async () => {
    const inner = new MemoryWorkspaceStore();
    const failing: { commits: boolean } = { commits: false };
    const store = delegate(inner, {
      commit: (write) =>
        failing.commits
          ? Promise.reject(new Error("store offline"))
          : inner.commit(write),
    });
    const root = await makeRoot({ "a.md": "a\n" });
    const hub = nodeWorkspaces({ store });
    const workspace = await hub.load({ path: root });
    const file = fileAt(await workspace.files(), "a.md");

    failing.commits = true;
    expect(
      await workspace.save({
        expectedDigest: file.digest,
        fileId: file.id,
        text: "b\n",
      }),
      "save while the store fails"
    ).toMatchObject({ catalog: "refresh-required", kind: "saved" });
    expect(
      await workspace.createFile({ path: "c.md", text: "c\n" }),
      "create while the store fails"
    ).toMatchObject({ catalog: "refresh-required", kind: "saved" });
    await expect(workspace.refresh(), "refresh while failing").rejects.toThrow(
      "store offline"
    );
    failing.commits = false;
    const view = await workspace.refresh();
    expect(fileAt(view.entries, "a.md").digest, "catalog caught up").toBe(
      await sha256Hex("b\n")
    );
    expect(paths(view.entries), "created file catalogued").toEqual([
      "a.md",
      "c.md",
    ]);
    await hub.closeAll();
  });
});

describe.skipIf(process.getuid?.() === 0)("source permissions", () => {
  it("reports what the source refuses to show, and recovers once it allows it", async () => {
    const root = await makeRoot({
      "a.md": "a\n",
      "locked/b.md": "b\n",
      "rules/.gitignore": "*.tmp\n",
    });
    const hub = nodeWorkspaces();
    const workspace = await hub.load({ path: root });
    const a = fileAt(await workspace.files(), "a.md");

    const locks: readonly (readonly [string, string])[] = [
      ["a.md", "Could not read a.md"],
      ["locked", "Could not read directory locked"],
      ["rules/.gitignore", "Could not read rules/.gitignore"],
    ];
    for (const [path, reason] of locks) {
      await chmod(join(root, path), 0o000);
      expect(
        (await workspace.refresh()).source,
        `refresh with ${path} locked`
      ).toEqual({ kind: "unreadable", reason });
      await chmod(join(root, path), path === "locked" ? 0o755 : 0o644);
    }
    await chmod(join(root, "a.md"), 0o000);
    expect(await workspace.read(a.id), "read a locked file").toEqual({
      kind: "unreadable",
      reason: "Could not read a.md (EACCES)",
    });
    await chmod(join(root, "a.md"), 0o644);
    const b = fileAt(await workspace.files(), "locked/b.md");
    await chmod(join(root, "locked"), 0o000);
    await expect(
      workspace.readBytes("locked/b.md"),
      "readBytes inside a locked directory fails as unreadable"
    ).rejects.toMatchObject({ issue: "unreadable" });
    await expect(
      workspace.readText("locked/b.md"),
      "readText inside a locked directory fails as unreadable"
    ).rejects.toMatchObject({ issue: "unreadable" });
    expect(
      await workspace.read(b.id),
      "read inside a locked directory is unreadable"
    ).toEqual({
      kind: "unreadable",
      reason: "Could not inspect locked/b.md (EACCES)",
    });
    await chmod(join(root, "locked"), 0o555);
    expect(
      await workspace.save({
        expectedDigest: b.digest,
        fileId: b.id,
        text: "x",
      }),
      "save into a read-only directory"
    ).toEqual({
      kind: "failed",
      reason: "Could not save locked/b.md (EACCES)",
    });
    expect(
      await readFile(join(root, "locked/b.md"), "utf8"),
      "left as it was"
    ).toBe("b\n");
    await chmod(join(root, "locked"), 0o755);
    expect((await workspace.refresh()).source, "recovered").toEqual({
      kind: "reconciled",
    });
    await hub.closeAll();
  });
});

describe("the node file system", () => {
  it("keeps permission bits and leaves no temporary file, even when the directory refuses the write", async () => {
    const root = await makeRoot({
      "locked/inner.txt": "original",
      "mode.txt": "before",
    });
    await chmod(join(root, "mode.txt"), 0o640);

    await nodeFileSystem.replaceFile(
      join(root, "mode.txt"),
      new TextEncoder().encode("after")
    );
    expect(await readFile(join(root, "mode.txt"), "utf8")).toBe("after");
    expect((await lstat(join(root, "mode.txt"))).mode % 0o1000).toBe(0o640);

    const locked = join(root, "locked");
    await chmod(locked, 0o500);
    try {
      await expect(
        nodeFileSystem.replaceFile(
          join(locked, "inner.txt"),
          new TextEncoder().encode("draft")
        )
      ).rejects.toMatchObject({ code: "EACCES" });
      expect(await readFile(join(locked, "inner.txt"), "utf8")).toBe(
        "original"
      );
      expect(await readdir(locked)).toEqual(["inner.txt"]);
    } finally {
      await chmod(locked, 0o700);
    }
    expect((await readdir(root)).sort()).toEqual(["locked", "mode.txt"]);
  });

  it("checks AbortSignal before invoking replaceFile or createFile", async () => {
    const { fs } = createConfinedMemoryFs(
      { "/abort-write/a.txt": "hello" },
      { extraDirs: ["/abort-write"], omitRealpath: true }
    );
    const controller = new AbortController();
    const reason = new Error("abort-before-write");
    let replaceCalls = 0;
    let createCalls = 0;
    let onNextRead: (() => void) | undefined;
    const guardedFs: WorkspaceFileSystem = {
      ...fs,
      async readFile(path) {
        const bytes = await fs.readFile(path);
        const trigger = onNextRead;
        if (trigger !== undefined) {
          onNextRead = undefined;
          trigger();
        }
        return bytes;
      },
      replaceFile(path, bytes, expectedDigest) {
        replaceCalls += 1;
        return fs.replaceFile(path, bytes, expectedDigest);
      },
    };

    const runtime = new Workspaces({ observe: false }).extend(
      portableDirectory({ filesystem: guardedFs })
    );
    const workspace = await runtime.load({ path: "/abort-write" });
    const [file] = await workspace.files();
    if (!file) {
      throw new Error("expected file");
    }

    onNextRead = () => {
      controller.abort(reason);
    };
    await expect(
      workspace.save(
        { expectedDigest: file.digest, fileId: file.id, text: "next" },
        { signal: controller.signal }
      ),
      "save aborted before replaceFile"
    ).rejects.toBe(reason);
    expect(replaceCalls, "replaceFile not invoked").toBe(0);

    const createController = new AbortController();
    const createReason = new Error("abort-before-create");
    let onNextLstat: (() => void) | undefined;
    const createGuardedFs: WorkspaceFileSystem = {
      ...fs,
      createFile(path, bytes) {
        createCalls += 1;
        return fs.createFile?.(path, bytes) ?? Promise.resolve();
      },
      async lstat(path) {
        const stats = await fs.lstat(path);
        const trigger = onNextLstat;
        if (trigger !== undefined) {
          onNextLstat = undefined;
          trigger();
        }
        return stats;
      },
    };
    const createRuntime = new Workspaces({ observe: false }).extend(
      portableDirectory({ filesystem: createGuardedFs })
    );
    const createWs = await createRuntime.load({ path: "/abort-write" });
    onNextLstat = () => {
      createController.abort(createReason);
    };
    await expect(
      createWs.createFile(
        { path: "b.txt", text: "new" },
        { signal: createController.signal }
      ),
      "createFile aborted before storage write"
    ).rejects.toBe(createReason);
    expect(createCalls, "createFile not invoked").toBe(0);
  });

  it("blocks .git and .foundry across scans and reads/writes, rejects internal intermediate symlinks, and enforces expectedDigest and mode mask on replaceFile", async () => {
    const { root, workspace } = await hosted({
      ".foundry/state.json": '{"secret":true}',
      ".git/config": "[core]\n\trepositoryformatversion = 0\n",
      ".gitignore": "!.git/\n!.git/config\n!.foundry/\n!.foundry/state.json\n",
      "real/note.txt": "hello",
    });

    expect(
      (await workspace.files()).map((f) => f.path),
      "!.git/ and !.foundry/ in .gitignore cannot un-ignore baseline metadata"
    ).toEqual([".gitignore", "real/note.txt"]);

    for (const forbidden of [
      ".git",
      ".git/config",
      ".GIT/config",
      ".Git/hooks/pre-commit",
      ".git./config",
      ".git/hooks/pre-commit",
      ".foundry/state.json",
      ".FOUNDRY/state.json",
    ]) {
      await expect(
        workspace.readBytes(forbidden),
        `readBytes rejects ${forbidden}`
      ).rejects.toBeInstanceOf(InvalidWorkspaceInputError);
      await expect(
        workspace.readText(forbidden),
        `readText rejects ${forbidden}`
      ).rejects.toBeInstanceOf(InvalidWorkspaceInputError);
      await expect(
        workspace.write(forbidden, "pwned"),
        `write rejects ${forbidden}`
      ).rejects.toBeInstanceOf(InvalidWorkspaceInputError);
      expect(
        await workspace.createFile({ path: forbidden, text: "pwned" }),
        `createFile rejects ${forbidden}`
      ).toMatchObject({ kind: "failed" });
    }

    await symlink(join(root, "real"), join(root, "alias"));
    await expect(
      workspace.readBytes("alias/note.txt"),
      "internal intermediate symlink rejected even with realpath"
    ).rejects.toBeInstanceOf(InvalidWorkspaceInputError);
    await expect(
      workspace.write("alias/note.txt", "overwrite"),
      "write through internal intermediate symlink rejected"
    ).rejects.toBeInstanceOf(InvalidWorkspaceInputError);

    const filePath = join(root, "real", "note.txt");
    if (process.platform !== "win32") {
      await chmod(filePath, 0o4755);
    }
    await nodeFileSystem.replaceFile(
      filePath,
      new TextEncoder().encode("updated"),
      await digestOf("hello")
    );
    if (process.platform !== "win32") {
      const info = await lstat(filePath);
      // biome-ignore lint/suspicious/noBitwiseOperators: Verify SUID/SGID/sticky bits are stripped.
      expect(info.mode & 0o7000, "special permission bits stripped").toBe(0);
    }

    await expect(
      nodeFileSystem.replaceFile(
        filePath,
        new TextEncoder().encode("stale"),
        await digestOf("hello")
      ),
      "replaceFile rejects mismatched expectedDigest"
    ).rejects.toThrow("Storage changed before replacement");
    expect(
      await readFile(filePath, "utf8"),
      "file unchanged after digest conflict"
    ).toBe("updated");

    const currentDigest = await digestOf("updated");
    const outcomes = await Promise.allSettled([
      nodeFileSystem.replaceFile(
        filePath,
        new TextEncoder().encode("winner-a"),
        currentDigest
      ),
      nodeFileSystem.replaceFile(
        filePath,
        new TextEncoder().encode("winner-b"),
        currentDigest
      ),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(
      fulfilled,
      "exactly one concurrent replaceFile succeeds"
    ).toHaveLength(1);
    expect(rejected, "the other concurrent replaceFile conflicts").toHaveLength(
      1
    );
    expect(["winner-a", "winner-b"], "winning replacement persisted").toContain(
      await readFile(filePath, "utf8")
    );
  });
});
