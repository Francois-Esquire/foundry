import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  StorageApplicationError,
  StorageConflictError,
  type StorageSubscription,
} from "@foundry/core/storage";
import { storageChecks } from "@foundry/core/testing/storage";
import { sha256Hex } from "@foundry/lib/digest";
import { ReentrantCallError } from "@foundry/lib/turns";
import {
  type CapabilitiesOf,
  InvalidWorkspaceInputError,
  type ObservedFacts,
  polling,
  directory as portableDirectory,
  scanDirectory,
  WorkspaceCatalog,
  type WorkspaceChange,
  type WorkspaceEntry,
  type WorkspaceEntryId,
  type WorkspaceEvent,
  type WorkspaceExtension,
  type WorkspaceFile,
  WorkspaceFileNotFoundError,
  type WorkspaceFileSystem,
  type WorkspaceId,
  WorkspaceNotFoundError,
  type WorkspaceRegistration,
  type WorkspaceSourceAdapter,
  WorkspaceSourceUnavailableError,
  WorkspaceSourceUnsupportedError,
  type WorkspaceStore,
  type WorkspaceStoreWrite,
  Workspaces,
  type WriteOutcome,
} from "@foundry/workspaces";
import {
  directory,
  directorySource,
  nodeFileSystem,
  workspaces as nodeWorkspaces,
} from "@foundry/workspaces/node";
import { git } from "@foundry/workspaces/node/git";
import { nodeObserver } from "@foundry/workspaces/node/watch";
import {
  workspaceEntrySchema,
  workspaceEventSchema,
  workspaceRegistrationSchema,
} from "@foundry/workspaces/schema";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import {
  SqliteWorkspaceStore,
  type WorkspaceDatabase,
} from "@foundry/workspaces/store/sqlite";
import {
  describeWorkspaceStore,
  type RecordingWorkspaceStores,
} from "@foundry/workspaces/testing";
import { asc, sql } from "drizzle-orm";
import {
  integer,
  sqliteTable,
  text as textColumn,
} from "drizzle-orm/sqlite-core";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { makeRoot, tempDirectory, writeTree } from "./helpers/disk";
import { makeRepository, runGit } from "./helpers/git";
import {
  delegate,
  digestOf,
  directoryFacts,
  filePaths,
  host,
  hosted,
  idAt,
  memory,
  recordChanges,
  scriptedMemory,
  one as single,
} from "./helpers/host";
import {
  fileEntry,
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

const paths = (entries: readonly WorkspaceEntry[]) =>
  entries.map((entry) => entry.path);

function fileAt(files: readonly WorkspaceEntry[], path: string): WorkspaceFile {
  const found = files.find((entry) => entry.path === path);
  if (found?.type !== "file") {
    throw new Error(`no file at ${path}`);
  }
  return found;
}

function changes(hub: { on: Workspaces["on"] }) {
  const seen: WorkspaceChange[] = [];
  const waiters: {
    readonly match: (change: WorkspaceChange) => boolean;
    readonly resolve: (change: WorkspaceChange) => void;
  }[] = [];
  hub.on("change", (change) => {
    seen.push(change);
    for (const waiter of [...waiters]) {
      if (waiter.match(change)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(change);
      }
    }
  });
  return {
    next(
      action: WorkspaceChange["action"],
      path: string
    ): Promise<WorkspaceChange> {
      const { promise, resolve } = Promise.withResolvers<WorkspaceChange>();
      waiters.push({
        match: (change) =>
          change.action === action && change.entry.path === path,
        resolve,
      });
      return promise;
    },
    seen,
  };
}

describe.each(stores)("workspaces on the %s store", (_, open) => {
  it("are loaded, read, edited, watched, branched, committed, listed and removed", async () => {
    const store = await open();
    const clock = steppingClock();
    const hub = nodeWorkspaces({ clock, store }).extend(git());
    const observed = changes(hub);

    const notesRoot = await makeRoot({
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
    const repoRoot = await makeRepository({
      "pkg/lib/index.ts": "export const lib = 1;\n",
      "README.md": "repo\n",
      "src/app.ts": "export const app = 1;\n",
    });

    const notes = await hub.load({ path: notesRoot });
    const repo = await hub.load({ path: repoRoot });
    const nested = await hub.load({ path: join(repoRoot, "pkg") });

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
    expect((await notes.registration()).name, "rename persisted").toBe("Notes");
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
    expect((await repo.git?.status())?.kind, "status kind").toBe("repository");
    expect(await repo.git?.status(), "edited repository").toMatchObject({
      paths: [
        {
          path: "pkg/lib/next.ts",
          staged: true,
          unstaged: false,
          untracked: false,
        },
        { path: "src/app.ts", staged: false, unstaged: true, untracked: false },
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
      ".git",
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
    await expect(notes.read(cafeId), "read an entry that left").rejects.toThrow(
      WorkspaceFileNotFoundError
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

function memorySource(
  files: Record<string, string>
): WorkspaceExtension<{ readonly mem: string }> {
  return {
    applies: (registration) => registration.source.kind === "mem",
    identify: ({ mem }) => ({
      name: mem,
      source: { kind: "mem", path: `mem:${mem}`, sourceId: mem },
    }),
    name: "mem",
    ref: "mem",
    source: () => ({
      scan: () =>
        Promise.all(
          Object.entries(files).map(async ([path, text]) => ({
            bytes: new TextEncoder().encode(text).byteLength,
            digest: await sha256Hex(text),
            extension: "md",
            kind: "document" as const,
            mime: "text/markdown",
            name: path,
            path,
            type: "file" as const,
          }))
        ),
    }),
  };
}

describe("refusals", () => {
  it("refuse bad input, unknown records and unsupported operations", async () => {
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

describe("a source that goes away", () => {
  it("keeps its catalog, reports the source and can still be removed", async () => {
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

type Fault =
  | "tree-throws"
  | "tree-unavailable"
  | "tree-invalid"
  | "applied"
  | "conflict"
  | "conflict-binary"
  | "refused";

describe("a custom storage", () => {
  it("resolves its own refs, indexes its own tree and reports its own failures", async () => {
    const alphaRoot = await makeRoot({
      "data.bin": "raw",
      "docs/a.md": "alpha\n",
    });
    const betaRoot = await makeRoot({ "b.md": "beta\n" });
    const roots: Readonly<Record<string, string>> = {
      alpha: alphaRoot,
      beta: betaRoot,
    };
    let fault: Fault | undefined;
    const filesystem: WorkspaceFileSystem<{ readonly project: string }> = {
      ...nodeFileSystem,
      async createFile(path, bytes) {
        if (fault === "applied") {
          await nodeFileSystem.createFile(path, bytes);
          throw new StorageApplicationError("queued");
        }
        if (fault === "refused") {
          throw Object.assign(new Error("denied"), { code: "EACCES" });
        }
        await nodeFileSystem.createFile(path, bytes);
      },
      reference: "project",
      async replaceFile(path, bytes, expected) {
        if (fault === "applied") {
          throw new StorageApplicationError("queued");
        }
        if (fault === "conflict") {
          throw new StorageConflictError(new TextEncoder().encode("theirs\n"));
        }
        if (fault === "conflict-binary") {
          throw new StorageConflictError(new Uint8Array([0xff, 0xfe]));
        }
        if (fault === "refused") {
          throw new Error("disk full");
        }
        await nodeFileSystem.replaceFile(path, bytes, expected);
      },
      resolve: async ({ project }) => {
        const path = roots[project];
        if (path === undefined) {
          throw new InvalidWorkspaceInputError(`unknown project ${project}`);
        }
        return { name: `Project ${project}`, path, sourceId: project };
      },
      async tree(root) {
        if (fault === "tree-throws") {
          throw new Error("index offline");
        }
        if (fault === "tree-unavailable") {
          throw new WorkspaceSourceUnavailableError("index gone", {
            issue: "unavailable",
          });
        }
        if (fault === "tree-invalid") {
          return { "a/b.md": { type: "directory" } };
        }
        const facts = await scanDirectory(nodeFileSystem, root);
        return Object.fromEntries(
          facts.map((fact) => [
            fact.path,
            fact.type === "file"
              ? {
                  bytes: fact.bytes,
                  digest: fact.digest,
                  mime: fact.path.endsWith(".bin") ? "text/plain" : null,
                  type: "file" as const,
                }
              : { type: "directory" as const },
          ])
        );
      },
    };
    const hub = new Workspaces().extend(
      portableDirectory({
        filesystem,
        observer: polling(60_000),
        source: "bucket",
      })
    );

    const alpha = await hub.load({ project: "alpha" });
    expect(
      await alpha.registration(),
      "identity from the resolver"
    ).toMatchObject({
      name: "Project alpha",
      source: { kind: "bucket", path: alphaRoot, sourceId: "alpha" },
    });
    expect(
      await hub.get({ sourceId: "alpha" }),
      "get by source id"
    ).toMatchObject({
      id: alpha.id,
    });
    await expect(
      hub.load({ project: "gamma" }),
      "an unknown project"
    ).rejects.toThrow("unknown project gamma");
    const files = await alpha.files();
    const data = fileAt(files, "data.bin");
    expect(data.mime, "mime from the index").toBe("text/plain");
    expect(await alpha.read(data.id), "text by index mime").toMatchObject({
      kind: "text",
      text: "raw",
    });
    const doc = fileAt(files, "docs/a.md");

    const writes: readonly (readonly [
      Fault,
      () => Promise<unknown>,
      unknown,
    ])[] = [
      [
        "applied",
        () =>
          alpha.save({
            expectedDigest: doc.digest,
            fileId: doc.id,
            text: "queued\n",
          }),
        { application: "pending", catalog: "refresh-required", kind: "saved" },
      ],
      [
        "conflict",
        () =>
          alpha.save({
            expectedDigest: doc.digest,
            fileId: doc.id,
            text: "mine\n",
          }),
        { current: { bytes: 7, text: "theirs\n" }, kind: "conflict" },
      ],
      [
        "conflict-binary",
        () =>
          alpha.save({
            expectedDigest: doc.digest,
            fileId: doc.id,
            text: "mine\n",
          }),
        { kind: "stale", reason: "File is no longer UTF-8 text" },
      ],
      [
        "refused",
        () =>
          alpha.save({
            expectedDigest: doc.digest,
            fileId: doc.id,
            text: "mine\n",
          }),
        { kind: "failed", reason: "Could not save docs/a.md (Error)" },
      ],
      [
        "applied",
        () => alpha.createFile({ path: "docs/queued.md", text: "q\n" }),
        { application: "pending", catalog: "refresh-required", kind: "saved" },
      ],
      [
        "refused",
        () => alpha.createFile({ path: "docs/denied.md", text: "d\n" }),
        { kind: "failed", reason: "Could not create docs/denied.md (EACCES)" },
      ],
    ];
    for (const [mode, attempt, expected] of writes) {
      fault = mode;
      expect(await attempt(), `write when ${mode}`).toMatchObject(
        expected as object
      );
    }
    fault = undefined;
    expect(
      await readFile(join(alphaRoot, "docs/a.md"), "utf8"),
      "faulted saves leave the file"
    ).toBe("alpha\n");

    const scans: readonly (readonly [Fault, unknown])[] = [
      [
        "tree-throws",
        { kind: "scan-failed", reason: "Could not read the Workspace tree" },
      ],
      ["tree-unavailable", { kind: "unavailable", reason: "index gone" }],
      ["tree-invalid", { kind: "scan-failed", reason: "Invalid source tree" }],
    ];
    for (const [mode, expected] of scans) {
      fault = mode;
      expect((await alpha.refresh()).source, `refresh when ${mode}`).toEqual(
        expected
      );
    }
    fault = "tree-unavailable";
    await expect(
      hub.load({ project: "alpha" }),
      "a re-add while the source is unavailable"
    ).rejects.toThrow(WorkspaceSourceUnavailableError);
    fault = undefined;
    expect(paths((await alpha.refresh()).entries), "recovered refresh").toEqual(
      ["data.bin", "docs", "docs/a.md", "docs/queued.md"]
    );

    const { createFile: _create, ...withoutCreate } = nodeFileSystem;
    const plain = new Workspaces().extend(
      directory({ filesystem: withoutCreate })
    );
    const beta = await plain.load({ path: betaRoot });
    expect(
      await beta.createFile({ path: "c.md", text: "c" }),
      "storage without creation"
    ).toEqual({
      kind: "failed",
      reason: "This storage does not support file creation",
    });
    expect(beta.root, "default ref").toBe(betaRoot);
    const pathless = new Workspaces().extend(
      portableDirectory<{ readonly key: string }>({
        filesystem: { ...withoutCreate, reference: "key" },
      })
    );
    await expect(
      pathless.load({ key: "k" }),
      "a ref with no path and no resolver"
    ).rejects.toThrow("A directory ref needs a path or a filesystem resolver");
    await hub.closeAll();
    await plain.closeAll();
  });
});

describe("extensions", () => {
  it("compose in order, start and stop around each open, and unwind a failed start", async () => {
    const events: string[] = [];
    const reported: string[] = [];
    const tag = Symbol("tag");
    const failing: { start: boolean } = { start: false };
    const hub = new Workspaces({
      onError: (error) => {
        reported.push((error as Error).message);
      },
    })
      .extend(memorySource({ "a.md": "a" }))
      .extend({
        applies: () => true,
        attach: ({ registration }) => ({
          capabilities: { [tag]: registration.name, label: "first" },
          start: () => {
            events.push("first:start");
          },
          stop: () => {
            events.push("first:stop");
            if (failing.start) {
              throw new Error("first stop failed");
            }
          },
        }),
        name: "first",
      })
      .extend({
        applies: () => true,
        attach: ({ capabilities }) => ({
          capabilities: { seen: `saw ${String(capabilities.label)}` },
          start: () => {
            events.push("second:start");
            if (failing.start) {
              throw new Error("second start failed");
            }
          },
          stop: () => {
            events.push("second:stop");
          },
        }),
        name: "second",
      })
      .extend({ applies: () => false, name: "inert", ref: "mem" });

    const one = await hub.load({ mem: "one" });
    expect(one.seen, "later sees earlier").toBe("saw first");
    expect(Reflect.get(one, tag), "symbol capability").toBe("one");
    expect(events, "started").toEqual(["first:start", "second:start"]);
    await hub.close(one.id);
    await hub.close(one.id);
    expect(events.slice(2), "stopped in reverse").toEqual([
      "second:stop",
      "first:stop",
    ]);
    const reopened = await hub.open(one.id);
    expect(reopened, "reopen builds a new instance").not.toBe(one);
    await hub.closeAll();

    events.length = 0;
    failing.start = true;
    await expect(hub.load({ mem: "two" }), "failed start").rejects.toThrow(
      "second start failed"
    );
    expect(events, "unwound").toEqual([
      "first:start",
      "second:start",
      "second:stop",
      "first:stop",
    ]);
    expect(reported, "cleanup failure reported").toEqual(["first stop failed"]);
    expect(
      (await hub.get({ path: "mem:two" }))?.name,
      "the failed open stays registered"
    ).toBe("two");
  });

  it("let a start hook close or remove its own workspace, and refuse a bare close", async () => {
    const store = new MemoryWorkspaceStore();
    const stops: string[] = [];
    let mode: "close" | "remove" | "bare" | undefined;
    const hub: Workspaces<
      [ReturnType<typeof memorySource>, WorkspaceExtension]
    > = new Workspaces({ store }).extend(memorySource({})).extend({
      applies: () => true,
      attach: () => ({
        start: async (workspace) => {
          const action = mode;
          mode = undefined;
          if (action === "close") {
            await workspace.close();
          } else if (action === "remove") {
            await workspace.remove();
          } else if (action === "bare") {
            await hub.close(workspace.id);
          }
        },
        stop: (workspace) => {
          stops.push(workspace.source.path);
        },
      }),
      name: "self",
    });

    mode = "close";
    const closed = await hub.load({ mem: "closed" });
    expect(stops, "closed from start").toEqual(["mem:closed"]);
    expect(await hub.open(closed.id), "reopens").not.toBe(closed);

    mode = "remove";
    const removed = await hub.load({ mem: "removed" });
    expect(stops, "removed from start").toEqual(["mem:closed", "mem:removed"]);
    await expect(hub.open(removed.id), "gone").rejects.toThrow(
      WorkspaceNotFoundError
    );

    mode = "bare";
    await expect(hub.load({ mem: "bare" }), "bare close").rejects.toThrow(
      ReentrantCallError
    );
    await hub.closeAll();
  });
});

describe("races", () => {
  it.each(stores)("settle one winner on the %s store", async (_, open) => {
    const store = await open();
    const root = await makeRoot({ "a.md": "a\n" });
    const left = nodeWorkspaces({ store });
    const right = nodeWorkspaces({ store });

    const [one, two, three] = await Promise.all([
      left.load({ path: root }),
      left.load({ path: root }),
      right.load({ path: root }),
    ]);
    expect(one, "one instance per hub").toBe(two);
    expect(three.id, "one registration across hubs").toBe(one.id);
    expect((await left.list()).items.length, "registered once").toBe(1);

    const created = await Promise.all(
      ["first\n", "second\n", "third\n"].map((text) =>
        one.createFile({ path: "race.md", text })
      )
    );
    expect(
      created.filter((outcome) => outcome.kind === "saved").length,
      "one creation wins"
    ).toBe(1);

    const file = fileAt(await one.files(), "a.md");
    const saves = await Promise.all(
      ["x\n", "y\n"].map((text) =>
        one.save({ expectedDigest: file.digest, fileId: file.id, text })
      )
    );
    expect(
      saves.map((outcome) => outcome.kind).sort(),
      "one save wins"
    ).toEqual(["conflict", "saved"]);

    const [removal, refreshed] = await Promise.allSettled([
      three.remove(),
      one.refresh(),
    ]);
    expect(removal.status, "removal").toBe("fulfilled");
    expect(
      refreshed.status === "rejected" ? refreshed.reason : null,
      "a refresh racing a removal"
    ).toBeInstanceOf(WorkspaceNotFoundError);
    await Promise.all([left.closeAll(), right.closeAll()]);
  });
});

describe("stores beside the catalog", () => {
  it("count and page through a store that offers only the required reads", async () => {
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

  it("reports a save the catalog could not record, and recovers on refresh", async () => {
    const inner = new MemoryWorkspaceStore();
    const failing: { commits: boolean } = { commits: false };
    const store: WorkspaceStore = {
      ...minimalOver(inner),
      commit: (write) =>
        failing.commits
          ? Promise.reject(new Error("store offline"))
          : inner.commit(write),
    };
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

function minimalOver(inner: WorkspaceStore): WorkspaceStore {
  return {
    commit: (write) => inner.commit(write),
    getEntry: (workspaceId, entryId) => inner.getEntry(workspaceId, entryId),
    getWorkspace: (selector) => inner.getWorkspace(selector),
    listEntries: (workspaceId) => inner.listEntries(workspaceId),
    listWorkspaces: (input) => inner.listWorkspaces(input),
  };
}

describe("change listeners", () => {
  it("get their own copy, cannot break a commit, and stop on unsubscribe", async () => {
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

describe("the Node watcher", () => {
  it("falls back to polling when the root cannot be watched", async () => {
    vi.useFakeTimers();
    try {
      const signals: string[] = [];
      const subscription = await nodeObserver.watch(
        join(await tempDirectory("watch"), "missing"),
        () => {
          signals.push("changed");
        },
        (error) => {
          signals.push(`failed ${(error as { code?: string }).code}`);
        }
      );
      await vi.advanceTimersByTimeAsync(1000);
      expect(signals, "polled after failing").toEqual([
        "failed ENOENT",
        "changed",
      ]);
      await subscription.close();
      await vi.advanceTimersByTimeAsync(5000);
      expect(signals.length, "closed").toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("what a directory scan includes", () => {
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
});

describe("published schemas", () => {
  it("describe every record and event the SQLite store is handed", async () => {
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

describeWorkspaceStore(
  "MemoryWorkspaceStore",
  () => {
    const scoped = new Map<string, MemoryWorkspaceStore>();
    return (scope) => {
      const store = scoped.get(scope) ?? new MemoryWorkspaceStore();
      scoped.set(scope, store);
      return store;
    };
  },
  { hooked: false }
);

const recordedEvents = sqliteTable("recorded_events", {
  payload: textColumn("payload", { mode: "json" })
    .$type<WorkspaceEvent>()
    .notNull(),
  seq: integer("seq").primaryKey({ autoIncrement: true }),
});

async function recordingStores(
  database: WorkspaceDatabase
): Promise<RecordingWorkspaceStores> {
  await database.run(
    sql`CREATE TABLE "recorded_events" ("seq" integer PRIMARY KEY AUTOINCREMENT, "payload" text NOT NULL)`
  );
  const failing: { next: boolean } = { next: false };
  return {
    failNextCommit: () => {
      failing.next = true;
    },
    recorded: async () =>
      (
        await database
          .select()
          .from(recordedEvents)
          .orderBy(asc(recordedEvents.seq))
      ).map((row) => row.payload),
    stores: (scope) =>
      new SqliteWorkspaceStore({
        database,
        onCommit: async (transaction, write) => {
          for (const payload of write.events ?? []) {
            await transaction.insert(recordedEvents).values({ payload });
          }
          if (failing.next) {
            failing.next = false;
            throw new Error("host refused the commit");
          }
        },
        scope,
      }),
  };
}

for (const location of ["memory", "file"] as const) {
  const databases = libsqlDatabases(location);
  describeWorkspaceStore(
    `SqliteWorkspaceStore on libSQL (${location})`,
    async () => {
      const database = await databases.open();
      return (scope) => new SqliteWorkspaceStore({ database, scope });
    },
    {
      hooked: true,
      recording: async () => recordingStores(await databases.open()),
    }
  );
}

describe("opening and closing", () => {
  it("share one close, reopen after it, and keep each source with the extension that loaded it", async () => {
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
    const hub = new Workspaces().extend(shared("alpha"), shared("beta"));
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

  it("report listener failures to the console when no reporter is given", async () => {
    const logged: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };
    try {
      const hub = new Workspaces().extend(memorySource({ "a.md": "a" }));
      hub.on("change", () => {
        throw new Error("listener broke");
      });
      await hub.load({ mem: "logged" });
      expect(
        logged.map(([prefix, error]) => [prefix, (error as Error).message]),
        "logged"
      ).toEqual([["[workspaces]", "listener broke"]]);
      await hub.closeAll();
    } finally {
      console.error = original;
    }
  });
});

describe.skipIf(process.getuid?.() === 0)("permissions", () => {
  it("report what the source refuses to show, and recover once it allows it", async () => {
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
    await chmod(join(root, "locked"), 0o555);
    const b = fileAt(await workspace.files(), "locked/b.md");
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

describe("the Node file system as storage", () => {
  for (const check of storageChecks) {
    it(check.name, async () => {
      const root = await makeRoot({
        "kept.txt": "original",
        "nested/value.txt": "nested",
      });
      await mkdir(join(root, "empty"));
      await symlink("kept.txt", join(root, "link"));
      const failing: { read: boolean; replace: boolean } = {
        read: false,
        replace: false,
      };
      await check.run({
        failNextDirectoryRead: () => {
          failing.read = true;
        },
        failNextReplacement: () => {
          failing.replace = true;
        },
        root,
        storage: {
          ...nodeFileSystem,
          readDirectory: (path) => {
            if (failing.read) {
              failing.read = false;
              return Promise.reject(new Error("readdir failed"));
            }
            return nodeFileSystem.readDirectory(path);
          },
          replaceFile: (path, bytes, expected) => {
            if (failing.replace) {
              failing.replace = false;
              return Promise.reject(new Error("rename failed"));
            }
            return nodeFileSystem.replaceFile(path, bytes, expected);
          },
        },
      });
    });
  }
});

describe("a catalog composed by hand", () => {
  it("refuses entries that are not the workspace's to change", async () => {
    const store = new MemoryWorkspaceStore();
    const catalog = new WorkspaceCatalog(store, () => undefined);
    const mine = registrationRecord({ path: newRoot("mine") });
    const theirs = registrationRecord({ path: newRoot("theirs") });
    const held = fileEntry(mine.id, { path: "held.md" });
    expect(
      await catalog.create({ entries: [held], workspace: mine }),
      "created"
    ).toEqual({ kind: "committed" });
    await expect(
      catalog.create({
        entries: [fileEntry(mine.id, { path: "x.md" })],
        workspace: theirs,
      }),
      "foreign entries at creation"
    ).rejects.toThrow(`does not belong to ${theirs.id}`);

    const change = (
      deleted: readonly WorkspaceEntry[],
      updated: readonly WorkspaceEntry[],
      inserted: readonly WorkspaceEntry[]
    ) =>
      catalog.applyChange({
        change: { deleted, inserted, updated },
        workspaceId: mine.id,
      });
    const stranger = fileEntry(mine.id, { path: "stranger.md" });
    const refusals: readonly (readonly [string, Promise<unknown>])[] = [
      ["delete an entry it does not hold", change([stranger], [], [])],
      ["update an entry it does not hold", change([], [stranger], [])],
      [
        "insert an entry of another workspace",
        change([], [], [fileEntry(theirs.id, { path: "y.md" })]),
      ],
      ["insert over a held id", change([], [], [{ ...held, path: "z.md" }])],
      [
        "leave a file without its directory",
        change([], [], [fileEntry(mine.id, { path: "no/parent.md" })]),
      ],
    ];
    for (const [stage, refused] of refusals) {
      expect(await refused, stage).toMatchObject({ kind: "conflict" });
    }
    expect(paths(await store.listEntries(mine.id)), "nothing changed").toEqual([
      "held.md",
    ]);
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

describe("change delivery", () => {
  it("publishes nothing when the registration commit fails", async () => {
    const store = delegate(new MemoryWorkspaceStore(), {
      commit: () => Promise.reject(new Error("refused")),
    });
    const scripted = scriptedMemory(store, () => undefined);
    const published = recordChanges(scripted.workspaces);

    await expect(scripted.load()).rejects.toThrow("refused");
    expect(published).toEqual([]);
  });

  it("isolates listener errors and payload mutation from the catalog and other listeners", async () => {
    const store = new MemoryWorkspaceStore();
    const errors: unknown[] = [];
    const asyncReported = Promise.withResolvers<void>();
    const scripted = scriptedMemory(store, (error) => {
      errors.push(error);
      if ((error as Error).message === "async listener") {
        asyncReported.resolve();
      }
    });
    scripted.workspaces.on("change", () => {
      throw new Error("sync listener");
    });
    scripted.workspaces.on("change", () =>
      Promise.reject(new Error("async listener"))
    );
    scripted.workspaces.on("change", ({ entry }) => {
      Object.assign(entry, { updatedAt: 0 });
    });
    const published = recordChanges(scripted.workspaces);

    const workspace = await scripted.load();
    await asyncReported.promise;

    expect(published).toEqual(
      (await store.listEntries(workspace.id)).map((entry) => ({
        action: "add",
        entry,
      }))
    );
    expect(published[0]?.entry.updatedAt).toBeGreaterThan(0);
    expect(errors).toEqual([
      new Error("sync listener"),
      new Error("async listener"),
    ]);
  });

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

describe("freshness and the clock", () => {
  it("advances freshness strictly under a stopped clock and leaves an untouched catalog identical", async () => {
    const { workspace, before } = await hosted(
      { "README.md": "first" },
      { clock: () => 1000 }
    );
    const first = await workspace.refresh();
    const second = await workspace.refresh();

    expect(first.entries, "untouched").toEqual(before);
    expect(
      [first.workspace.lastReconciledAt, second.workspace.lastReconciledAt],
      "strictly advancing"
    ).toEqual([1001, 1002]);
    expect(second.workspace.updatedAt, "no change, no update").toBe(1000);

    const file = single(await workspace.files());
    await workspace.save({
      expectedDigest: file.digest,
      fileId: file.id,
      text: "second",
    });
    expect(single(await workspace.files()).updatedAt, "save after").toBe(1003);
  });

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

describe("extension composition", () => {
  it("lets a later extension see earlier capabilities and refuses collisions and class instances", async () => {
    const root = await makeRoot({ "README.md": "hello" });
    const labelled = await host()
      .extend({
        applies: () => true,
        attach: ({ capabilities }) => ({
          capabilities: { label: `dir:${String(capabilities.root)}` },
        }),
        name: "labelled",
      })
      .load({ path: root });
    expect(labelled, "sees root").toHaveProperty("label", `dir:${root}`);

    class Greeter {
      readonly greeting = "hi";
    }
    for (const capabilities of [
      { refresh: "nope" },
      { root: "again" },
      new Greeter(),
    ]) {
      await expect(
        host()
          .extend({
            applies: () => true,
            attach: () => ({ capabilities }),
            name: "colliding",
          })
          .load({ path: await makeRoot({}) }),
        JSON.stringify(capabilities)
      ).rejects.toBeInstanceOf(InvalidWorkspaceInputError);
    }
  });

  it("skips an extension that names a ref it cannot identify", async () => {
    const root = await makeRoot({ "README.md": "hello" });
    const workspaces = new Workspaces()
      .extend({ applies: () => true, name: "lifecycle-only", ref: "path" })
      .extend(directory());

    expect((await workspaces.load({ path: root })).root).toBe(root);
    await workspaces.closeAll();
  });

  it("calls a class-based source adapter with its own receiver", async () => {
    class StatefulAdapter implements WorkspaceSourceAdapter {
      readonly files = new Map<string, string>([["a.txt", "before"]]);
      readonly calls: string[] = [];

      async scan(): Promise<readonly ObservedFacts[]> {
        return Promise.all(
          [...this.files].map(async ([path, text]) => ({
            bytes: new TextEncoder().encode(text).byteLength,
            digest: await digestOf(text),
            extension: "txt",
            kind: "document" as const,
            mime: "text/plain",
            name: path,
            path,
            type: "file" as const,
          }))
        );
      }

      watch(): Promise<StorageSubscription> {
        this.calls.push("watch");
        return Promise.resolve({ close: () => Promise.resolve() });
      }

      writeFile(
        target: WorkspaceFile,
        bytes: Uint8Array
      ): Promise<WriteOutcome> {
        this.files.set(target.path, new TextDecoder().decode(bytes));
        return Promise.resolve({ kind: "written" });
      }

      insertFile(path: string, bytes: Uint8Array): Promise<WriteOutcome> {
        this.files.set(path, new TextDecoder().decode(bytes));
        return Promise.resolve({ kind: "written" });
      }
    }
    const adapter = new StatefulAdapter();
    const workspaces = new Workspaces().extend(memory(() => adapter));

    const workspace = await workspaces.load({ memory: "stateful" });
    const file = single(await workspace.files());
    await workspace.save({
      expectedDigest: file.digest,
      fileId: file.id,
      text: "after",
    });
    await workspace.createFile({ path: "b.txt", text: "created" });

    expect(adapter.calls).toEqual(["watch"]);
    expect(Object.fromEntries(adapter.files)).toEqual({
      "a.txt": "after",
      "b.txt": "created",
    });
    await workspaces.closeAll();
  });

  it("types a conditional extension's capabilities as optional and keeps a capability union intact", async () => {
    const workspaces = new Workspaces().extend(memory()).extend({
      applies: (record: WorkspaceRegistration) => record.source.kind === "x",
      attach: () => ({
        capabilities: { token: "t" } as { readonly token: string },
      }),
      name: "conditional",
    });
    const loaded = await workspaces.load({ memory: "plain" });
    const [listed] = (await workspaces.list()).items;
    expectTypeOf(loaded.token).toEqualTypeOf<string | undefined>();
    expectTypeOf(listed?.token).toEqualTypeOf<string | undefined>();
    expect(loaded.token).toBeUndefined();

    const either: WorkspaceExtension<
      never,
      unknown,
      { readonly alpha: string } | { readonly beta: number },
      true
    > = {
      applies: () => true,
      attach: () => ({ capabilities: { alpha: "a" } }),
      name: "either",
    };
    expectTypeOf<CapabilitiesOf<[typeof either]>>().toEqualTypeOf<
      { readonly alpha: string } | { readonly beta: number }
    >();
    const required: WorkspaceExtension<
      never,
      unknown,
      { readonly token: string }
    > = {
      applies: () => true,
      // @ts-expect-error -- a required capability must be returned by attach()
      attach: () => ({}),
      name: "missing-required",
    };
    expect([either.name, required.name]).toEqual([
      "either",
      "missing-required",
    ]);
    await workspaces.closeAll();
  });
});
