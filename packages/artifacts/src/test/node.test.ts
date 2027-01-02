import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  ArtifactApplicationError,
  ArtifactNotFoundError,
  Artifacts,
  type ContentResolved,
  type EntryInputs,
} from "@foundry/artifacts";
import {
  ARTIFACT_CONFLICTS_DIRECTORY,
  type ArtifactDiskConflict,
  type ArtifactFileChange,
  type ArtifactFileMutation,
  type ArtifactFileSystem,
  type ArtifactFileSystemOptions,
  artifactFileSystem,
  artifactFileWatcher,
  blobFiles,
  JsonArtifactStore,
  nodeFileReader,
  projectionMatches,
  stageProjection,
  trackedArtifactFiles,
} from "@foundry/artifacts/node";
import type { ArtifactStore } from "@foundry/artifacts/store";
import { interceptCommits } from "@foundry/artifacts/testing";
import { StorageConflictError } from "@foundry/core/storage";
import { sha256Hex } from "@foundry/lib/digest";
import { byCodeUnit } from "@foundry/lib/ordering";
import { ReentrantCallError } from "@foundry/lib/turns";
import {
  scanDirectory,
  type WorkspaceChange,
  WorkspaceSourceUnavailableError,
} from "@foundry/workspaces";
import { nodeFileSystem } from "@foundry/workspaces/node";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { fixture } from "./helpers/directory";
import { required } from "./helpers/required";
import { openStore, STORE_KINDS } from "./helpers/stores";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const BINARY = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0x1a]);
const STAMP_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/;
const POLL_MS = 1000;
const FAKED = [
  "setInterval",
  "clearInterval",
  "setTimeout",
  "clearTimeout",
] as const;

beforeEach(() => {
  vi.useFakeTimers({ toFake: [...FAKED] });
});

afterEach(() => {
  vi.useRealTimers();
});

async function poll(): Promise<void> {
  await vi.advanceTimersByTimeAsync(POLL_MS);
}

async function eventually(
  check: () => Promise<void> | void,
  attempts = 800
): Promise<void> {
  try {
    await check();
  } catch (error) {
    if (attempts <= 0) {
      throw error;
    }
    await delay(5);
    await eventually(check, attempts - 1);
  }
}

async function temporary(prefix: string): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  return root;
}

function mirror(
  options: Omit<ArtifactFileSystemOptions, "root"> & { readonly root: string }
): ArtifactFileSystem {
  const filesystem = artifactFileSystem(options);
  onTestFinished(() => filesystem.close());
  return filesystem;
}

async function text(
  artifacts: Artifacts,
  id: string,
  path: string
): Promise<string> {
  const artifact = required(await artifacts.get(id as never));
  const file = await artifacts.readFile(required(artifact.contentId), path);
  return decoder.decode(required(file).blob);
}

const byPath = <T extends { path: string }>(entries: readonly T[]) =>
  [...entries].sort(byCodeUnit((entry: T) => entry.path));

describe.each(STORE_KINDS)("an Artifact directory on the %s store", (kind) => {
  it("mirrors Artifacts to disk and takes changes back from Workspaces and disk", async () => {
    const { artifact, artifacts, catalog, filesystem, load, root, system } =
      await fixture(
        {
          device: { bytes: "old device" },
          docs: { type: "directory" },
          "docs/guide.md": { bytes: "guide" },
          "drop.md": { bytes: "drop" },
          "keep.md": { bytes: "old" },
          "notes.md": { bytes: "before", mime: "text/markdown" },
          pipe: { bytes: "old pipe" },
          socket: { bytes: "old socket" },
        },
        true,
        {},
        kind
      );
    const settled = () => filesystem.resolve({ artifactId: artifact.id });
    const empty = await artifacts.create({ name: "Empty", type: "text/plain" });
    expect(
      (await artifacts.list()).items.map((item) => item.id).sort(),
      "discovered"
    ).toEqual([artifact.id, empty.id].sort());

    const workspace = await load();
    const emptyWorkspace = await system.load({ artifactId: empty.id });
    expect(workspace.id, "distinct Workspaces").not.toBe(emptyWorkspace.id);
    expect((await load()).id, "loaded once").toBe(workspace.id);
    expect(await emptyWorkspace.entries(), "empty Artifact").toEqual([]);
    expect(await catalog.getWorkspace(workspace.id), "catalog").toMatchObject({
      source: {
        kind: "artifact",
        path: join(root, artifact.id),
        sourceId: artifact.id,
      },
    });
    expect(
      await readFile(join(workspace.root, "docs", "guide.md"), "utf8"),
      "loaded to disk"
    ).toBe("guide");
    await expect(
      system.load({ artifactId: "missing" }),
      "missing Artifact"
    ).rejects.toBeInstanceOf(ArtifactNotFoundError);

    const events: WorkspaceChange[] = [];
    system.on("change", (event) => {
      events.push(event);
    });
    await artifacts.write({
      artifactId: artifact.id,
      changes: {
        put: {
          device: { type: "device" },
          "keep.md": { bytes: "new" },
          "new.md": { bytes: "new file" },
          pipe: { type: "pipe" },
          socket: { type: "socket" },
        },
        remove: ["drop.md"],
      },
    });
    expect(
      await readFile(join(workspace.root, "keep.md"), "utf8"),
      "Artifact write on disk before returning"
    ).toBe("new");
    for (const path of ["drop.md", "pipe", "socket", "device"]) {
      await expect(
        lstat(join(workspace.root, path)),
        `${path} absent from disk`
      ).rejects.toMatchObject({ code: "ENOENT" });
    }
    await workspace.refresh();
    await workspace.refresh();
    expect(
      events.map(({ action, entry }) => [action, entry.path]).sort(),
      "reconciled once"
    ).toEqual([
      ["add", "new.md"],
      ["change", "device"],
      ["change", "keep.md"],
      ["change", "pipe"],
      ["change", "socket"],
      ["delete", "drop.md"],
    ]);
    expect(await workspace.scan(), "special entries scanned").toEqual(
      expect.arrayContaining([
        { name: "pipe", path: "pipe", type: "pipe" },
        { name: "socket", path: "socket", type: "socket" },
        { name: "device", path: "device", type: "device" },
      ])
    );

    const notes = required(
      (await workspace.files()).find((file) => file.path === "notes.md")
    );
    events.length = 0;
    expect(
      await workspace.save({
        expectedDigest: notes.digest,
        fileId: notes.id,
        text: "after",
      }),
      "Workspace save"
    ).toMatchObject({ catalog: "current", kind: "saved" });
    const saved = required(await artifacts.get(artifact.id));
    expect(saved.contentId, "saved in place").toBe(artifact.contentId);
    expect(saved.content?.tree["notes.md"], "MIME kept").toMatchObject({
      mime: "text/markdown",
    });
    expect(
      await readFile(join(workspace.root, "notes.md"), "utf8"),
      "save on disk"
    ).toBe("after");
    await workspace.refresh();
    expect(
      events.map((event) => event.action),
      "one event for a save"
    ).toEqual(["change"]);
    expect(await workspace.read(notes.id), "read after save").toMatchObject({
      kind: "text",
      text: "after",
    });

    expect(
      await workspace.createFile({ path: "created.md", text: "created" }),
      "created"
    ).toMatchObject({ catalog: "current", kind: "saved" });
    expect(
      await workspace.createFile({ path: "keep.md", text: "replace" }),
      "create over a sibling"
    ).toMatchObject({ kind: "failed" });
    expect(await text(artifacts, artifact.id, "created.md"), "new file").toBe(
      "created"
    );
    expect(await text(artifacts, artifact.id, "keep.md"), "sibling kept").toBe(
      "new"
    );

    const afterSave = required(
      (await workspace.files()).find((file) => file.path === "notes.md")
    );
    await artifacts.write({
      artifactId: artifact.id,
      changes: {
        put: { "notes.md": { bytes: "theirs", mime: "text/markdown" } },
      },
    });
    expect(
      await workspace.save({
        expectedDigest: afterSave.digest,
        fileId: afterSave.id,
        text: "mine",
      }),
      "conflicting save"
    ).toMatchObject({ current: { text: "theirs" }, kind: "conflict" });
    const created = required(
      (await workspace.files()).find((file) => file.path === "created.md")
    );
    await artifacts.write({
      artifactId: artifact.id,
      changes: { remove: ["created.md"] },
    });
    expect(
      await workspace.save({
        expectedDigest: created.digest,
        fileId: created.id,
        text: "mine",
      }),
      "save of a removed file"
    ).toMatchObject({ kind: "stale" });

    await filesystem.mkdir(join(workspace.root, "made"));
    await filesystem.symlink(join(workspace.root, "link"), "docs/guide.md");
    expect(
      await realpath(join(workspace.root, "link")),
      "symlink on disk"
    ).toBe(join(workspace.root, "docs", "guide.md"));
    expect(
      await required(filesystem.realpath)(join(workspace.root, "link")),
      "link resolved"
    ).toBe(join(workspace.root, "docs", "guide.md"));
    expect(
      await required(filesystem.readLink)(join(workspace.root, "link")),
      "link target"
    ).toBe("docs/guide.md");
    expect(
      await filesystem.readDirectory(join(workspace.root, "docs")),
      "directory listing"
    ).toEqual([{ name: "guide.md", type: "file" }]);
    expect(
      (await lstat(join(workspace.root, "made"))).isDirectory(),
      "made"
    ).toBe(true);

    await writeFile(join(workspace.root, "notes.md"), "external");
    await writeFile(join(workspace.root, "added.md"), "added");
    await rm(join(workspace.root, "keep.md"));
    await rm(join(workspace.root, "made"), { recursive: true });
    await mkdir(join(workspace.root, "fresh"));
    await poll();
    await eventually(async () => {
      const tree = required(await artifacts.get(artifact.id)).content?.tree;
      expect(tree, "disk addition").toHaveProperty("added.md");
      expect(tree, "disk directory").toHaveProperty("fresh");
      expect(tree, "disk deletion").not.toHaveProperty("keep.md");
      expect(tree, "disk directory deletion").not.toHaveProperty("made");
    });
    await settled();
    expect(await text(artifacts, artifact.id, "notes.md"), "disk edit").toBe(
      "external"
    );
    expect(
      required(await artifacts.get(artifact.id)).content?.tree["notes.md"],
      "disk edit keeps MIME"
    ).toMatchObject({ mime: "text/markdown" });

    await writeFile(join(workspace.root, "notes.md"), "uncommitted");
    await mkdir(join(root, "ghost"));
    await mkdir(join(root, ".applied"), { recursive: true });
    await writeFile(join(root, ".applied", "stray.txt"), "stray");
    await filesystem.recover();
    expect(
      await readFile(join(workspace.root, "notes.md"), "utf8"),
      "recovery restores records"
    ).toBe("external");
    expect(await readdir(root), "recovery removes unknown").not.toContain(
      "ghost"
    );
    expect(
      await readdir(join(root, ".applied")),
      "recovery sweeps notes"
    ).not.toContain("stray.txt");
    expect(
      (await filesystem.resolve({ artifactId: artifact.id })).path,
      "resolved after recovery"
    ).toBe(workspace.root);

    await artifacts.freeze(required(artifact.contentId));
    await writeFile(join(workspace.root, "notes.md"), "overwritten");
    await poll();
    await eventually(async () => {
      expect(
        await readFile(join(workspace.root, "notes.md"), "utf8"),
        "frozen restored"
      ).toBe("external");
    });
    await settled();

    await rm(workspace.root, { force: true, recursive: true });
    await poll();
    await eventually(async () => {
      expect(
        await readFile(join(workspace.root, "notes.md"), "utf8"),
        "removed directory restored"
      ).toBe("external");
    });
    await settled();

    const archived = await artifacts.create({
      entries: { "a.md": { bytes: "a" } },
      name: "Archived",
      type: "text/plain",
    });
    await artifacts.archive(archived.id);
    await expect(
      system.load({ artifactId: archived.id }),
      "archived Artifact"
    ).rejects.toBeInstanceOf(WorkspaceSourceUnavailableError);

    await artifacts.archive(artifact.id);
    expect(
      await workspace.save({
        expectedDigest: afterSave.digest,
        fileId: afterSave.id,
        text: "mine",
      }),
      "save while archived"
    ).toMatchObject({ kind: "failed" });
    expect((await workspace.refresh()).source.kind, "archived source").toBe(
      "unavailable"
    );
    await artifacts.unarchive(artifact.id);

    await emptyWorkspace.remove();
    expect(
      await artifacts.get(empty.id),
      "Workspace removal keeps the Artifact"
    ).toMatchObject({ id: empty.id });
    await artifacts.delete(empty.id);
    await expect(
      lstat(join(root, empty.id)),
      "hard deletion removes the directory"
    ).rejects.toMatchObject({ code: "ENOENT" });

    const {
      workspace: { fileCount },
    } = await workspace.refresh();
    await filesystem.remove(workspace.root);
    expect(await artifacts.get(artifact.id), "root deletion").toBeNull();
    const view = await workspace.refresh();
    expect(view.source.kind, "deleted source").toBe("unavailable");
    expect(view.workspace.fileCount, "catalog kept").toBe(fileCount);
  }, 30_000);

  it("stamps, refuses and reports writes through its mutation hook", async () => {
    const root = await temporary("artifact-hooks-");
    const commits: { fails: boolean } = { fails: false };
    const artifacts = new Artifacts({
      store: interceptCommits(await openStore(kind), (write, land) =>
        commits.fails ? Promise.reject(new Error("commit failed")) : land(write)
      ),
    });
    const hook: {
      refuse: boolean;
      throws: boolean;
      seen: ArtifactFileMutation["kind"][];
      committed: ContentResolved[];
      onDisk: string[];
      receiver: unknown;
    } = {
      committed: [],
      onDisk: [],
      receiver: undefined,
      refuse: false,
      seen: [],
      throws: false,
    };
    const synchronized: string[] = [];
    let directory = "";
    const filesystem = mirror({
      artifacts,
      mutation: ({ kind: mutation }) => {
        if (hook.refuse) {
          return Promise.reject(new Error("not allowed"));
        }
        hook.seen.push(mutation);
        return Promise.resolve({
          committed(content) {
            if (mutation === "disk") {
              return;
            }
            hook.receiver = this;
            hook.committed.push(content);
            hook.onDisk.push(readFileSync(join(directory, "notes.md"), "utf8"));
            if (hook.throws) {
              throw new Error("hook failed");
            }
          },
          metadata: { origin: { actor: mutation } },
        });
      },
      root,
      synchronize: async (id, write) => {
        synchronized.push(id);
        await write();
      },
    });
    const created = await artifacts.create({
      entries: { "notes.md": { bytes: encoder.encode("before") } },
      name: "Notes",
      type: "text/markdown",
    });
    directory = (await filesystem.resolve({ artifactId: created.id })).path;
    const notes = join(directory, "notes.md");

    await filesystem.writeFile(notes, encoder.encode("edited"));
    const edited = required(await artifacts.get(created.id));
    expect(edited.contentId, "edited in place").toBe(created.contentId);
    expect(edited.content?.metadata, "edit stamp").toMatchObject({
      origin: { actor: "edit" },
    });
    expect(
      hook.committed.map((content) => content.updatedAt),
      "committed Content"
    ).toEqual([edited.content?.updatedAt]);
    expect(hook.onDisk, "on disk when committed").toEqual(["edited"]);
    expect(hook.receiver, "called on its stamp").toEqual(
      expect.objectContaining({ committed: expect.any(Function) })
    );

    await writeFile(notes, "typed on disk");
    await poll();
    await eventually(async () => {
      expect(await text(artifacts, created.id, "notes.md"), "disk edit").toBe(
        "typed on disk"
      );
    });
    expect(synchronized, "disk write synchronized").toEqual([created.id]);
    expect(
      required(await artifacts.get(created.id)).content?.metadata,
      "disk stamp"
    ).toMatchObject({ origin: { actor: "disk" } });
    expect(hook.seen, "mutation kinds").toEqual(["edit", "disk"]);

    hook.committed.length = 0;
    hook.refuse = true;
    await expect(
      filesystem.writeFile(notes, encoder.encode("refused")),
      "refused"
    ).rejects.toThrow("not allowed");
    hook.refuse = false;
    commits.fails = true;
    await expect(
      filesystem.writeFile(notes, encoder.encode("lost")),
      "failed commit"
    ).rejects.toThrow("commit failed");
    commits.fails = false;
    await expect(
      artifacts.transaction(async () => {
        await filesystem.writeFile(notes, encoder.encode("nested"));
      }),
      "inside an enclosing transaction"
    ).rejects.toBeInstanceOf(ReentrantCallError);
    expect(hook.committed, "nothing committed").toEqual([]);
    expect(
      await text(artifacts, created.id, "notes.md"),
      "unchanged by refusals"
    ).toBe("typed on disk");

    const logged = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    hook.throws = true;
    await filesystem.writeFile(notes, encoder.encode("hook throws"));
    hook.throws = false;
    expect(logged, "hook failure logged").toHaveBeenCalledWith(
      "Artifact file committed hook failed",
      expect.objectContaining({ message: "hook failed" })
    );
    logged.mockRestore();
    const unbind = artifacts.bind(() =>
      Promise.reject(new Error("apply failed"))
    );
    await expect(
      filesystem.writeFile(notes, encoder.encode("unapplied")),
      "application failed"
    ).rejects.toBeInstanceOf(ArtifactApplicationError);
    unbind();
    expect(hook.committed.length, "both reported").toBe(2);
    expect(
      await text(artifacts, created.id, "notes.md"),
      "kept despite apply failure"
    ).toBe("unapplied");
  });
});

describe("an Artifact directory", () => {
  it("never mirrors or writes an Artifact it does not include", async () => {
    const { artifacts, filesystem, root, system } = await fixture({}, false, {
      includes: (artifact) => artifact.type !== "application/x-private",
    });
    const hidden = await artifacts.create({
      entries: { "secret.md": { bytes: "hidden" } },
      name: "Private",
      type: "application/x-private",
    });
    await artifacts.write({
      artifactId: hidden.id,
      changes: { put: { "secret.md": { bytes: "still" } } },
    });
    expect(await readdir(root), "not mirrored").not.toContain(hidden.id);
    await expect(
      system.load({ artifactId: hidden.id }),
      "not loadable"
    ).rejects.toBeInstanceOf(WorkspaceSourceUnavailableError);
    await expect(
      filesystem.writeFile(
        join(root, hidden.id, "secret.md"),
        encoder.encode("x")
      ),
      "not writable"
    ).rejects.toBeInstanceOf(WorkspaceSourceUnavailableError);
    await expect(
      filesystem.remove(join(root, hidden.id)),
      "not removable"
    ).rejects.toBeInstanceOf(WorkspaceSourceUnavailableError);
    expect(await text(artifacts, hidden.id, "secret.md"), "untouched").toBe(
      "still"
    );
  });

  it("answers and refuses paths by what the Artifact records", async () => {
    const { artifact, artifacts, filesystem, root, store } = await fixture({
      docs: { type: "directory" },
      "docs/guide.md": { bytes: "guide" },
      escape: { target: "..", type: "symlink" },
      "notes.md": { bytes: "notes" },
    });
    const { path } = await filesystem.resolve({ artifactId: artifact.id });
    const at = (...parts: string[]) => join(path, ...parts);
    expect(await filesystem.lstat(path), "root stats").toEqual({
      type: "directory",
    });
    expect(await filesystem.lstat(at("docs")), "entry stats").toEqual({
      type: "directory",
    });
    expect(await required(filesystem.realpath)(path), "root realpath").toBe(
      path
    );
    expect(
      decoder.decode(await filesystem.readFile(at("notes.md"))),
      "file bytes"
    ).toBe("notes");
    expect(
      (await filesystem.readDirectory(path)).map((entry) => entry.name).sort(),
      "root listing"
    ).toEqual(["docs", "escape", "notes.md"]);

    const archived = await artifacts.create({
      entries: { "a.md": { bytes: "a" } },
      name: "Archived",
      type: "text/plain",
    });
    const archivedPath = (await filesystem.resolve({ artifactId: archived.id }))
      .path;
    await artifacts.archive(archived.id);
    const generating = await artifacts.create({
      entries: { "a.md": { bytes: "partial" } },
      name: "Generating",
      type: "text/plain",
    });
    const generatingPath = (
      await filesystem.resolve({ artifactId: generating.id })
    ).path;
    const content = required(
      await store.getContent(required(generating.contentId))
    );
    await store.commit({ putContents: [{ ...content, state: "generating" }] });
    const closed = artifactFileSystem({ artifacts, root });
    await closed.close();
    await closed.close();
    const outside = `${root}-outside`;
    onTestFinished(() => rm(outside, { force: true }));

    const refusals: readonly (readonly [
      string,
      () => Promise<unknown>,
      unknown,
    ])[] = [
      [
        "outside the root",
        () => filesystem.writeFile(outside, encoder.encode("bad")),
        "Path outside Artifact filesystem",
      ],
      [
        "the root itself",
        () => filesystem.writeFile(root, encoder.encode("bad")),
        "Path outside Artifact filesystem",
      ],
      [
        "an Artifact root replaced",
        () => filesystem.writeFile(path, encoder.encode("bad")),
        "Cannot replace an Artifact root",
      ],
      [
        "a noncanonical directory",
        () => filesystem.writeFile(join(root, "a.b", "x"), encoder.encode("x")),
        "Noncanonical Artifact directory",
      ],
      [
        "an invalid storage path",
        () => filesystem.writeFile(at("a\\b"), encoder.encode("x")),
        "Invalid Artifact storage path",
      ],
      [
        "a write to a missing Artifact",
        () =>
          filesystem.writeFile(join(root, "missing", "x"), encoder.encode("x")),
        ArtifactNotFoundError,
      ],
      [
        "a missing Artifact resolved",
        () => filesystem.resolve({ artifactId: "missing" }),
        ArtifactNotFoundError,
      ],
      [
        "a missing entry stat",
        () => filesystem.lstat(at("missing.md")),
        "Artifact entry does not exist",
      ],
      [
        "a file listed",
        () => filesystem.readDirectory(at("notes.md")),
        "Artifact entry is not a directory",
      ],
      [
        "a missing file read",
        () => filesystem.readFile(at("missing.md")),
        "Artifact file does not exist: missing.md",
      ],
      [
        "a file read as a link",
        () => required(filesystem.readLink)(at("notes.md")),
        "Artifact entry is not a symlink",
      ],
      [
        "a missing entry resolved",
        () => required(filesystem.realpath)(at("missing.md")),
        "Artifact entry does not exist",
      ],
      [
        "a link escaping its Artifact",
        () => required(filesystem.realpath)(at("escape")),
        "Link escapes Artifact root",
      ],
      [
        "a directory replaced as a file",
        () => filesystem.replaceFile(at("docs"), encoder.encode("x"), "digest"),
        "Cannot replace a non-file entry",
      ],
      [
        "a replacement over newer bytes",
        () =>
          filesystem.replaceFile(at("notes.md"), encoder.encode("x"), "stale"),
        StorageConflictError,
      ],
      [
        "a creation over an entry",
        () =>
          required(filesystem.createFile)(at("notes.md"), encoder.encode("x")),
        "Artifact entry already exists",
      ],
      [
        "an inventory below the root",
        () => filesystem.tree(at("docs")),
        "Inventory requires an Artifact root",
      ],
      [
        "a write to an archived Artifact",
        () =>
          filesystem.writeFile(join(archivedPath, "a.md"), encoder.encode("x")),
        WorkspaceSourceUnavailableError,
      ],
      [
        "an inventory of generating Content",
        () => filesystem.tree(generatingPath),
        WorkspaceSourceUnavailableError,
      ],
      [
        "a closed filesystem",
        () => closed.resolve({ artifactId: artifact.id }),
        "Artifact filesystem is closed",
      ],
    ];
    for (const [stage, attempt, expected] of refusals) {
      const rejection = expect(attempt(), stage).rejects;
      await (typeof expected === "string"
        ? rejection.toThrow(expected)
        : rejection.toBeInstanceOf(expected as typeof Error));
    }
    await expect(
      lstat(outside),
      "nothing written outside"
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await text(artifacts, artifact.id, "notes.md"), "unchanged").toBe(
      "notes"
    );
  });

  it("scans from records and reads bytes by MIME and encoding", async () => {
    const { artifact, artifacts, load, root } = await fixture(
      {
        ".gitignore": { bytes: "ignored.txt" },
        device: { type: "device" },
        empty: { type: "directory" },
        "ignored.txt": { bytes: "retained" },
        "intro.md": { bytes: "# héllo\n" },
        "invalid.txt": { bytes: new Uint8Array([0xff]), mime: "text/plain" },
        "json-nul": {
          bytes: new Uint8Array([97, 0, 98]),
          mime: "application/ld+json",
        },
        link: { target: "../missing", type: "symlink" },
        media: { type: "directory" },
        "media/logo.png": { bytes: BINARY },
        "octet-nul": {
          bytes: new Uint8Array([97, 0, 98]),
          mime: "application/octet-stream",
        },
        "page.bespoke": { bytes: "<p/>", mime: "text/html" },
        pipe: { type: "pipe" },
        "plain-nul": { bytes: new Uint8Array([97, 0, 98]), mime: "text/plain" },
        socket: { type: "socket" },
        src: { type: "directory" },
        "src/app.ts": { bytes: "const a = 1;\n" },
        "untyped-nul": { bytes: new Uint8Array([97, 0, 98]), mime: null },
      },
      true
    );
    const workspace = await load();
    const files = await workspace.files();
    const read = async (path: string) =>
      workspace.read(required(files.find((file) => file.path === path)).id);
    const reads: readonly (readonly [string, Record<string, unknown>])[] = [
      [
        "intro.md",
        {
          bytes: encoder.encode("# héllo\n").byteLength,
          kind: "text",
          text: "# héllo\n",
        },
      ],
      ["media/logo.png", { bytes: BINARY.byteLength, kind: "binary" }],
      ["plain-nul", { kind: "text" }],
      ["json-nul", { kind: "text" }],
      ["octet-nul", { kind: "binary" }],
      ["untyped-nul", { kind: "binary" }],
      ["invalid.txt", { kind: "binary" }],
    ];
    for (const [path, expected] of reads) {
      expect(await read(path), `read ${path}`).toMatchObject(expected);
    }

    const blobs = join(root, ".blobs");
    for (const name of await readdir(blobs)) {
      if (name !== ".staging") {
        await rm(join(blobs, name), { force: true });
      }
    }
    const scanned = await workspace.scan();
    expect(
      byPath(scanned.filter((entry) => entry.type !== "file")),
      "special entries without bytes"
    ).toEqual([
      { name: "device", path: "device", type: "device" },
      { name: "empty", path: "empty", type: "directory" },
      { name: "link", path: "link", target: "../missing", type: "symlink" },
      { name: "media", path: "media", type: "directory" },
      { name: "pipe", path: "pipe", type: "pipe" },
      { name: "socket", path: "socket", type: "socket" },
      { name: "src", path: "src", type: "directory" },
    ]);
    expect(scanned, "classified without bytes").toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "ignored.txt", type: "file" }),
        expect.objectContaining({ mime: "text/html", path: "page.bespoke" }),
        expect.objectContaining({
          extension: "ts",
          kind: "code",
          mime: "text/typescript",
          path: "src/app.ts",
        }),
        expect.objectContaining({
          digest: await sha256Hex(BINARY),
          kind: "image",
          mime: "image/png",
          path: "media/logo.png",
        }),
      ])
    );
    expect(await read("intro.md"), "corrupt bytes").toMatchObject({
      kind: "unreadable",
    });

    const socketPath = join(workspace.root, "s");
    const listening = join(await temporary("as-"), "s");
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(listening, resolve));
    await rename(listening, socketPath);
    onTestFinished(
      () => new Promise<void>((resolve) => server.close(() => resolve()))
    );
    await poll();
    await eventually(async () => {
      expect(
        required(await artifacts.get(artifact.id)).content?.tree.s,
        "disk socket recorded"
      ).toEqual({ type: "socket" });
    });
    await artifacts.write({
      artifactId: artifact.id,
      changes: { put: { "later.md": { bytes: "later" } } },
    });
    expect(
      (await lstat(socketPath)).isSocket(),
      "disk socket kept on apply"
    ).toBe(true);
  });

  it("reports a disk edit it cannot take to its watchers, or logs it", async () => {
    const { artifact, artifacts, filesystem } = await fixture(
      { "notes.md": { bytes: "notes" } },
      false,
      { synchronize: () => Promise.reject(new Error("sync refused")) }
    );
    const { path } = await filesystem.resolve({ artifactId: artifact.id });
    const logged = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    onTestFinished(() => logged.mockRestore());
    await writeFile(join(path, "added.md"), "added");
    await poll();
    await eventually(() => {
      expect(logged, "logged without watchers").toHaveBeenCalledWith(
        "Artifact directory observation failed",
        expect.objectContaining({ message: "sync refused" })
      );
    });
    const failures: unknown[] = [];
    const watching = await filesystem.watch?.(
      path,
      () => undefined,
      (error) => failures.push(error)
    );
    await poll();
    await eventually(() => {
      expect(failures[0], "reported to watchers").toMatchObject({
        message: "sync refused",
      });
    });
    await watching?.close();
    expect(
      required(await artifacts.get(artifact.id)).content?.tree,
      "records untouched"
    ).not.toHaveProperty("added.md");
  });

  it("scans a deeply nested 73-file tree like the Node scanner", async () => {
    const entries: Record<string, EntryInputs[string]> = {
      "README.md": { bytes: "# top\n" },
    };
    for (let group = 0; group < 8; group += 1) {
      for (let index = 0; index < 8; index += 1) {
        entries[`src/group-${group}/module-${index}/index.ts`] = {
          bytes: `export const value = ${index};\n`,
        };
      }
      entries[`assets/group-${group}/icon.png`] = {
        bytes: new Uint8Array([...BINARY, group]),
      };
    }
    const { load } = await fixture(entries);
    const workspace = await load();
    const scanned = await workspace.scan();
    expect(byPath(scanned), "matches disk").toEqual(
      byPath(await scanDirectory(nodeFileSystem, workspace.root))
    );
    expect(
      scanned.filter((entry) => entry.type === "file"),
      "files"
    ).toHaveLength(73);
  }, 30_000);
});

describe("conflicting disk edits", () => {
  it("are kept aside in bounded, uniquely named sets before a commit replaces them", async () => {
    vi.useFakeTimers({
      now: Date.now(),
      toFake: [...FAKED, "Date"],
    });
    const conflicts: ArtifactDiskConflict[] = [];
    const { artifact, artifacts, filesystem, root } = await fixture(
      { "notes.md": { bytes: "base" } },
      false,
      { conflicted: (kept) => conflicts.push(kept), keptConflicts: 2 }
    );
    const { path } = await filesystem.resolve({ artifactId: artifact.id });
    for (const round of [1, 2, 3]) {
      await writeFile(join(path, "notes.md"), `disk edit ${round}`);
      await artifacts.write({
        artifactId: artifact.id,
        changes: { put: { "notes.md": { bytes: `api edit ${round}` } } },
      });
      expect(
        await readFile(join(path, "notes.md"), "utf8"),
        `commit ${round} on disk`
      ).toBe(`api edit ${round}`);
      vi.setSystemTime(Date.now() + 1000);
    }
    expect(conflicts[0], "first conflict").toMatchObject({
      artifactId: artifact.id,
      paths: ["notes.md"],
    });
    const directories = conflicts.map((conflict) => conflict.directory);
    expect(
      directories.every((directory) =>
        directory.startsWith(join(root, ARTIFACT_CONFLICTS_DIRECTORY))
      ),
      "under the conflicts directory"
    ).toBe(true);
    expect(new Set(directories).size, "unique").toBe(3);
    expect(
      directories.map((directory) => STAMP_NAME.test(basename(directory))),
      "stamped"
    ).toEqual([true, true, true]);
    expect(
      (await readdir(dirname(required(directories[0])))).sort(),
      "bounded"
    ).toEqual(directories.slice(1).map((directory) => basename(directory)));
    expect(
      await readFile(join(required(directories[2]), "notes.md"), "utf8"),
      "latest kept"
    ).toBe("disk edit 3");
  });

  it("keeps every conflict backup until the keptConflicts limit is exceeded", async () => {
    vi.useFakeTimers({
      now: Date.now(),
      toFake: [...FAKED, "Date"],
    });
    const conflicts: ArtifactDiskConflict[] = [];
    const { artifact, artifacts, filesystem } = await fixture(
      { "notes.md": { bytes: "base" } },
      false,
      { conflicted: (kept) => conflicts.push(kept), keptConflicts: 5 }
    );
    const { path } = await filesystem.resolve({ artifactId: artifact.id });
    for (const round of [1, 2, 3, 4]) {
      await writeFile(join(path, "notes.md"), `disk edit ${round}`);
      await artifacts.write({
        artifactId: artifact.id,
        changes: { put: { "notes.md": { bytes: `api edit ${round}` } } },
      });
      vi.setSystemTime(Date.now() + 1000);
    }
    const conflictsDir = dirname(required(conflicts[0]).directory);
    expect(
      (await readdir(conflictsDir)).sort(),
      "all four backups retained when under keptConflicts=5"
    ).toEqual(conflicts.map((conflict) => basename(conflict.directory)));

    for (const round of [5, 6]) {
      await writeFile(join(path, "notes.md"), `disk edit ${round}`);
      await artifacts.write({
        artifactId: artifact.id,
        changes: { put: { "notes.md": { bytes: `api edit ${round}` } } },
      });
      vi.setSystemTime(Date.now() + 1000);
    }
    expect(
      (await readdir(conflictsDir)).sort(),
      "bounded to five newest once limit exceeded"
    ).toEqual(
      conflicts.slice(1).map((conflict) => basename(conflict.directory))
    );
  });

  it("are left in place by a commit that keeps the Content, and restored when removed", async () => {
    const conflicts: ArtifactDiskConflict[] = [];
    const { artifact, artifacts, filesystem } = await fixture(
      { "notes.md": { bytes: "base" } },
      false,
      { conflicted: (kept) => conflicts.push(kept) }
    );
    const { path } = await filesystem.resolve({ artifactId: artifact.id });
    await writeFile(join(path, "notes.md"), "disk edit");
    await artifacts.patchArtifactMetadata(artifact.id, { label: "kept" });
    await artifacts.archive(artifact.id);
    expect(
      await readFile(join(path, "notes.md"), "utf8"),
      "left in place"
    ).toBe("disk edit");
    expect(conflicts, "nothing kept aside").toEqual([]);
    await rm(path, { force: true, recursive: true });
    await artifacts.unarchive(artifact.id);
    expect(await readFile(join(path, "notes.md"), "utf8"), "restored").toBe(
      "base"
    );
  });

  it("are kept aside when a fenced disk write loses to a newer commit", async () => {
    const conflicts: ArtifactDiskConflict[] = [];
    const entered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    const { artifact, artifacts, filesystem } = await fixture(
      { "notes.md": { bytes: "base" } },
      false,
      {
        conflicted: (kept) => conflicts.push(kept),
        synchronize: async (_id, write) => {
          entered.resolve();
          await released.promise;
          await write();
        },
      }
    );
    const { path } = await filesystem.resolve({ artifactId: artifact.id });
    await writeFile(join(path, "notes.md"), "disk edit");
    await poll();
    await entered.promise;
    await artifacts.write({
      artifactId: artifact.id,
      changes: { put: { "notes.md": { bytes: "api edit" } } },
    });
    released.resolve();
    await eventually(() => {
      expect(conflicts, "kept aside").toHaveLength(1);
    });
    expect(await text(artifacts, artifact.id, "notes.md"), "commit wins").toBe(
      "api edit"
    );
    expect(
      await readFile(
        join(required(conflicts[0]).directory, "notes.md"),
        "utf8"
      ),
      "disk edit kept"
    ).toBe("disk edit");
  });

  it.each(STORE_KINDS)(
    "left by a previous process are told apart from committed versions on the %s store",
    async (kind) => {
      const root = join(await temporary("artifact-restart-"), "files");
      const artifacts = new Artifacts({ store: await openStore(kind) });
      const before = artifactFileSystem({ artifacts, root });
      const names = [
        "edited",
        "revised",
        "written",
        "unnoted",
        "invalid",
        "untouched",
        "deleted",
      ] as const;
      const made = new Map<
        (typeof names)[number],
        Awaited<ReturnType<Artifacts["create"]>>
      >();
      const paths = new Map<(typeof names)[number], string>();
      for (const name of names) {
        const created = await artifacts.create({
          entries: {
            "a.md": { bytes: `${name} a` },
            "b.md": { bytes: `${name} b` },
          },
          name,
          type: "text/markdown",
        });
        made.set(name, created);
        paths.set(
          name,
          (await before.resolve({ artifactId: created.id })).path
        );
      }
      await before.close();
      const of = (name: (typeof names)[number]) => required(made.get(name));
      const at = (name: (typeof names)[number], file: string) =>
        join(required(paths.get(name)), file);
      const note = (name: (typeof names)[number]) =>
        join(root, ".applied", `${of(name).id}.json`);

      await writeFile(at("edited", "a.md"), "edited while closed");
      for (const name of ["revised", "unnoted", "invalid"] as const) {
        await artifacts.revise({
          artifactId: of(name).id,
          changes: { put: { "a.md": { bytes: `${name} revised` } } },
          contentId: required(of(name).contentId),
          expectedRevision: required(of(name).content).revision,
        });
      }
      await writeFile(at("unnoted", "b.md"), "unnoted edited");
      await artifacts.write({
        artifactId: of("written").id,
        changes: { put: { "a.md": { bytes: "written in place" } } },
        expectedContentId: required(of("written").contentId),
      });
      await rm(note("unnoted"));
      await writeFile(note("untouched"), "{ not json");
      await writeFile(
        note("invalid"),
        JSON.stringify({ "x/y": { type: "directory" } })
      );
      await artifacts.delete(of("deleted").id);
      await rm(required(paths.get("deleted")), {
        force: true,
        recursive: true,
      });

      const conflicts: ArtifactDiskConflict[] = [];
      const after = mirror({
        artifacts,
        conflicted: (kept) => conflicts.push(kept),
        root,
      });
      for (const name of names.filter((kept) => kept !== "deleted")) {
        await after.resolve({ artifactId: of(name).id });
      }
      await after.recover();
      expect(
        conflicts.map((conflict) => [conflict.artifactId, conflict.paths]),
        "kept aside"
      ).toEqual([
        [of("edited").id, ["a.md"]],
        [of("unnoted").id, ["b.md"]],
      ]);
      expect(
        await readFile(join(required(conflicts[0]).directory, "a.md"), "utf8"),
        "edit kept"
      ).toBe("edited while closed");
      const onDisk: readonly (readonly [(typeof names)[number], string])[] = [
        ["edited", "edited a"],
        ["revised", "revised revised"],
        ["written", "written in place"],
        ["unnoted", "unnoted revised"],
        ["invalid", "invalid revised"],
        ["untouched", "untouched a"],
      ];
      for (const [name, expected] of onDisk) {
        expect(
          await readFile(at(name, "a.md"), "utf8"),
          `${name} applied`
        ).toBe(expected);
      }
      expect(
        (await readdir(join(root, ".applied"))).sort(),
        "notes of the deleted forgotten"
      ).toEqual(
        names
          .filter((name) => name !== "deleted")
          .map((name) => `${of(name).id}.json`)
          .sort()
      );
    }
  );
});

describe("a JSON Artifact store", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("keeps records across reopening and sharing, and refuses an unreadable file", async () => {
    const directory = await temporary("artifact-json-");
    const path = join(directory, "records.json");
    const metadata = {
      at: { $date: "not a date" },
      escaped: { $object: { $bytes: "kept" } },
      marker: { $bytes: "not base64!" },
      nested: [{ $date: "2020-01-01T00:00:00.000Z" }],
    };
    const created = await new Artifacts({
      store: new JsonArtifactStore({ path }),
    }).create({
      entries: { "entry.md": { bytes: "# Hello", mime: "text/markdown" } },
      metadata: { ...metadata, entry: "entry.md" },
      name: "Hello",
      type: "text/markdown",
    });
    const reopened = new Artifacts({ store: new JsonArtifactStore({ path }) });
    const artifact = required(await reopened.get(created.id));
    expect(artifact.createdAt, "dates intact").toBe(created.createdAt);
    expect(typeof artifact.createdAt, "dates as numbers").toBe("number");
    expect(artifact.content?.metadata, "tag-shaped metadata").toMatchObject(
      metadata
    );
    expect(
      decoder.decode(
        (await reopened.readRoot(required(artifact.content).id))?.blob
      ),
      "inline bytes intact"
    ).toBe("# Hello");

    const second = new Artifacts({ store: new JsonArtifactStore({ path }) });
    await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        (index % 2 === 0 ? reopened : second).create({
          name: `Entry ${String(index)}`,
          type: "text/markdown",
        })
      )
    );
    expect((await reopened.list({})).total, "first sees all").toBe(7);
    expect((await second.list({})).total, "second sees all").toBe(7);

    const withFiles = new Artifacts({
      files: blobFiles(join(directory, "blobs")),
      store: new JsonArtifactStore({ path: join(directory, "filed.json") }),
    });
    await withFiles.create({
      entries: { "entry.md": { bytes: "# Blob" } },
      name: "Blob",
      type: "text/markdown",
    });
    const filed = await readFile(join(directory, "filed.json"), "utf8");
    expect(filed, "no inline bytes").not.toContain("$bytes");
    expect(filed, "blob file path").toContain('"path"');

    await writeFile(path, "{ not json");
    await expect(reopened.list({}), "unparseable").rejects.toThrow();
    await writeFile(
      path,
      JSON.stringify({ artifacts: [], blobs: [], contents: [], version: 1 })
    );
    await expect(reopened.list({}), "unknown version").rejects.toThrow(
      "Unrecognized artifact records file"
    );
    await expect(
      new JsonArtifactStore({ path: join(path, "nested.json") }).getArtifact(
        created.id
      ),
      "records path below a file"
    ).rejects.toMatchObject({ code: "ENOTDIR" });
  });

  it("captures query and lookup inputs before deferring", async () => {
    const directory = await temporary("artifact-json-inputs-");
    const store = new JsonArtifactStore({
      path: join(directory, "records.json"),
    });
    const artifacts = new Artifacts({ store });
    const created = await artifacts.create({
      entries: { "a.txt": { bytes: "alpha" }, "b.txt": { bytes: "beta" } },
      metadata: { messageId: "m1", sessionId: "s1" },
      name: "Owned",
      type: "text/plain",
    });
    const contentId = required(created.content).id;
    const captured = async (view: ArtifactStore, stage: string) => {
      const blobQuery = { limit: 1 };
      const blobs = view.listBlobsPage?.(blobQuery);
      blobQuery.limit = 2;
      expect((await blobs)?.items, `${stage}: blob page`).toHaveLength(1);
      const states: ("ready" | "failed")[] = ["ready"];
      const contentQuery = { artifactId: created.id, limit: 1, state: states };
      const contents = view.listContentsPage?.(contentQuery);
      states[0] = "failed";
      contentQuery.limit = 0;
      expect(
        (await contents)?.items.map((row) => row.id),
        `${stage}: content page`
      ).toEqual([contentId]);
      const lookup = { messageId: "m1", sessionId: "s1" };
      const found = view.getContentByLookup?.(created.id, lookup);
      lookup.messageId = "other";
      expect((await found)?.id, `${stage}: lookup`).toBe(contentId);
    };
    await captured(store, "store");
    await store.transaction((view) => captured(view, "transaction view"));
  });
});

describe("a Content projection", () => {
  it("stages exactly the frozen Content read-only and notices changes", async () => {
    const root = await temporary("artifact-projection-");
    const artifacts = new Artifacts({
      files: blobFiles(join(root, "blobs")),
      store: await openStore("memory"),
    });
    const created = await artifacts.create({
      entries: {
        outputs: { type: "directory" },
        "outputs/app": { type: "directory" },
        "outputs/app/index.js": { bytes: "export {};" },
        "outputs/index.html": { bytes: "<h1>Built</h1>" },
        source: { type: "directory" },
        "source/app.ts": { bytes: "source, never projected" },
      },
      name: "Release",
      type: "application/octet-stream",
    });
    const frozen = await artifacts.freeze(required(created.contentId));
    const projection = {
      artifacts,
      contentId: frozen.id,
      include: (path: string) =>
        path === "outputs" || path.startsWith("outputs/"),
    };
    const target = join(root, "projected");
    await stageProjection(projection, target);
    expect(await readdir(target), "projected root").toEqual(["outputs"]);
    expect(
      (await readdir(join(target, "outputs"))).sort(),
      "projected"
    ).toEqual(["app", "index.html"]);
    const html = join(target, "outputs", "index.html");
    expect(await readFile(html, "utf8"), "bytes").toBe("<h1>Built</h1>");
    // biome-ignore lint/suspicious/noBitwiseOperators: Mode bits are a bitmask.
    expect((await stat(html)).mode & 0o777, "read-only").toBe(0o444);
    expect(await projectionMatches(projection, target), "matches").toBe(true);

    await chmod(html, 0o644);
    await writeFile(html, "changed");
    expect(await projectionMatches(projection, target), "changed").toBe(false);
    await rm(target, { recursive: true });
    expect(await projectionMatches(projection, target), "missing").toBe(false);
    await stageProjection(projection, target);
    await writeFile(join(target, "outputs", "extra.js"), "added");
    expect(await projectionMatches(projection, target), "added").toBe(false);

    const working = await artifacts.create({
      entries: { "outputs/index.html": { bytes: "still editable" } },
      name: "Working",
      type: "application/octet-stream",
    });
    const linked = await artifacts.create({
      entries: {
        outputs: { type: "directory" },
        "outputs/link": { target: "index.html", type: "symlink" },
      },
      name: "Linked",
      type: "application/octet-stream",
    });
    const linkedFrozen = await artifacts.freeze(required(linked.contentId));
    const aborted = AbortSignal.abort(new Error("stopped"));
    await expect(
      stageProjection(
        { ...projection, contentId: required(working.contentId) },
        join(root, "working")
      ),
      "unfrozen"
    ).rejects.toThrow("is not frozen");
    await expect(
      stageProjection(
        { ...projection, contentId: linkedFrozen.id },
        join(root, "linked")
      ),
      "symlink"
    ).rejects.toThrow("Cannot project the symlink at outputs/link");
    await expect(
      stageProjection(projection, join(root, "aborted"), aborted),
      "aborted"
    ).rejects.toThrow("stopped");
    await expect(
      stageProjection(projection, target),
      "existing directory"
    ).rejects.toMatchObject({ code: "EEXIST" });
  });

  it("does not follow symlinks when verifying a projection and fails closed on external blob digest mismatch", async () => {
    const root = await temporary("artifact-projection-safety-");
    const goodBytes = encoder.encode("<h1>Valid</h1>");
    const tamperedExpectedBytes = encoder.encode("<h1>Other</h1>");
    const tamperedBytes = encoder.encode("<h1>Evil!</h1>");
    const goodDigest = await sha256Hex(goodBytes);
    const tamperedExpectedDigest = await sha256Hex(tamperedExpectedBytes);
    const objects = new Map<string, Uint8Array>([
      ["uploads/valid", goodBytes],
      ["uploads/tampered", tamperedBytes],
    ]);
    const fileReader = {
      async *read(
        locator: string,
        range?: { readonly end?: number; readonly start?: number }
      ) {
        const data = objects.get(locator);
        if (data !== undefined) {
          yield await Promise.resolve(
            data.slice(range?.start ?? 0, range?.end ?? data.byteLength)
          );
        }
      },
      stat(locator: string) {
        const data = objects.get(locator);
        if (data === undefined) {
          return Promise.reject(new Error(`Missing external file ${locator}`));
        }
        return Promise.resolve({ bytes: data.byteLength });
      },
    };
    const artifacts = new Artifacts({
      fileReader,
      store: await openStore("memory"),
    });
    const valid = await artifacts.create({
      entries: {
        outputs: { type: "directory" },
        "outputs/index.html": {
          bytes: goodBytes.byteLength,
          digest: goodDigest,
          file: "uploads/valid",
        },
      },
      freeze: {},
      name: "Valid External",
      type: "text/html",
    });
    const projection = {
      artifacts,
      contentId: required(valid.contentId),
      include: (path: string) =>
        path === "outputs" || path.startsWith("outputs/"),
    };
    const projectedDir = join(root, "valid-projection");
    await stageProjection(projection, projectedDir);
    expect(
      await projectionMatches(projection, projectedDir),
      "valid external projection matches"
    ).toBe(true);

    const outsideFile = join(root, "outside.html");
    await writeFile(outsideFile, goodBytes);
    const projectedFile = join(projectedDir, "outputs", "index.html");
    await chmod(join(projectedDir, "outputs"), 0o755);
    await chmod(projectedFile, 0o644);
    await rm(projectedFile);
    await symlink(outsideFile, projectedFile);
    expect(
      await projectionMatches(projection, projectedDir),
      "file swapped for symlink with identical bytes does not match"
    ).toBe(false);

    const tampered = await artifacts.create({
      entries: {
        outputs: { type: "directory" },
        "outputs/index.html": {
          bytes: tamperedExpectedBytes.byteLength,
          digest: tamperedExpectedDigest,
          file: "uploads/tampered",
        },
      },
      freeze: {},
      name: "Tampered External",
      type: "text/html",
    });
    const tamperedDir = join(root, "tampered-projection");
    await expect(
      stageProjection(
        {
          artifacts,
          contentId: required(tampered.contentId),
          include: (path: string) =>
            path === "outputs" || path.startsWith("outputs/"),
        },
        tamperedDir
      ),
      "materializing tampered external file fails closed"
    ).rejects.toThrow("File digest mismatch");
    await expect(
      lstat(join(tamperedDir, "outputs", "index.html")),
      "tampered file never placed on disk"
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("blob files", () => {
  it("list, read and remove nothing in a missing directory, and make none", async () => {
    const root = join(await temporary("artifact-blob-files-"), "blobs");
    const files = blobFiles(root);
    expect(await Array.fromAsync(files.list()), "listed").toEqual([]);
    await expect(
      Array.fromAsync(files.read("0a1b2c3d", { end: 1, start: 0 })),
      "read"
    ).rejects.toMatchObject({ code: "ENOENT" });
    await files.remove("0a1b2c3d");
    await expect(lstat(root), "not made").rejects.toMatchObject({
      code: "ENOENT",
    });
    const published = await files.publish(encoder.encode("bytes"));
    expect(
      (await lstat(join(root, published))).isFile(),
      "made on publish"
    ).toBe(true);
    await files.remove("0a1b2c3d");
    await mkdir(join(root, "0a1b2c3d-dddd"));
    await expect(
      files.remove("0a1b2c3d-dddd"),
      "a directory in place of a blob"
    ).rejects.toMatchObject({ code: expect.any(String) });
    await expect(
      Array.fromAsync(files.read("../escape", { end: 1, start: 0 })),
      "invalid name"
    ).rejects.toThrow("Invalid blob storage path");

    const blocked = join(dirname(root), "blocked");
    await mkdir(blocked);
    await writeFile(join(blocked, ".staging"), "not a directory");
    const logged = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    onTestFinished(() => logged.mockRestore());
    await expect(
      new Artifacts({
        files: blobFiles(blocked),
        store: await openStore("memory"),
      }).create({
        entries: { "a.md": { bytes: "a" } },
        name: "Blocked",
        type: "text/plain",
      }),
      "staging area blocked"
    ).rejects.toMatchObject({ code: "ENOTDIR" });
    expect(logged, "sweep failure logged").toHaveBeenCalledWith(
      "Abandoned blob staging cleanup failed",
      expect.objectContaining({ code: "ENOTDIR" })
    );

    const abandoned = join(root, ".staging", "0a1b2c3d-dead");
    await mkdir(abandoned, { recursive: true });
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await utimes(abandoned, old, old);
    const artifacts = new Artifacts({
      files,
      store: await openStore("memory"),
    });
    await artifacts.create({
      entries: { "a.md": { bytes: "a" } },
      name: "A",
      type: "text/plain",
    });
    await expect(
      lstat(abandoned),
      "abandoned staging swept"
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("refreshes mtime when promoting a previously staged blob file", async () => {
    const root = join(await temporary("artifact-staging-mtime-"), "blobs");
    const files = blobFiles(root);
    const staging = required(files.staging);
    const staged = await staging.stage(encoder.encode("staged-earlier"));
    const stagingRoot = join(root, ".staging");
    const [owner] = await readdir(stagingRoot);
    const stagedFile = join(stagingRoot, required(owner), staged);
    const stale = new Date(Date.now() - 5 * 60_000);
    await utimes(stagedFile, stale, stale);
    expect(
      (await stat(stagedFile)).mtimeMs,
      "staged file backdated"
    ).toBeLessThan(Date.now() - 4 * 60_000);

    const beforePromote = Date.now() - 5000;
    const promoted = await staging.promote(staged);
    const promotedStats = await stat(join(root, promoted));
    expect(
      promotedStats.mtimeMs,
      "promoted file mtime refreshed to current time"
    ).toBeGreaterThanOrEqual(beforePromote);
  });

  it("normalizes legacy blobId entries in JsonArtifactStore and keeps references across writes", async () => {
    const dir = await temporary("artifact-json-legacy-");
    const storePath = join(dir, "records.json");
    const store = new JsonArtifactStore({ path: storePath });
    const artifacts = new Artifacts({ store });
    const created = await artifacts.create({
      entries: { "legacy.txt": { bytes: "hello legacy" } },
      name: "Legacy Json",
      type: "text/plain",
    });
    const content = required(created.content);
    const legacyEntry = content.tree["legacy.txt"];
    if (legacyEntry?.type !== "file" || legacyEntry.blob === undefined) {
      throw new Error("Expected blob-backed entry");
    }
    const legacyBlobId = legacyEntry.blob;

    const raw = JSON.parse(await readFile(storePath, "utf8")) as {
      contents: { tree: Record<string, Record<string, unknown>> }[];
    };
    const fileRecord = required(raw.contents[0]?.tree["legacy.txt"]);
    fileRecord.blobId = fileRecord.blob;
    fileRecord.blob = undefined;
    await writeFile(storePath, JSON.stringify(raw, null, 2), "utf8");

    const reopenedStore = new JsonArtifactStore({ path: storePath });
    const reopened = new Artifacts({ store: reopenedStore });
    const loadedContent = required(await reopenedStore.getContent(content.id));
    expect(loadedContent.tree["legacy.txt"], "normalized to blob").toEqual({
      blob: legacyBlobId,
      bytes: legacyEntry.bytes,
      digest: legacyEntry.digest,
      mime: legacyEntry.mime,
      type: "file",
    });
    expect(
      await reopenedStore.findReferences(legacyBlobId),
      "blob reference indexed on load"
    ).toEqual({ blobIds: [], contentIds: [content.id] });
    expect(
      decoder.decode((await reopened.readFile(content.id, "legacy.txt"))?.blob),
      "reads legacy blobId entry"
    ).toBe("hello legacy");

    await reopened.write({
      artifactId: created.id,
      changes: { put: { "added.txt": { bytes: "new file" } } },
    });
    expect(
      await reopenedStore.findReferences(legacyBlobId),
      "legacy blob reference retained after subsequent write"
    ).toEqual({ blobIds: [], contentIds: [content.id] });
    expect(
      decoder.decode((await reopened.readFile(content.id, "legacy.txt"))?.blob),
      "legacy file remains readable after write"
    ).toBe("hello legacy");
    const rewrittenText = await readFile(storePath, "utf8");
    expect(
      rewrittenText,
      "persisted JSON uses blob instead of blobId"
    ).not.toContain('"blobId"');
  });
});

describe("file-backed artifact reader and watcher", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("reads and pre-populates file-backed entries through nodeFileReader without creating blobs", async () => {
    const dir = await temporary("artifact-node-reader-");
    const externalPath = join(dir, "doc.md");
    await writeFile(externalPath, "# External\nLine 2\n", "utf8");
    const store = await openStore("memory");
    const artifacts = new Artifacts({
      fileReader: nodeFileReader(),
      store,
    });
    const created = await artifacts.create({
      entries: { "doc.md": { file: externalPath, mime: "text/markdown" } },
      name: "Doc",
      type: "text/markdown",
    });
    const content = required(created.content);
    const entry = content.tree["doc.md"];
    expect(entry, "stored file-backed entry").toEqual({
      bytes: 18,
      digest: await sha256Hex("# External\nLine 2\n"),
      file: externalPath,
      mime: "text/markdown",
      type: "file",
    });
    expect(await store.listBlobs(), "no blobs created").toEqual([]);
    expect(
      decoder.decode((await artifacts.readRoot(content.id))?.blob),
      "full read"
    ).toBe("# External\nLine 2\n");
    const range = required(
      await artifacts.readFileRange(content.id, "doc.md", { end: 10, start: 2 })
    );
    const chunks: Uint8Array[] = [];
    for await (const chunk of range.body) {
      chunks.push(chunk);
    }
    expect(decoder.decode(Buffer.concat(chunks)), "ranged read").toBe(
      "External"
    );

    await artifacts.delete(created.id);
    expect(
      await readFile(externalPath, "utf8"),
      "external file untouched after artifact delete"
    ).toBe("# External\nLine 2\n");
  });

  it("watches unique parent directories only while subscribed, skips re-hashing unchanged stats, ignores siblings, and detects edits, atomic saves and removals", async () => {
    const dir = await temporary("artifact-file-watcher-");
    const first = join(dir, "first.md");
    const second = join(dir, "second.md");
    const sibling = join(dir, "ignored.md");
    await writeFile(first, "v1", "utf8");
    await writeFile(second, "stay", "utf8");
    const store = await openStore("memory");
    const artifacts = new Artifacts({
      fileReader: nodeFileReader(),
      store,
    });
    const created = await artifacts.create({
      entries: {
        "first.md": { file: first, mime: "text/markdown" },
        "second.md": { file: second, mime: "text/markdown" },
      },
      name: "Watched",
      type: "text/markdown",
    });
    const tracked = trackedArtifactFiles(required(created.content).tree);
    expect(tracked, "extracted file-backed entries").toHaveLength(2);

    const watcher = artifactFileWatcher({ debounceMs: 20 });
    onTestFinished(() => watcher.close());
    expect(
      watcher.watchedDirectories(),
      "no watchers before subscribe"
    ).toEqual([]);

    expect(
      await watcher.check(required(tracked[0])),
      "unchanged file check returns null"
    ).toBeNull();
    expect(
      await watcher.check(required(tracked[0])),
      "second check hits stat cache cleanly"
    ).toBeNull();

    const received: ArtifactFileChange[][] = [];
    const unsubscribe = watcher.subscribe(tracked, (changes) => {
      received.push([...changes]);
    });
    expect(
      watcher.watchedDirectories(),
      "deduplicates parent directory across multiple tracked files"
    ).toEqual([dir]);

    await writeFile(sibling, "noise", "utf8");
    const future = new Date(Date.now() + 2000);
    await utimes(first, future, future);
    await delay(100);
    expect(
      received,
      "ignores sibling writes and touch-only mtime bumps without content changes"
    ).toEqual([]);

    await writeFile(first, "v2-direct", "utf8");
    await eventually(() => {
      expect(received.flat()).toContainEqual({
        bytes: 9,
        digest: expect.any(String),
        file: first,
        kind: "changed",
      });
    });
    const v2Digest = await sha256Hex("v2-direct");
    expect(received.flat().at(-1), "direct edit digest").toEqual({
      bytes: 9,
      digest: v2Digest,
      file: first,
      kind: "changed",
    });

    received.length = 0;
    const temp = join(dir, ".first.md.tmp");
    await writeFile(temp, "v3-atomic-save", "utf8");
    await rename(temp, first);
    const v3Digest = await sha256Hex("v3-atomic-save");
    await eventually(() => {
      expect(received.flat()).toContainEqual({
        bytes: 14,
        digest: v3Digest,
        file: first,
        kind: "changed",
      });
    });

    received.length = 0;
    await rm(second);
    await eventually(() => {
      expect(received.flat()).toContainEqual({
        file: second,
        kind: "removed",
      });
    });

    unsubscribe();
    expect(
      watcher.watchedDirectories(),
      "closes parent directory watcher on unsubscribe"
    ).toEqual([]);
  });

  it("isolates throwing subscribers, detects same-size mtime-preserved swaps, and rejects non-regular files without blocking", async () => {
    const dir = await temporary("artifact-watcher-hardening-");
    const target = join(dir, "swap.txt");
    await writeFile(target, "aaaa", "utf8");
    const initialDigest = await sha256Hex("aaaa");
    const tracked = { bytes: 4, digest: initialDigest, file: target };

    const errors: unknown[] = [];
    const watcher = artifactFileWatcher({
      debounceMs: 20,
      onError: (error) => {
        errors.push(error);
      },
    });
    onTestFinished(() => watcher.close());

    expect(
      await watcher.check(tracked),
      "populates stat cache for initial content"
    ).toBeNull();

    const originalStats = await stat(target);
    const replacement = join(dir, ".swap.txt.tmp");
    await writeFile(replacement, "bbbb", "utf8");
    await rename(replacement, target);
    await utimes(target, originalStats.atime, originalStats.mtime);

    const swapped = await watcher.check(tracked);
    expect(
      swapped,
      "detects same-size content replacement when mtime is restored"
    ).toEqual({
      bytes: 4,
      digest: await sha256Hex("bbbb"),
      file: target,
      kind: "changed",
    });

    const latestDigest = await sha256Hex("bbbb");
    const baseline = { bytes: 4, digest: latestDigest, file: target };
    const secondReceived: ArtifactFileChange[][] = [];
    const unsubFirst = watcher.subscribe([baseline], () => {
      throw new Error("first subscriber failed");
    });
    const unsubSecond = watcher.subscribe([baseline], (changes) => {
      secondReceived.push([...changes]);
    });

    await writeFile(target, "cccc", "utf8");
    const thirdDigest = await sha256Hex("cccc");
    await eventually(() => {
      expect(secondReceived.flat()).toContainEqual({
        bytes: 4,
        digest: thirdDigest,
        file: target,
        kind: "changed",
      });
    });
    expect(errors, "forwards subscriber error to onError").toContainEqual(
      expect.objectContaining({ message: "first subscriber failed" })
    );
    unsubFirst();
    unsubSecond();

    const reader = nodeFileReader();
    const subdir = join(dir, "nested");
    await mkdir(subdir);
    await expect(
      Array.fromAsync(reader.read(subdir)),
      "rejects directory as non-regular file"
    ).rejects.toThrow("External file is not a regular file");

    if (process.platform !== "win32") {
      const fifo = join(dir, "named.pipe");
      execFileSync("mkfifo", [fifo]);
      await expect(
        Array.fromAsync(reader.read(fifo)),
        "rejects readerless FIFO without blocking"
      ).rejects.toThrow("External file is not a regular file");
      expect(
        await watcher.check({
          bytes: 0,
          digest: await sha256Hex(""),
          file: fifo,
        }),
        "watcher treats readerless FIFO as removed without blocking"
      ).toEqual({ file: fifo, kind: "removed" });
    }
  });
});
