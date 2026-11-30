import { mkdir, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import {
  type Storage,
  StorageApplicationError,
  StorageConflictError,
} from "@foundry/core/storage";
import {
  casStorageChecks,
  coreStorageChecks,
  storageChecks,
} from "@foundry/core/testing";
import { sha256Hex } from "@foundry/lib/digest";
import {
  InvalidWorkspaceInputError,
  polling,
  directory as portableDirectory,
  scanDirectory,
  WorkspaceCatalog,
  type WorkspaceChange,
  type WorkspaceEntry,
  type WorkspaceFile,
  type WorkspaceFileSystem,
  WorkspaceSourceUnavailableError,
  type WorkspaceStoreWrite,
  Workspaces,
} from "@foundry/workspaces";
import { directory, nodeFileSystem } from "@foundry/workspaces/node";
import { MemoryWorkspaceStore } from "@foundry/workspaces/store/memory";
import { describe, expect, it } from "vitest";
import { catalogChange, fileAt, paths } from "./helpers/catalog";
import { makeRoot } from "./helpers/disk";
import { delegate } from "./helpers/host";
import {
  directoryEntry,
  fileEntry,
  newRoot,
  registration as registrationRecord,
} from "./helpers/records";

type Fault =
  | "tree-throws"
  | "tree-unavailable"
  | "tree-invalid"
  | "applied"
  | "conflict"
  | "conflict-binary"
  | "refused";

describe("a custom storage", () => {
  it("resolves a custom storage's refs, indexes its tree and reports its failures", async () => {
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
    const hub = new Workspaces({ observe: true }).extend(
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

describe("symlink-free confined storage", () => {
  it("passes coreStorageChecks and casStorageChecks with digest-only StorageConflictError", async () => {
    for (const check of [...coreStorageChecks, ...casStorageChecks]) {
      const files = new Map<string, Uint8Array>([
        ["/root/kept.txt", new TextEncoder().encode("original")],
        ["/root/nested/value.txt", new TextEncoder().encode("nested")],
      ]);
      const dirs = new Set<string>([
        "/",
        "/root",
        "/root/empty",
        "/root/nested",
      ]);
      const ensureParents = (target: string) => {
        const parts = target.split("/").filter(Boolean);
        let current = "";
        for (let index = 0; index < parts.length - 1; index += 1) {
          current += `/${parts[index]}`;
          dirs.add(current);
        }
      };
      let failDirRead = false;
      let failReplace = false;
      const storage: WorkspaceFileSystem & Storage = {
        capabilities: { confined: true },
        async createFile(path, bytes) {
          if (files.has(path) || dirs.has(path)) {
            throw Object.assign(new Error("exists"), { code: "EEXIST" });
          }
          files.set(path, new Uint8Array(bytes));
        },
        async lstat(path) {
          if (files.has(path)) {
            return { type: "file" };
          }
          if (dirs.has(path)) {
            return { type: "directory" };
          }
          throw Object.assign(new Error(`missing ${path}`), { code: "ENOENT" });
        },
        async readDirectory(path) {
          if (failDirRead) {
            failDirRead = false;
            throw new Error("directory read failed");
          }
          if (!dirs.has(path)) {
            throw Object.assign(new Error(`not a dir ${path}`), {
              code: "ENOTDIR",
            });
          }
          const prefix = path === "/" ? "/" : `${path}/`;
          const seen = new Map<string, "file" | "directory">();
          for (const dir of dirs) {
            if (dir !== path && dir.startsWith(prefix)) {
              const rest = dir.slice(prefix.length);
              if (rest && !rest.includes("/")) {
                seen.set(rest, "directory");
              }
            }
          }
          for (const file of files.keys()) {
            if (file.startsWith(prefix)) {
              const rest = file.slice(prefix.length);
              if (rest && !rest.includes("/")) {
                seen.set(rest, "file");
              }
            }
          }
          return [...seen.entries()].map(([name, type]) => ({ name, type }));
        },
        async readFile(path) {
          const bytes = files.get(path);
          if (bytes === undefined) {
            throw Object.assign(new Error(`missing ${path}`), {
              code: "ENOENT",
            });
          }
          return new Uint8Array(bytes);
        },
        async replaceFile(path, bytes, expectedDigest) {
          if (failReplace) {
            failReplace = false;
            throw new Error("replacement failed");
          }
          const current = files.get(path);
          if (current === undefined) {
            throw Object.assign(new Error(`missing ${path}`), {
              code: "ENOENT",
            });
          }
          if (expectedDigest !== undefined) {
            const currentDigest = await sha256Hex(current);
            if (currentDigest !== expectedDigest) {
              throw new StorageConflictError({ currentDigest });
            }
          }
          files.set(path, new Uint8Array(bytes));
        },
        separator: "/",
        async writeFile(path, content) {
          ensureParents(path);
          files.set(
            path,
            typeof content === "string"
              ? new TextEncoder().encode(content)
              : new Uint8Array(content)
          );
        },
      };
      await check.run({
        failNextDirectoryRead: () => {
          failDirRead = true;
        },
        failNextReplacement: () => {
          failReplace = true;
        },
        root: "/root",
        storage,
      });
    }
  });
});

function recordingCatalog() {
  const inner = new MemoryWorkspaceStore();
  const writes: WorkspaceStoreWrite[] = [];
  const published: WorkspaceChange[] = [];
  const catalog = new WorkspaceCatalog(
    delegate(inner, {
      commit: (write) => {
        writes.push(write);
        return inner.commit(write);
      },
    }),
    (batch) => {
      published.push(...batch);
    }
  );
  return { catalog, inner, published, writes };
}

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

  it("moves one File onto a path the same change frees", async () => {
    const { catalog } = recordingCatalog();
    const workspace = registrationRecord({ path: newRoot("freed") });
    const target = fileEntry(workspace.id, { path: "README.md" });
    const docs = directoryEntry(workspace.id, "docs");
    const traveller = fileEntry(workspace.id, { path: "docs/README.md" });
    await catalog.create({ entries: [target, docs, traveller], workspace });
    const arrived: WorkspaceFile = { ...traveller, path: "README.md" };

    expect(
      await catalog.applyChange({
        change: catalogChange({ deleted: [target], updated: [arrived] }),
        workspaceId: workspace.id,
      })
    ).toEqual({ kind: "committed" });
    expect(await catalog.listEntries(workspace.id)).toEqual([arrived, docs]);
  });

  it("writes, emits and publishes only what a change really changes", async () => {
    const { catalog, published, writes } = recordingCatalog();
    const workspace = registrationRecord({ path: newRoot("effect") });
    const kept = fileEntry(workspace.id, { path: "kept.md" });
    const edited = fileEntry(workspace.id, { path: "edited.md" });
    await catalog.create({ entries: [kept, edited], workspace });
    writes.length = 0;
    published.length = 0;
    const changed = { ...edited, bytes: 9 };

    await catalog.applyChange({
      change: catalogChange({ updated: [{ ...kept }] }),
      updatedAt: 9000,
      workspaceId: workspace.id,
    });
    await catalog.applyChange({
      change: catalogChange({
        deleted: [kept, edited],
        inserted: [{ ...kept }, changed],
      }),
      updatedAt: 9000,
      workspaceId: workspace.id,
    });

    expect(
      writes.map((write) => ({
        deleteEntries: write.deleteEntries,
        events: write.events?.map((event) => event.type),
        putEntries: write.putEntries,
        updatedAt: write.workspace?.updatedAt,
      }))
    ).toEqual([
      {
        deleteEntries: [],
        events: undefined,
        putEntries: [],
        updatedAt: workspace.updatedAt,
      },
      {
        deleteEntries: [],
        events: ["workspace.entries.changed"],
        putEntries: [changed],
        updatedAt: 9000,
      },
    ]);
    expect(published).toEqual([{ action: "change", entry: changed }]);
  });

  it("publishes a delete with the row as stored, not as the caller described it", async () => {
    const { catalog, published } = recordingCatalog();
    const workspace = registrationRecord({ path: newRoot("stored") });
    const file = fileEntry(workspace.id, { path: "README.md" });
    await catalog.create({ entries: [file], workspace });
    published.length = 0;

    await catalog.applyChange({
      change: catalogChange({ deleted: [{ ...file, bytes: 99 }] }),
      workspaceId: workspace.id,
    });

    expect(published).toEqual([{ action: "delete", entry: file }]);
  });

  it("refuses at registration a stored path that escapes the root", async () => {
    const root = await makeRoot({ "safe.md": "x" });
    const { catalog, inner } = recordingCatalog();
    const workspace = registrationRecord({ path: root });

    await expect(
      catalog.create({
        entries: [fileEntry(workspace.id, { path: "../evil.md" })],
        workspace,
      })
    ).rejects.toThrow("Invalid storage path");
    expect(await inner.getWorkspace(workspace.id)).toBeNull();
  });

  it("names the incumbent for a registration over a taken id, or a root and reference held by two", async () => {
    const { catalog, published, writes } = recordingCatalog();
    const incumbent = registrationRecord({ path: newRoot("incumbent") });
    await catalog.create({ entries: [], workspace: incumbent });
    const sourceId = crypto.randomUUID();
    const byReference = registrationRecord({
      path: newRoot("by-reference"),
      sourceId,
    });
    const contested = newRoot("contested");
    const byRoot = registrationRecord({ path: contested });
    await catalog.create({ entries: [], workspace: byReference });
    await catalog.create({ entries: [], workspace: byRoot });
    writes.length = 0;
    published.length = 0;

    expect(
      await catalog.create({
        entries: [directoryEntry(incumbent.id, "docs")],
        workspace: registrationRecord({
          id: incumbent.id,
          name: "elsewhere",
          path: newRoot("elsewhere"),
        }),
      }),
      "taken id"
    ).toEqual({ existingId: incumbent.id, kind: "workspace-exists" });
    expect(
      await catalog.create({
        entries: [],
        workspace: registrationRecord({ path: contested, sourceId }),
      }),
      "root wins over reference"
    ).toEqual({ existingId: byRoot.id, kind: "workspace-exists" });
    expect(writes).toEqual([]);
    expect(published).toEqual([]);
  });
});
