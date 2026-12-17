import {
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { StorageSubscription } from "@foundry/core/storage";
import { sha256Hex } from "@foundry/lib/digest";
import {
  InvalidWorkspaceInputError,
  polling,
  WorkspaceCatalog,
  type WorkspaceEntryId,
  type WorkspaceEvent,
  type WorkspaceExtension,
  WorkspaceFileNotFoundError,
  type WorkspaceId,
  WorkspaceNotFoundError,
  WorkspaceSourceUnsupportedError,
  type WorkspaceStore,
  type WorkspaceStoreWrite,
  Workspaces,
} from "@foundry/workspaces";
import {
  type directory,
  directorySource,
  workspaces as nodeWorkspaces,
} from "@foundry/workspaces/node";
import { git } from "@foundry/workspaces/node/git";
import {
  workspaceEntrySchema,
  workspaceEventSchema,
  workspaceRegistrationSchema,
} from "@foundry/workspaces/schema";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { SqliteWorkspaceStore } from "@foundry/workspaces/store/sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { changes, fileAt, memorySource, paths } from "./helpers/catalog";
import { makeRoot, tempDirectory, writeTree } from "./helpers/disk";
import { makeRepository, runGit } from "./helpers/git";
import {
  delegate,
  directoryFacts,
  host,
  hosted,
  recordChanges,
  scriptedMemory,
  one as single,
} from "./helpers/host";
import {
  newRoot,
  registration as registrationRecord,
  seed,
} from "./helpers/records";
import { libsqlDatabases } from "./helpers/sqlite";

const sqlite = libsqlDatabases("memory");

const stores: readonly (readonly [string, () => Promise<WorkspaceStore>])[] = [
  ["memory", () => Promise.resolve(new MemoryWorkspaceStore())],
  [
    "sqlite",
    async () =>
      new SqliteWorkspaceStore({
        database: await sqlite.open(),
        scope: "workspaces",
      }),
  ],
];

function steppingClock(start = 1_000_000): () => number {
  let now = start;
  return () => {
    now += 1;
    return now;
  };
}

describe.each(stores)("workspaces on the %s store", (_, open) => {
  describe("workspace lifecycle", () => {
    type Hub = Workspaces<
      [ReturnType<typeof directory>, ReturnType<typeof git>]
    >;
    type Loaded = Awaited<
      ReturnType<typeof hub.load<{ readonly path: string }>>
    >;

    let store: WorkspaceStore;
    let clock: () => number;
    let hub: Hub;
    let observed: ReturnType<typeof changes>;
    let notesRoot: string;
    let repoRoot: string;
    let notes: Loaded;
    let repo: Loaded;
    let nested: Loaded;

    beforeEach(async () => {
      store = await open();
      clock = steppingClock();
      hub = nodeWorkspaces({ clock, store }).extend(git());
      observed = changes(hub);

      notesRoot = await makeRoot({
        ".gitignore": "build/\n",
        "build/out.js": "ignored",
        "café.md": "unicode\n",
        "docs/guide.md": "# guide\n",
        "logo.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]),
        "node_modules/dep/index.js": "ignored",
        "README.md": "hello\n",
      });
      await mkdir(join(notesRoot, "empty"));
      await symlink("README.md", join(notesRoot, "readme-link"));
      repoRoot = await makeRepository({
        "pkg/lib/index.ts": "export const lib = 1;\n",
        "README.md": "repo\n",
        "src/app.ts": "export const app = 1;\n",
      });

      notes = await hub.load({ path: notesRoot });
      repo = await hub.load({ path: repoRoot });
      nested = await hub.load({ path: join(repoRoot, "pkg") });
    });

    afterEach(async () => {
      await hub.closeAll();
    });

    it("loads directories, reads their files, and saves, creates, and renames through a workspace", async () => {
      expect(await notes.summary(), "notes summary").toMatchObject({
        fileCount: 5,
        name: notesRoot.split("/").at(-1),
        sourceKind: "host",
      });
      expect(notes.root, "directory capability").toBe(notesRoot);
      expect(notes.git, "no git outside a repository").toBeUndefined();
      expect(paths(await notes.entries()), "notes catalog").toEqual([
        ".gitignore",
        "README.md",
        "café.md",
        "docs",
        "docs/guide.md",
        "empty",
        "logo.png",
        "readme-link",
      ]);
      const notesEntries = await notes.entries();
      expect(
        notesEntries.map((entry) => entry.type),
        "entry types"
      ).toEqual([
        "file",
        "file",
        "file",
        "directory",
        "file",
        "directory",
        "file",
        "symlink",
      ]);
      expect(
        notesEntries.find((entry) => entry.path === "readme-link"),
        "symlink target"
      ).toMatchObject({ target: "README.md" });
      expect(paths(await nested.files()), "nested workspace").toEqual([
        "lib/index.ts",
      ]);
      expect(await hub.load({ path: `${notesRoot}/` }), "reload by path").toBe(
        notes
      );
      expect(await hub.open(notes.id), "open shares the instance").toBe(notes);
      expect((await hub.get({ path: repoRoot }))?.id, "get by path").toBe(
        repo.id
      );
      expect((await hub.get(nested.id))?.source, "get by id").toEqual({
        kind: "host",
        path: join(repoRoot, "pkg"),
        sourceId: null,
      });

      const notesFiles = await notes.files();
      const readme = fileAt(notesFiles, "README.md");
      expect(await notes.read(readme.id), "read text").toMatchObject({
        bytes: 6,
        digest: await sha256Hex("hello\n"),
        kind: "text",
        text: "hello\n",
      });
      expect(await notes.read("README.md"), "read by path").toMatchObject({
        kind: "text",
        text: "hello\n",
      });
      expect(await notes.readText("README.md"), "readText existing").toBe(
        "hello\n"
      );
      expect(await notes.readText("missing.md"), "readText missing").toBeNull();
      expect(
        (await notes.readBytes("logo.png"))?.byteLength,
        "readBytes binary"
      ).toBe(6);
      expect(
        await notes.readBytes("missing.bin"),
        "readBytes missing"
      ).toBeNull();
      await expect(
        notes.readText("logo.png"),
        "readText rejects binary"
      ).rejects.toThrow("not valid UTF-8 text");
      await expect(
        notes.readText("../escape.txt"),
        "readText rejects escape"
      ).rejects.toThrow("Invalid relative workspace path");
      await notes.write("draft.md", "v1\n");
      expect(await notes.readText("draft.md"), "write creates text file").toBe(
        "v1\n"
      );
      await notes.write("draft.md", "v2\n");
      expect(
        await notes.readText("draft.md"),
        "write overwrites text file"
      ).toBe("v2\n");
      await notes.write("nested/dir/note.md", "deep\n");
      expect(
        await notes.readText("nested/dir/note.md"),
        "write creates missing parent directories"
      ).toBe("deep\n");
      const rawBytes = new Uint8Array([0x00, 0xff, 0x10, 0x80]);
      await notes.write("nested/dir/blob.bin", rawBytes);
      expect(
        await notes.readBytes("nested/dir/blob.bin"),
        "write creates binary file"
      ).toEqual(rawBytes);
      const updatedBytes = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
      await notes.write("nested/dir/blob.bin", updatedBytes);
      expect(
        await notes.readBytes("nested/dir/blob.bin"),
        "write overwrites binary file"
      ).toEqual(updatedBytes);
      await expect(
        notes.write("../escape.txt", "nope"),
        "write rejects escape"
      ).rejects.toThrow("Invalid relative workspace path");
      const outsideDir = await makeRoot({ "secret.txt": "outside\n" });
      await symlink(outsideDir, join(notesRoot, "escape-dir"));
      await symlink(
        join(outsideDir, "secret.txt"),
        join(notesRoot, "escape-leaf.txt")
      );
      await expect(
        notes.write("escape-dir/pwn.txt", "nope"),
        "write rejects symlinked parent"
      ).rejects.toThrow(InvalidWorkspaceInputError);
      await expect(
        notes.write("escape-dir/sub/pwn.txt", "nope"),
        "write rejects nested path under symlinked parent"
      ).rejects.toThrow(InvalidWorkspaceInputError);
      await expect(
        notes.write("escape-leaf.txt", "nope"),
        "write rejects symlinked leaf"
      ).rejects.toThrow(InvalidWorkspaceInputError);
      await expect(
        notes.readBytes("escape-leaf.txt"),
        "readBytes rejects symlinked leaf"
      ).rejects.toThrow(InvalidWorkspaceInputError);
      await expect(
        notes.write("draft.md/child.txt", "nope"),
        "write rejects non-directory parent"
      ).rejects.toThrow(InvalidWorkspaceInputError);
      expect(
        await readFile(join(outsideDir, "secret.txt"), "utf8"),
        "outside target untouched"
      ).toBe("outside\n");
      await rm(join(notesRoot, "escape-dir"));
      await rm(join(notesRoot, "escape-leaf.txt"));
      await rm(join(notesRoot, "draft.md"));
      await rm(join(notesRoot, "nested"), { recursive: true });
      await notes.refresh();
      expect(
        await notes.read(fileAt(notesFiles, "logo.png").id),
        "read binary"
      ).toMatchObject({ bytes: 6, kind: "binary", mime: "image/png" });
      expect(
        await notes.read(fileAt(notesFiles, "café.md").id),
        "read unicode name"
      ).toMatchObject({ kind: "text", text: "unicode\n" });
      const docs = notesEntries.find((entry) => entry.path === "docs");
      expect(docs && (await notes.read(docs.id)), "read a directory").toEqual({
        kind: "stale",
        reason: "docs is a directory, not a regular file",
      });

      const saved = await notes.save({
        expectedDigest: readme.digest,
        fileId: readme.id,
        text: "hello, world\n",
      });
      expect(saved, "save").toEqual({
        catalog: "current",
        kind: "saved",
        snapshot: {
          bytes: 13,
          digest: await sha256Hex("hello, world\n"),
          text: "hello, world\n",
        },
      });
      expect(
        await readFile(join(notesRoot, "README.md"), "utf8"),
        "saved on disk"
      ).toBe("hello, world\n");
      expect(
        fileAt(await notes.files(), "README.md").digest,
        "catalog follows the save"
      ).toBe(await sha256Hex("hello, world\n"));
      expect(
        await notes.save({
          expectedDigest: readme.digest,
          fileId: readme.id,
          text: "stale draft\n",
        }),
        "save from a stale read"
      ).toEqual({
        current: {
          bytes: 13,
          digest: await sha256Hex("hello, world\n"),
          text: "hello, world\n",
        },
        kind: "conflict",
      });
      expect(
        await notes.createFile({ path: "docs/new.md", text: "fresh\n" }),
        "create"
      ).toMatchObject({ catalog: "current", kind: "saved" });
      expect(
        await notes.createFile({ path: "docs/new.md", text: "again\n" }),
        "create over an existing file"
      ).toMatchObject({ kind: "failed" });
      expect(
        await readFile(join(notesRoot, "docs/new.md"), "utf8"),
        "first create kept"
      ).toBe("fresh\n");
      expect(
        await notes.createFile({ path: "missing/new.md", text: "x" }),
        "create without a parent"
      ).toEqual({ kind: "failed", reason: "Parent directory does not exist" });

      const renamed = await notes.rename("  Notes  ");
      expect(renamed.name, "rename trims").toBe("Notes");
      expect((await notes.registration()).name, "rename persisted").toBe(
        "Notes"
      );
      expect(
        (await notes.rename("Notes")).updatedAt,
        "renaming to the same name writes nothing"
      ).toBe(renamed.updatedAt);
      const current = fileAt(await notes.files(), "README.md");
      expect(
        await notes.save({
          expectedDigest: current.digest,
          fileId: current.id,
          text: "hello, world\n",
        }),
        "saving the same text"
      ).toMatchObject({ catalog: "current", kind: "saved" });
      expect(
        (await notes.registration()).updatedAt,
        "an unchanged save leaves the registration"
      ).toBe(renamed.updatedAt);
    });

    it("picks up outside changes through the watcher and a refresh, keeping a moved file's identity", async () => {
      await notes.createFile({ path: "docs/new.md", text: "fresh\n" });
      await notes.rename("Notes");

      const guideId = fileAt(await notes.files(), "docs/guide.md").id;
      const cafeId = fileAt(await notes.files(), "café.md").id;
      const added = observed.next("add", "watched.md");
      await writeFile(join(notesRoot, "watched.md"), "from outside\n");
      expect(
        (await added).entry,
        "watcher reports an outside write"
      ).toMatchObject({
        path: "watched.md",
        type: "file",
        workspaceId: notes.id,
      });

      await notes.close();
      notes = await hub.load({ path: notesRoot }, { observe: false });

      await rename(
        join(notesRoot, "docs/guide.md"),
        join(notesRoot, "docs/moved.md")
      );
      await rm(join(notesRoot, "café.md"));
      await writeFile(join(notesRoot, "logo.png"), "now text\n");
      const view = await notes.refresh();
      expect(view.source, "refresh").toEqual({ kind: "reconciled" });
      expect(
        fileAt(view.entries, "docs/moved.md").id,
        "a move keeps its id"
      ).toBe(guideId);
      expect(paths(view.entries), "after outside edits").toEqual([
        ".gitignore",
        "README.md",
        "docs",
        "docs/moved.md",
        "docs/new.md",
        "empty",
        "logo.png",
        "readme-link",
        "watched.md",
      ]);
      expect(view.workspace, "view summary").toMatchObject({
        fileCount: 6,
        name: "Notes",
      });
      expect(fileAt(view.entries, "logo.png").bytes, "edit observed").toBe(9);
      await expect(
        notes.read(cafeId),
        "read an entry that left"
      ).rejects.toThrow(WorkspaceFileNotFoundError);

      const newId = fileAt(view.entries, "docs/new.md").id;
      await rm(join(notesRoot, "docs/new.md"));
      await writeTree(notesRoot, {
        "copy-a.md": "fresh\n",
        "copy-b.md": "fresh\n",
      });
      const copied = await notes.refresh();
      expect(
        [
          fileAt(copied.entries, "copy-a.md").id,
          fileAt(copied.entries, "copy-b.md").id,
        ].includes(newId),
        "two equal arrivals claim no identity"
      ).toBe(false);
      const copy = fileAt(copied.entries, "copy-a.md");
      await writeFile(
        join(notesRoot, "copy-a.md"),
        new Uint8Array([0xff, 0xfe, 0x00])
      );
      expect(
        await notes.save({
          expectedDigest: copy.digest,
          fileId: copy.id,
          text: "x",
        }),
        "save over bytes that became binary"
      ).toEqual({ kind: "stale", reason: "copy-a.md is no longer UTF-8 text" });
      const docsEntry = copied.entries.find((entry) => entry.path === "docs");
      expect(
        docsEntry &&
          (await notes.save({
            expectedDigest: "",
            fileId: docsEntry.id,
            text: "x",
          })),
        "save to a directory"
      ).toEqual({
        kind: "stale",
        reason: "docs is a directory, not a regular file",
      });
      await rm(join(notesRoot, "copy-a.md"));
      await rm(join(notesRoot, "copy-b.md"));
      await notes.refresh();
    });

    it("reports Git status through edits and a commit, then cuts, commits on, and removes a worktree", async () => {
      expect(repo.git, "git capability on a repository").toBeDefined();
      expect(await repo.git?.status(), "clean repository").toEqual({
        branch: "main",
        detached: false,
        kind: "repository",
        paths: [],
      });
      const app = fileAt(await repo.files(), "src/app.ts");
      await repo.save({
        expectedDigest: app.digest,
        fileId: app.id,
        text: "export const app = 2;\n",
      });
      await repo.createFile({ path: "src/extra.ts", text: "export {};\n" });
      await writeTree(repoRoot, { "pkg/lib/next.ts": "export {};\n" });
      await runGit(repoRoot, "add", "pkg/lib/next.ts");
      expect((await repo.git?.status())?.kind, "status kind").toBe(
        "repository"
      );
      expect(await repo.git?.status(), "edited repository").toMatchObject({
        paths: [
          {
            path: "pkg/lib/next.ts",
            staged: true,
            unstaged: false,
            untracked: false,
          },
          {
            path: "src/app.ts",
            staged: false,
            unstaged: true,
            untracked: false,
          },
          {
            path: "src/extra.ts",
            staged: false,
            unstaged: false,
            untracked: true,
          },
        ],
      });
      expect(
        await nested.git?.status(),
        "status confined to a nested root"
      ).toMatchObject({
        branch: "main",
        paths: [{ path: "lib/next.ts", staged: true }],
      });
      await runGit(repoRoot, "add", "-A");
      await runGit(repoRoot, "commit", "-q", "-m", "second");
      expect(await repo.git?.status(), "committed repository").toMatchObject({
        paths: [],
      });

      expect(await repo.git?.hasBranch("feature"), "no branch yet").toBe(false);
      const home = await tempDirectory("worktrees");
      const cut = await repo.git?.worktree({
        base: "main",
        branch: "feature",
        home,
      });
      if (!cut) {
        throw new Error("expected a worktree");
      }
      expect(cut.root.startsWith(home), "worktree under its home").toBe(true);
      expect(await repo.git?.hasBranch("feature"), "branch cut").toBe(true);
      expect(
        (await repo.git?.worktrees())?.map((tree) => [tree.root, tree.branch]),
        "worktrees listed"
      ).toEqual([[cut.root, "feature"]]);
      const feature = await hub.load({ path: cut.root });
      expect(paths(await feature.files()), "worktree catalog").toEqual([
        "README.md",
        "pkg/lib/index.ts",
        "pkg/lib/next.ts",
        "src/app.ts",
        "src/extra.ts",
      ]);
      expect(await feature.git?.status(), "worktree status").toMatchObject({
        branch: "feature",
        paths: [],
      });
      const featureApp = fileAt(await feature.files(), "src/app.ts");
      await feature.save({
        expectedDigest: featureApp.digest,
        fileId: featureApp.id,
        text: "export const app = 3;\n",
      });
      await runGit(cut.root, "commit", "-q", "-am", "feature work");
      expect(
        await runGit(repoRoot, "show", "feature:src/app.ts"),
        "committed on the branch"
      ).toBe("export const app = 3;");
      expect(
        await readFile(join(repoRoot, "src/app.ts"), "utf8"),
        "main checkout untouched"
      ).toBe("export const app = 2;\n");
      await cut.remove();
      expect(await repo.git?.worktrees(), "worktree removed").toEqual([]);
      expect(
        (await feature.refresh()).source.kind,
        "worktree workspace after removal"
      ).toBe("unavailable");
    });

    it("lists, deletes, and reopens workspaces after a restart", async () => {
      const cut = await repo.git?.worktree({
        base: "main",
        branch: "feature",
        home: await tempDirectory("worktrees"),
      });
      if (!cut) {
        throw new Error("expected a worktree");
      }
      const feature = await hub.load({ path: cut.root });
      await cut.remove();

      const firstPage = await hub.list({ limit: 2 });
      const secondPage = await hub.list({
        cursor: firstPage.nextCursor,
        limit: 2,
      });
      expect(
        [...firstPage.items, ...secondPage.items].map(
          (workspace) => workspace.id
        ),
        "paged list"
      ).toEqual([notes.id, repo.id, nested.id, feature.id]);
      expect(firstPage.items[0], "list shares open instances").toBe(notes);

      await feature.delete();
      await hub.delete(nested.id);
      await expect(hub.open(nested.id), "open after delete").rejects.toThrow(
        WorkspaceNotFoundError
      );
      expect(
        observed.seen.some(
          (change) =>
            change.action === "delete" && change.entry.workspaceId === nested.id
        ),
        "removal published"
      ).toBe(true);
      expect(
        await readFile(join(repoRoot, "pkg/lib/index.ts"), "utf8"),
        "removal leaves the source"
      ).toBe("export const lib = 1;\n");

      await hub.closeAll();
      const restarted = nodeWorkspaces({ clock, store }).extend(git());
      const reopened = await restarted.open(notes.id);
      expect(reopened, "a new instance after restart").not.toBe(notes);
      expect(paths(await reopened.files()), "catalog survives restart").toEqual(
        paths(await notes.files())
      );
      expect(
        (await restarted.list()).items.map((workspace) => workspace.id),
        "listed after restart"
      ).toEqual([notes.id, repo.id]);
      expect(
        (await restarted.open(repo.id)).git,
        "git reattached after restart"
      ).toBeDefined();
      await restarted.closeAll();
    });
  });
});

describe("refusals", () => {
  it("refuses bad input, unknown records and unsupported operations", async () => {
    const root = await makeRoot({ "a.md": "a\n", "dir/b.md": "b\n" });
    const store = new MemoryWorkspaceStore();
    const hub = nodeWorkspaces({ store });
    const loaded = await hub.load({ path: root });
    const [file] = await loaded.files();
    if (!file) {
      throw new Error("expected a file");
    }
    const indexed = new Workspaces().extend(memorySource({ "n.md": "n" }));
    const readOnly = await indexed.load({ mem: "index" });
    const [indexedFile] = await readOnly.files();
    if (!indexedFile) {
      throw new Error("expected an indexed file");
    }
    await store.commit({
      workspace: {
        createdAt: 1,
        id: "artifact-workspace" as WorkspaceId,
        lastReconciledAt: 1,
        name: "artifact",
        revision: 1,
        source: { kind: "artifact", path: "foundry://a", sourceId: "a" },
        updatedAt: 1,
      },
    });
    const capable = (capabilities: object) =>
      nodeWorkspaces().extend({
        applies: () => true,
        attach: () => ({ capabilities }),
        name: "capable",
      });

    const refusals: readonly (readonly [
      string,
      () => Promise<unknown>,
      new (...args: never[]) => Error,
      string,
    ])[] = [
      [
        "a missing root",
        () => hub.load({ path: join(root, "missing") }),
        InvalidWorkspaceInputError,
        "Selected root does not resolve",
      ],
      [
        "a file as root",
        () => hub.load({ path: join(root, "a.md") }),
        InvalidWorkspaceInputError,
        "Selected root is not a directory",
      ],
      [
        "a ref no extension accepts",
        () => hub.load({ uri: "x" } as never),
        InvalidWorkspaceInputError,
        "No registered extension accepts a ref with keys uri",
      ],
      [
        "an unknown id",
        () => hub.open("nowhere" as WorkspaceId),
        WorkspaceNotFoundError,
        "Workspace not found: nowhere",
      ],
      [
        "deleting an unknown id",
        () => hub.delete("nowhere" as WorkspaceId),
        WorkspaceNotFoundError,
        "Workspace not found: nowhere",
      ],
      [
        "an empty name",
        () => loaded.rename("   "),
        InvalidWorkspaceInputError,
        "Workspace name cannot be empty",
      ],
      [
        "reading an unknown file",
        () => loaded.read("nothing" as WorkspaceEntryId),
        WorkspaceFileNotFoundError,
        "does not belong to Workspace",
      ],
      [
        "saving an unknown file",
        () =>
          loaded.save({
            expectedDigest: file.digest,
            fileId: "nothing" as WorkspaceEntryId,
            text: "x",
          }),
        WorkspaceFileNotFoundError,
        "does not belong to Workspace",
      ],
      [
        "a stored source no extension claims",
        () => hub.open("artifact-workspace" as WorkspaceId),
        WorkspaceSourceUnsupportedError,
        'No registered Workspace extension claims the source "artifact"',
      ],
      [
        "reading from a source without reads",
        () => readOnly.read(indexedFile.id),
        WorkspaceSourceUnsupportedError,
        'Workspace source "mem" does not support reading files',
      ],
      [
        "saving to a source without writes",
        () =>
          readOnly.save({
            expectedDigest: indexedFile.digest,
            fileId: indexedFile.id,
            text: "x",
          }),
        WorkspaceSourceUnsupportedError,
        "does not support writing files",
      ],
      [
        "creating on a source without creation",
        () => readOnly.createFile({ path: "new.md", text: "x" }),
        WorkspaceSourceUnsupportedError,
        "does not support creating files",
      ],
      [
        "a capability that shadows a workspace member",
        () => capable({ refresh: 1 }).load({ path: root }),
        InvalidWorkspaceInputError,
        'cannot overwrite existing property "refresh"',
      ],
      [
        "capabilities that are not a plain object",
        () => capable(new Map()).load({ path: root }),
        InvalidWorkspaceInputError,
        "must return capabilities as a plain object",
      ],
    ];
    for (const [stage, attempt, type, message] of refusals) {
      const refused = attempt();
      await expect(refused, stage).rejects.toThrow(type);
      await expect(refused, stage).rejects.toThrow(message);
    }

    const outcomes: readonly (readonly [
      string,
      () => Promise<unknown>,
      unknown,
    ])[] = [
      [
        "a path escaping the root",
        () => loaded.createFile({ path: "../escape.md", text: "x" }),
        { kind: "failed", reason: "Invalid relative storage path" },
      ],
      [
        "a file as parent",
        () => loaded.createFile({ path: "a.md/child.md", text: "x" }),
        {
          kind: "failed",
          reason: "Parent must be an existing regular directory",
        },
      ],
      [
        "a draft holding NUL",
        () =>
          loaded.save({
            expectedDigest: file.digest,
            fileId: file.id,
            text: "a\u0000b",
          }),
        {
          kind: "failed",
          reason: "The draft for a.md cannot be saved as UTF-8 text",
        },
      ],
      [
        "an adapter refusing an escaping insert",
        () =>
          directorySource(root).insertFile?.("../x", new Uint8Array([1])) ??
          Promise.resolve(null),
        { kind: "failed", reason: "Invalid relative storage path" },
      ],
      [
        "a polling interval of zero",
        () => Promise.resolve().then(() => polling(0)),
        "rejects",
      ],
    ];
    for (const [stage, attempt, expected] of outcomes) {
      if (expected === "rejects") {
        await expect(attempt(), stage).rejects.toThrow(
          "Polling interval must be positive"
        );
      } else {
        expect(await attempt(), stage).toEqual(expected);
      }
    }
    expect(
      await readFile(join(root, "a.md"), "utf8"),
      "refusals leave the source"
    ).toBe("a\n");

    await loaded.remove();
    await expect(loaded.files(), "a removed workspace").rejects.toThrow(
      WorkspaceNotFoundError
    );
    await expect(loaded.remove(), "a second removal").rejects.toThrow(
      WorkspaceNotFoundError
    );
    await hub.closeAll();
    await indexed.closeAll();
  });
});

describe("stores beside the catalog", () => {
  it("counts and pages through a store that offers only the required reads", async () => {
    const inner = new MemoryWorkspaceStore();
    const minimal: WorkspaceStore = {
      commit: (write) => inner.commit(write),
      getEntry: (workspaceId, entryId) => inner.getEntry(workspaceId, entryId),
      getWorkspace: (selector) => inner.getWorkspace(selector),
      listEntries: (workspaceId) => inner.listEntries(workspaceId),
      listWorkspaces: (input) => inner.listWorkspaces(input),
    };
    const paging: WorkspaceStore = {
      ...minimal,
      listEntriesPage: async (workspaceId, input) => {
        const { total: _total, ...page } = await inner.listEntriesPage(
          workspaceId,
          { ...input, limit: 1 }
        );
        return page;
      },
    };
    const counted: WorkspaceStore = {
      ...minimal,
      listEntriesPage: (workspaceId, input) =>
        inner.listEntriesPage(workspaceId, input),
    };
    const root = await makeRoot({ "a.md": "a", "b/c.md": "c", "d.md": "d" });
    const registered = await nodeWorkspaces({ store: inner }).load({
      path: root,
    });

    for (const [stage, store] of [
      ["listEntries only", minimal],
      ["pages without totals", paging],
      ["pages with totals", counted],
    ] as const) {
      const hub = nodeWorkspaces({ store });
      const workspace = await hub.open(registered.id);
      expect((await workspace.summary()).fileCount, stage).toBe(3);
      const catalog = new WorkspaceCatalog(store, () => undefined);
      const page = await catalog.listEntriesPage(registered.id, {
        limit: 2,
        type: "file",
      });
      expect(
        page.items.length,
        `${stage}: one page of files`
      ).toBeLessThanOrEqual(2);
      await hub.closeAll();
    }
    const fallback = new WorkspaceCatalog(minimal, () => undefined);
    expect(
      paths(
        (await fallback.listEntriesPage(registered.id, { cursor: 1, limit: 2 }))
          .items
      ),
      "catalog pages a store without pages"
    ).toEqual(["b", "b/c.md"]);
    expect(
      (await fallback.listEntriesPage(registered.id, { type: "directory" }))
        .items.length,
      "filtered by type"
    ).toBe(1);
  });
});

describe("store reads", () => {
  function recorded(store: WorkspaceStore) {
    const attached: string[] = [];
    const workspaces = host({ store }).extend({
      applies: () => true,
      attach: ({ registration: record }) => {
        attached.push(record.id);
        return {};
      },
      name: "recorder",
    });
    return { attached, workspaces };
  }

  it("opens only the requested page of a list, and get() opens nothing", async () => {
    const store = new MemoryWorkspaceStore();
    const first = registrationRecord({
      createdAt: 1,
      path: newRoot("first"),
      sourceId: "src-first",
    });
    const second = registrationRecord({
      createdAt: 2,
      path: newRoot("second"),
    });
    await seed(store, first);
    await seed(store, second);
    const { attached, workspaces } = recorded(store);

    expect(await workspaces.get(first.id), "by id").toEqual(first);
    expect(
      await workspaces.get({ sourceId: "src-first" }),
      "by source"
    ).toEqual(first);
    expect(attached, "get opens nothing").toEqual([]);

    const page = await workspaces.list({ limit: 1 });
    expect([page.total, page.nextCursor], "page").toEqual([2, 1]);
    expect(attached, "first page").toEqual([first.id]);
    await workspaces.list({ cursor: page.nextCursor, limit: 1 });
    expect(attached, "second page").toEqual([first.id, second.id]);
    await workspaces.closeAll();
  });

  it("refuses a commit through a transaction view after the transaction ends", async () => {
    const store = new MemoryWorkspaceStore();
    const workspace = registrationRecord({ path: newRoot("ended") });
    const view = await store.transaction((inside) => Promise.resolve(inside));

    await expect(view.commit({ workspace })).rejects.toThrow(
      "This transaction has ended"
    );
    expect(await store.getWorkspace(workspace.id)).toBeNull();
  });
});

describe("change listeners", () => {
  it("gives each listener its own copy, keeps a commit safe from a throwing listener, and stops on unsubscribe", async () => {
    const reported: string[] = [];
    const hub = nodeWorkspaces({
      onError: (error) => {
        reported.push((error as Error).message);
      },
    });
    const received: string[] = [];
    hub.on("change", (change) => {
      Object.assign(change.entry, { path: "tampered" });
      throw new Error("sync listener failed");
    });
    hub.on("change", () => Promise.reject(new Error("async listener failed")));
    const stop = hub.on("change", (change) => {
      received.push(`${change.action} ${change.entry.path}`);
    });

    const root = await makeRoot({ "a.md": "a" });
    const workspace = await hub.load({ path: root });
    expect(received, "each listener sees the change").toEqual(["add a.md"]);
    expect(paths(await workspace.entries()), "tampering stays local").toEqual([
      "a.md",
    ]);
    await expect
      .poll(() => reported, { timeout: 2000 })
      .toEqual(["sync listener failed", "async listener failed"]);
    stop();
    await workspace.createFile({ path: "b.md", text: "b" });
    expect(received, "unsubscribed").toEqual(["add a.md"]);
    await hub.closeAll();
  });
});

describe("published schemas", () => {
  it("parses every record and event the SQLite store is handed", async () => {
    const events: WorkspaceEvent[] = [];
    const store = new SqliteWorkspaceStore({
      database: await sqlite.open(),
      onCommit: (_transaction, write) => {
        events.push(...(write.events ?? []));
        return Promise.resolve();
      },
      scope: "schemas",
    });
    const root = await makeRoot({ "a.md": "a\n", "dir/b.png": "b" });
    await symlink("a.md", join(root, "link"));
    const hub = nodeWorkspaces({ store });
    const workspace = await hub.load({ path: root });
    await workspace.rename("Renamed");
    await workspace.createFile({ path: "dir/c.md", text: "c\n" });
    const registration = await workspace.registration();
    const entries = await workspace.entries();
    await workspace.remove();

    expect(
      workspaceRegistrationSchema.parse(registration),
      "registration"
    ).toEqual(registration);
    expect(
      entries.map((entry) => workspaceEntrySchema.parse(entry)),
      "entries"
    ).toEqual(entries);
    expect(
      events.map((event) => workspaceEventSchema.parse(event).type),
      "events"
    ).toEqual([
      "workspace.created",
      "workspace.updated",
      "workspace.entries.changed",
      "workspace.removed",
    ]);
    expect(
      workspaceEventSchema.safeParse({
        ...events[2],
        added: [],
        changed: [],
        removed: [],
      }).success,
      "an entries change naming nothing"
    ).toBe(false);
    expect(
      workspaceEntrySchema.safeParse({
        ...entries[0],
        path: "../escape",
      }).success,
      "an entry outside the storage rules"
    ).toBe(false);
  });
});

describe("opening and closing", () => {
  it("shares one close, reopens after it, and keeps each source with the extension that loaded it", async () => {
    const shared = (
      kind: string
    ): WorkspaceExtension<Record<string, string>> => ({
      applies: (registration) => registration.source.kind === kind,
      identify: (ref) => ({
        name: kind,
        source: { kind, path: `shared:${ref[kind]}`, sourceId: null },
      }),
      name: kind,
      ref: kind,
      source: () => ({
        scan: () => Promise.resolve([]),
        watch: () => Promise.resolve(undefined),
      }),
    });
    const hub = new Workspaces({ observe: true }).extend(
      shared("alpha"),
      shared("beta")
    );
    const alpha = await hub.load({ alpha: "same" });

    const closes = [hub.close(alpha.id), hub.close(alpha.id)];
    const reopening = hub.open(alpha.id);
    await Promise.all(closes);
    const reopened = await reopening;
    expect(reopened, "open after a close is a new instance").not.toBe(alpha);
    expect(await hub.open(alpha.id), "then shared").toBe(reopened);
    await expect(
      hub.load({ beta: "same" }),
      "another extension over an open source"
    ).rejects.toThrow(WorkspaceSourceUnsupportedError);
    await hub.closeAll();
    await expect(
      hub.load({ beta: "same" }),
      "another extension over a closed source"
    ).rejects.toThrow(WorkspaceSourceUnsupportedError);
    expect(
      (await hub.load({ alpha: "same" })).id,
      "its own extension still loads it"
    ).toBe(alpha.id);
    await hub.closeAll();
  });

  it("reports listener failures to the console when no reporter is given", async () => {
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      const hub = new Workspaces().extend(memorySource({ "a.md": "a" }));
      hub.on("change", () => {
        throw new Error("listener broke");
      });
      await hub.load({ mem: "logged" });
      expect(
        errorSpy.mock.calls.map(([prefix, error]) => [
          prefix,
          (error as Error).message,
        ]),
        "logged"
      ).toEqual([["[workspaces]", "listener broke"]]);
      await hub.closeAll();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("supports pure listRegistrations, opt-in observe, reconcile: false, and Symbol.asyncDispose", async () => {
    const store = new MemoryWorkspaceStore();
    const watchCalls = vi.fn();
    const closedCalls = vi.fn();
    const scanCalls = vi.fn(() => Promise.resolve([]));
    const extension = {
      applies: () => true,
      identify: ({ mem }: { readonly mem: string }) => ({
        name: mem,
        source: { kind: "mem", path: `mem:${mem}`, sourceId: null },
      }),
      name: "mem",
      ref: "mem",
      source: () => ({
        scan: scanCalls,
        watch: (): Promise<StorageSubscription> => {
          watchCalls();
          return Promise.resolve({
            close: () => {
              closedCalls();
              return Promise.resolve();
            },
          });
        },
      }),
    };

    const stateless = new Workspaces({ store }).extend(extension);
    const loaded = await stateless.load({ mem: "one" });
    expect(watchCalls, "observe defaults to false").not.toHaveBeenCalled();
    expect(scanCalls, "initial load scans once").toHaveBeenCalledTimes(1);

    const regs = await stateless.listRegistrations();
    expect(
      regs.items.map((row) => row.id),
      "listRegistrations"
    ).toEqual([loaded.id]);
    expect(
      watchCalls,
      "listRegistrations starts no watcher"
    ).not.toHaveBeenCalled();

    await stateless.load({ mem: "one" }, { reconcile: false });
    expect(scanCalls, "reconcile: false skips scan").toHaveBeenCalledTimes(1);
    expect(
      watchCalls,
      "reconcile: false starts no watcher"
    ).not.toHaveBeenCalled();

    await stateless.open(loaded.id, { observe: true });
    expect(watchCalls, "open with observe: true watches").toHaveBeenCalledTimes(
      1
    );

    await stateless[Symbol.asyncDispose]();
    expect(
      closedCalls,
      "hub asyncDispose closes watchers"
    ).toHaveBeenCalledTimes(1);

    const reopened = await stateless.open(loaded.id, { observe: true });
    expect(watchCalls, "reopen with observe: true").toHaveBeenCalledTimes(2);
    await reopened[Symbol.asyncDispose]();
    expect(
      closedCalls,
      "workspace asyncDispose closes watcher"
    ).toHaveBeenCalledTimes(2);
  });
});

describe("change delivery", () => {
  it("publishes nothing when the catalog refuses a reconciliation", async () => {
    const scripted = scriptedMemory(
      new MemoryWorkspaceStore(),
      () => undefined
    );
    const workspace = await scripted.load();
    const before = await workspace.entries();
    const published = recordChanges(scripted.workspaces);
    scripted.set([directoryFacts("missing/child")]);

    await expect(workspace.refresh()).rejects.toThrow("Could not reconcile");
    expect(published).toEqual([]);
    expect(await workspace.entries()).toEqual(before);
  });

  it("publishes one commit's changes in order and honors an unsubscribe made mid-delivery", async () => {
    const scripted = scriptedMemory(
      new MemoryWorkspaceStore(),
      () => undefined
    );
    const workspace = await scripted.load();
    const seen: string[] = [];
    let stop = (): void => undefined;
    scripted.workspaces.on("change", ({ action, entry }) => {
      seen.push(`${action} ${entry.type}`);
      stop();
    });
    stop = scripted.workspaces.on("change", ({ action }) => {
      seen.push(`removed listener saw ${action}`);
    });
    scripted.set([
      { name: "empty", path: "empty", type: "socket" },
      { name: "pipe", path: "pipe", type: "pipe" },
    ]);

    await workspace.refresh();

    expect(seen).toEqual(["change socket", "add pipe"]);
  });

  it("publishes a save once and nothing for a no-op save, a conflict, a re-load or a failed scan", async () => {
    const { root, workspace, workspaces, files } = await hosted({
      "file.txt": "first",
    });
    const file = single(files);
    const published = recordChanges(workspaces);

    const saved = await workspace.save({
      expectedDigest: file.digest,
      fileId: file.id,
      text: "second",
    });
    expect(published, "save").toEqual([
      { action: "change", entry: single(await workspace.files()) },
    ]);
    published.length = 0;

    const digest = saved.kind === "saved" ? saved.snapshot.digest : "";
    await workspace.save({
      expectedDigest: digest,
      fileId: file.id,
      text: "second",
    });
    expect(
      (
        await workspace.save({
          expectedDigest: file.digest,
          fileId: file.id,
          text: "third",
        })
      ).kind
    ).toBe("conflict");
    await workspaces.load({ path: root });
    await rm(root, { recursive: true });
    expect((await workspace.refresh()).source.kind).toBe("unavailable");
    expect(published, "quiet operations").toEqual([]);
  });
});

describe("the injected clock", () => {
  it("stamps a removal event with the injected clock", async () => {
    const inner = new MemoryWorkspaceStore();
    const workspace = registrationRecord({ path: newRoot("clocked") });
    await seed(inner, workspace);
    const writes: WorkspaceStoreWrite[] = [];
    const workspaces = host({
      clock: () => 42_000,
      store: delegate(inner, {
        commit: (write) => {
          writes.push(write);
          return inner.commit(write);
        },
      }),
    });

    await workspaces.delete(workspace.id);

    expect(writes.flatMap((write) => write.events ?? [])).toEqual([
      expect.objectContaining({
        at: new Date(42_000).toISOString(),
        type: "workspace.removed",
        workspaceId: workspace.id,
      }),
    ]);
  });
});
