import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArtifactApplicationError,
  type ArtifactCursor,
  type ArtifactEvent,
  type ArtifactId,
  type ArtifactOperations,
  type ArtifactResolved,
  Artifacts,
  type ArtifactsOptions,
  type BlobFiles,
  type Content,
  type ContentId,
  ContentStateError,
  DuplicateTagError,
  type EntryInputs,
  FileTooLargeError,
  InvalidArtifactInputError,
  runArtifactTransaction,
  StaleContentError,
  type StoredFile,
  TransactionRolledBackError,
  type WriteInput,
} from "@foundry/artifacts";
import { fileResponse } from "@foundry/artifacts/delivery";
import { blobFiles, JsonArtifactStore } from "@foundry/artifacts/node";
import { resolveReference } from "@foundry/artifacts/references";
import { createRegistry } from "@foundry/artifacts/registry";
import type { ArtifactStore } from "@foundry/artifacts/store";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite";
import {
  describeArtifactStore,
  describeArtifacts,
} from "@foundry/artifacts/testing";
import { ReentrantCallError } from "@foundry/lib/turns";
import { sql } from "drizzle-orm";
import { sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { recordingStores } from "./helpers/recording";
import { required } from "./helpers/required";
import { libsqlDatabases } from "./helpers/sqlite";
import { publishedFiles } from "./helpers/staging";

const scratch = mkdtemp(join(tmpdir(), "artifacts-domain-"));
afterAll(async () => rm(await scratch, { force: true, recursive: true }));
const place = async () => join(await scratch, crypto.randomUUID());

const sqliteInMemory = libsqlDatabases("memory");
const recordedEvents = sqliteTable("recorded_events", {
  event: textColumn("event", { mode: "json" }).notNull(),
});
const sqliteOnFile = libsqlDatabases("file");

function scopedStores(open: (scope: string) => ArtifactStore) {
  const scopes = new Map<string, ArtifactStore>();
  return (scope: string) => {
    const store = scopes.get(scope) ?? open(scope);
    scopes.set(scope, store);
    return store;
  };
}

describeArtifactStore(
  "In-memory",
  () => scopedStores(() => new MemoryArtifactStore()),
  { hooked: false }
);
describeArtifacts("In-memory", () => new MemoryArtifactStore());
for (const [location, databases] of [
  ["memory", sqliteInMemory],
  ["file", sqliteOnFile],
] as const) {
  describeArtifactStore(
    `SQLite on libSQL (${location})`,
    async () => {
      const database = await databases.open();
      return scopedStores(
        (scope) => new SqliteArtifactStore({ database, scope })
      );
    },
    {
      hooked: true,
      recording: async () => recordingStores(await databases.open()),
    }
  );
  describeArtifacts(
    `SQLite on libSQL (${location})`,
    async () =>
      new SqliteArtifactStore({ database: await databases.open(), scope: "s" })
  );
}
describeArtifactStore(
  "JSON",
  async () => {
    const directory = await place();
    return (scope: string) =>
      new JsonArtifactStore({ path: join(directory, scope, "records.json") });
  },
  { hooked: false }
);
describeArtifacts(
  "JSON",
  async () => new JsonArtifactStore({ path: join(await place(), "r.json") })
);

interface Adapter {
  readonly blobs?: string;
  readonly files?: BlobFiles;
  readonly store: ArtifactStore;
}

const adapters: readonly (readonly [string, () => Promise<Adapter>])[] = [
  ["memory", async () => ({ store: new MemoryArtifactStore() })],
  [
    "SQLite in memory",
    async () => ({
      store: new SqliteArtifactStore({
        database: await sqliteInMemory.open(),
        scope: "sweep",
      }),
    }),
  ],
  [
    "SQLite on file with blob files",
    async () => {
      const blobs = await place();
      return {
        blobs,
        files: blobFiles(blobs),
        store: new SqliteArtifactStore({
          database: await sqliteOnFile.open(),
          scope: "sweep",
        }),
      };
    },
  ],
  [
    "JSON with blob files",
    async () => {
      const root = await place();
      const blobs = join(root, "blobs");
      return {
        blobs,
        files: blobFiles(blobs),
        store: new JsonArtifactStore({ path: join(root, "records.json") }),
      };
    },
  ],
];

function steppingClock() {
  let now = 1000;
  const clock = () => {
    now += 1;
    return now;
  };
  return Object.assign(clock, { now: () => now });
}

function counter(prefix: string) {
  let next = 0;
  return () => {
    next += 1;
    return `${prefix}${String(next).padStart(4, "0")}`;
  };
}

const decode = (bytes: Uint8Array | undefined) =>
  new TextDecoder().decode(bytes);

function node(content: Content | null | undefined, path: string): StoredFile {
  const entry = required(content).tree[path];
  if (entry?.type !== "file") {
    throw new Error(`Expected a file at ${path}`);
  }
  return entry;
}

async function* stream(...parts: readonly string[]) {
  for (const part of parts) {
    yield await Promise.resolve(new TextEncoder().encode(part));
  }
}

async function body(source: AsyncIterable<Uint8Array>): Promise<string> {
  const parts: Uint8Array[] = [];
  for await (const part of source) {
    parts.push(part);
  }
  return decode(new Uint8Array(await new Blob(parts).arrayBuffer()));
}

describe.each(adapters)("a studio's Artifacts on %s", (_, open) => {
  it("are declared, written, versioned, read back, listed, paged, shared and deleted", async () => {
    const { blobs, files, store } = await open();
    const clock = steppingClock();
    const changed: string[] = [];
    const artifacts = new Artifacts({
      chunkBytes: 8,
      clock,
      ...(files ? { files } : {}),
      id: counter("id-"),
      store,
    });
    artifacts.observe((id, cause) => changed.push(`${cause}:${id}`));
    const pixel = new Uint8Array([137, 80, 78, 71, 0, 255]);

    const page = await artifacts.create({
      entries: {
        "assets/empty": { type: "directory" },
        "assets/logo.png": { bytes: pixel, mime: "image/png" },
        "index.html": { bytes: "<h1>Hello, studio</h1>", mime: "text/html" },
        latest: { target: "index.html", type: "symlink" },
        "styles/site.css": { bytes: "body{}", mime: "text/css" },
      },
      metadata: {
        entries: { style: "styles/site.css" },
        entry: "index.html",
        messageId: "m-1",
        sessionId: "s-1",
        thumbnail: "assets/logo.png",
      },
      name: "Landing page",
      type: "text/html",
    });
    expect(page, "page created").toMatchObject({
      archivedAt: null,
      createdAt: expect.any(Number),
      publishedAt: null,
      status: "draft",
      type: "text/html",
    });
    expect(
      Object.keys(required(page.content).tree).sort(),
      "page tree"
    ).toEqual([
      "assets",
      "assets/empty",
      "assets/logo.png",
      "index.html",
      "latest",
      "styles",
      "styles/site.css",
    ]);
    expect(required(page.content).tree.latest, "symlink kept").toEqual({
      target: "index.html",
      type: "symlink",
    });

    const notes = await artifacts.create({
      entries: {
        "draft.md": { source: stream("# Notes\n", "line one\n", "line two\n") },
        "ünïcødé/日本語.txt": { bytes: "こんにちは", mime: "text/plain" },
      },
      name: "Meeting notes",
      type: "text/markdown",
    });
    const echo = await artifacts.create({
      entries: { "copy.md": { bytes: "# Notes\nline one\nline two\n" } },
      id: "echo" as ArtifactId,
      name: "Echo",
      type: "text/markdown",
    });
    expect(
      node(echo.content, "copy.md").blobId,
      "same bytes, streamed or whole, share one blob"
    ).toBe(node(notes.content, "draft.md").blobId);
    const empty = await artifacts.create({ name: "Empty", type: "files" });
    expect(empty.content, "empty artifact has no content").toBeNull();
    const report = await artifacts.create({
      entries: {
        "report.json": { bytes: '{"ok":true}', mime: "application/json" },
      },
      freeze: { metadata: { label: "first cut" }, tag: "v1" },
      name: "Quarterly report",
      type: "application/json",
    });
    expect(report, "report created frozen and published").toMatchObject({
      content: { metadata: { label: "first cut" }, state: "frozen", tag: "v1" },
      status: "published",
    });

    const pageContent = required(page.contentId);
    expect(decode((await artifacts.readRoot(pageContent))?.blob), "root").toBe(
      "<h1>Hello, studio</h1>"
    );
    expect(
      decode((await artifacts.readNamedRoot(pageContent, "style"))?.blob),
      "named root"
    ).toBe("body{}");
    expect(
      (await artifacts.readThumbnail(pageContent))?.blob,
      "thumbnail"
    ).toEqual(pixel);
    expect(
      await artifacts.readNamedRoot(pageContent, "missing"),
      "unknown root"
    ).toBeNull();
    expect(
      await artifacts.readFile(pageContent, "assets"),
      "directory is no file"
    ).toBeNull();
    expect(
      await artifacts.readFile(pageContent, "nowhere.txt"),
      "missing file"
    ).toBeNull();
    expect(
      decode(
        (
          await artifacts.readFile(
            required(notes.contentId),
            "ünïcødé/日本語.txt"
          )
        )?.blob
      ),
      "unicode path"
    ).toBe("こんにちは");
    expect(
      decode((await artifacts.readRoot(required(report.contentId)))?.blob),
      "single file root"
    ).toBe('{"ok":true}');
    expect(
      await artifacts.readRoot(required(notes.contentId)),
      "no root among several files"
    ).toBeNull();
    const range = required(
      await artifacts.readFileRange(required(notes.contentId), "draft.md", {
        end: 20,
        start: 5,
      })
    );
    expect(range.range, "range bounds").toEqual({ end: 20, start: 5 });
    expect(await body(range.body), "range across chunks").toBe(
      "es\nline one\nlin"
    );
    expect(
      await artifacts.readFileRange(required(notes.contentId), "gone.md", {
        start: 0,
      }),
      "range of a missing file"
    ).toBeNull();

    const pageResolved = required(await artifacts.get(page.id));
    const whole = await fileResponse(
      artifacts,
      required(pageResolved.content),
      "index.html",
      { headers: { "Cache-Control": "no-cache" } }
    );
    expect(
      [whole.status, whole.headers.get("Content-Type"), await whole.text()],
      "served whole"
    ).toEqual([200, "text/html", "<h1>Hello, studio</h1>"]);
    const partial = await fileResponse(
      artifacts,
      required(pageResolved.content),
      "index.html",
      { range: "bytes=4-8" }
    );
    expect(
      [
        partial.status,
        partial.headers.get("Content-Range"),
        await partial.text(),
      ],
      "served partially"
    ).toEqual([206, "bytes 4-8/22", "Hello"]);
    const responses = await Promise.all(
      [
        ["index.html", "bytes=99-"],
        ["assets", null],
        ["../secret", null],
        ["index.html", "bytes=5-2"],
        ["index.html", "items=0-1"],
      ].map(async ([path, header]) => {
        const response = await fileResponse(
          artifacts,
          required(pageResolved.content),
          required(path),
          { range: header ?? null }
        );
        return response.status;
      })
    );
    expect(responses, "unsatisfiable, missing and ignored ranges").toEqual([
      416, 404, 404, 200, 200,
    ]);

    const listed = await artifacts.list();
    expect(
      listed.items.map((a) => a.name),
      "listed in creation order"
    ).toEqual([
      "Landing page",
      "Meeting notes",
      "Echo",
      "Empty",
      "Quarterly report",
    ]);
    const first = await artifacts.list({ limit: 2 });
    const second = await artifacts.list({ cursor: first.nextCursor, limit: 2 });
    const third = await artifacts.list({ cursor: second.nextCursor, limit: 2 });
    expect(
      [...first.items, ...second.items, ...third.items].map((a) => a.id),
      "paged"
    ).toEqual(listed.items.map((a) => a.id));
    expect(third.nextCursor, "last page").toBeUndefined();
    expect(
      (await artifacts.list({ query: "  NOTES " })).items.map((a) => a.name),
      "queried by name"
    ).toEqual(["Meeting notes"]);
    expect(
      (await artifacts.list({ type: "text/markdown" })).items.map((a) => a.id),
      "filtered by type"
    ).toEqual([notes.id, echo.id]);

    const pageMetadata = required(page.content).metadata;
    expect(
      (
        await artifacts.getContent({
          artifactId: page.id,
          messageId: "m-1",
          sessionId: "s-1",
        })
      )?.id,
      "content by message"
    ).toBe(pageContent);
    expect(pageMetadata.messageId, "provenance kept").toBe("m-1");
    expect(
      await artifacts.getContent({
        artifactId: page.id,
        messageId: "m-2",
        sessionId: "s-1",
      }),
      "unknown message"
    ).toBeNull();

    const logo = node(page.content, "assets/logo.png");
    const reworked = await artifacts.write({
      artifactId: page.id,
      changes: {
        put: {
          "about.html": { bytes: "<p>About</p>", mime: "text/html" },
          "assets/copy.png": { blobId: logo.blobId, mime: "image/png" },
          "assets/digest.png": { bytes: logo.bytes, digest: logo.digest },
          "index.html": { bytes: "<h1>Hello again</h1>", mime: "text/html" },
        },
        remove: ["styles", "latest"],
      },
      expectedContentId: pageContent,
      expectedRevision: required(page.content).revision,
      metadata: { entries: null, label: "rework" },
    });
    expect(reworked.id, "written in place").toBe(pageContent);
    expect(reworked.revision, "revision bumped").toBe(
      required(page.content).revision + 1
    );
    expect(
      Object.keys(reworked.tree).sort(),
      "removed a directory and a link"
    ).toEqual([
      "about.html",
      "assets",
      "assets/copy.png",
      "assets/digest.png",
      "assets/empty",
      "assets/logo.png",
      "index.html",
    ]);
    expect(
      [
        node(reworked, "assets/copy.png").blobId,
        node(reworked, "assets/digest.png").blobId,
      ],
      "referenced by id and digest"
    ).toEqual([logo.blobId, logo.blobId]);
    expect(
      node(reworked, "index.html").blobId,
      "owned blob rewritten in place"
    ).toBe(node(page.content, "index.html").blobId);
    expect(reworked.metadata, "metadata patched").toMatchObject({
      entry: "index.html",
      label: "rework",
    });
    expect(reworked.metadata, "metadata key removed").not.toHaveProperty(
      "entries"
    );
    const unchanged = await artifacts.write({
      artifactId: page.id,
      changes: {
        put: {
          "index.html": { bytes: "<h1>Hello again</h1>", mime: "text/html" },
        },
      },
    });
    expect(unchanged.revision, "unchanged write").toBe(reworked.revision);
    await expect(
      artifacts.write({
        artifactId: page.id,
        changes: { put: { "x.txt": { bytes: "x" } } },
        expectedRevision: required(page.content).revision,
      }),
      "stale revision"
    ).rejects.toBeInstanceOf(StaleContentError);

    const published = await artifacts.write({
      artifactId: page.id,
      changes: {},
      freeze: { tag: "launch" },
    });
    expect(published, "frozen by an unchanged write").toMatchObject({
      state: "frozen",
      tag: "launch",
    });
    expect(
      (await artifacts.get(page.id))?.status,
      "published on first freeze"
    ).toBe("published");
    await expect(
      artifacts.write({
        artifactId: page.id,
        changes: { put: { "x.txt": { bytes: "x" } } },
      }),
      "frozen content refuses writes"
    ).rejects.toBeInstanceOf(ContentStateError);
    expect(
      (await artifacts.setMetadata(pageContent, { pinned: true })).metadata,
      "annotation on frozen"
    ).toMatchObject({ pinned: true });
    await expect(
      artifacts.setMetadata(pageContent, { entry: "about.html" }),
      "semantic metadata on frozen"
    ).rejects.toBeInstanceOf(ContentStateError);

    const revised = await artifacts.revise({
      artifactId: page.id,
      changes: {
        put: { "index.html": { bytes: "<h1>v2</h1>", mime: "text/html" } },
      },
      contentId: pageContent,
      expectedRevision: published.revision + 1,
      metadata: { label: "v2" },
    });
    expect(revised.metadata, "successor metadata").toEqual({
      entry: "index.html",
      from: pageContent,
      label: "v2",
      pinned: true,
      thumbnail: "assets/logo.png",
    });
    expect(
      node(revised, "assets/logo.png").blobId,
      "unchanged files shared with the source"
    ).toBe(logo.blobId);
    expect((await artifacts.get(page.id))?.contentId, "revision selected").toBe(
      revised.id
    );
    await artifacts.tag(revised.id, "v2");
    await expect(
      artifacts.tag(revised.id, "launch"),
      "duplicate tag"
    ).rejects.toBeInstanceOf(DuplicateTagError);
    expect(
      (await artifacts.getContent({ artifactId: page.id, tag: "launch" }))?.id,
      "content by tag"
    ).toBe(pageContent);
    expect(
      (await artifacts.listContents(page.id)).map((c) => [
        c.id,
        c.state,
        c.tag,
      ]),
      "versions"
    ).toEqual([
      [pageContent, "frozen", "launch"],
      [revised.id, "ready", "v2"],
    ]);
    expect(
      (await artifacts.listContents(page.id, { state: "ready" })).map(
        (c) => c.id
      ),
      "versions by state"
    ).toEqual([revised.id]);
    expect(
      (await artifacts.listContents(page.id, { tagged: true })).length,
      "tagged versions"
    ).toBe(2);
    expect(await artifacts.tag(revised.id, null), "untagged").toMatchObject({
      tag: null,
    });
    const back = await artifacts.select({
      artifactId: page.id,
      contentId: pageContent,
      expectedContentId: revised.id,
    });
    expect(back.contentId, "older version selected").toBe(pageContent);

    const fork = await artifacts.fork({
      contentId: required(notes.contentId),
      name: "Notes, forked",
    });
    expect(fork, "forked").toMatchObject({
      content: { metadata: { from: notes.contentId }, state: "ready" },
      name: "Notes, forked",
      type: "text/markdown",
    });
    expect(
      (await artifacts.getContent(required(notes.contentId)))?.state,
      "fork freezes its source"
    ).toBe("frozen");
    expect(
      (await artifacts.get(notes.id))?.status,
      "an implied freeze does not publish"
    ).toBe("draft");
    const forkEdit = await artifacts.write({
      artifactId: fork.id,
      changes: { put: { "draft.md": { bytes: "forked" } } },
    });
    expect(
      node(forkEdit, "draft.md").blobId,
      "shared blob not rewritten"
    ).not.toBe(node(notes.content, "draft.md").blobId);
    expect(
      decode(
        (await artifacts.readFile(required(notes.contentId), "draft.md"))?.blob
      ),
      "source bytes intact"
    ).toBe("# Notes\nline one\nline two\n");

    await artifacts.rename(echo.id, "Echo, renamed");
    await artifacts.patchArtifactMetadata(echo.id, {
      sessionId: "s-9",
      topic: "x",
    });
    const patched = await artifacts.patchArtifactMetadata(echo.id, {
      topic: null,
    });
    expect(patched, "renamed and patched").toMatchObject({
      metadata: { sessionId: "s-9" },
      name: "Echo, renamed",
    });
    const archived = await artifacts.archive(empty.id);
    expect(archived.status, "archived").toBe("archived");
    expect(
      (await artifacts.archive(empty.id)).archivedAt,
      "archive again keeps time"
    ).toBe(archived.archivedAt);
    expect(
      (await artifacts.list()).items.map((a) => a.id),
      "archived hidden"
    ).not.toContain(empty.id);
    expect(
      (await artifacts.list({ includeArchived: true })).items.map((a) => a.id),
      "archived listed on request"
    ).toContain(empty.id);
    expect(
      (await artifacts.unarchive(empty.id)).status,
      "unarchived to draft"
    ).toBe("draft");
    await artifacts.archive(report.id);
    expect(
      (await artifacts.unarchive(report.id)).status,
      "unarchived to published"
    ).toBe("published");

    await expect(
      artifacts.deleteContent({ contentId: pageContent }),
      "active content needs a replacement"
    ).rejects.toBeInstanceOf(InvalidArtifactInputError);
    await artifacts.deleteContent({
      contentId: pageContent,
      replacementContentId: revised.id,
    });
    expect(
      (await artifacts.get(page.id))?.contentId,
      "replacement selected"
    ).toBe(revised.id);
    expect(
      await artifacts.getContent(pageContent),
      "deleted content gone"
    ).toBeNull();
    expect(
      decode((await artifacts.readThumbnail(revised.id))?.blob.slice(0, 4)),
      "shared thumbnail kept"
    ).toBe(decode(pixel.slice(0, 4)));

    const scratchpad = await artifacts.revise({
      artifactId: fork.id,
      changes: { put: { "draft.md": { bytes: "scratch" } }, replace: true },
      contentId: forkEdit.id,
      expectedRevision: forkEdit.revision,
    });
    expect(Object.keys(scratchpad.tree), "replaced tree").toEqual(["draft.md"]);
    await artifacts.select({ artifactId: fork.id, contentId: forkEdit.id });
    const swept = await artifacts.sweep({ olderThan: clock.now() + 1 });
    expect(swept, "sweep discards a ready version no one selects").toEqual({
      blobs: 1,
      contents: 1,
    });
    expect(
      (await artifacts.listContents(fork.id)).map((c) => c.id),
      "swept version gone"
    ).toEqual([forkEdit.id]);

    const before = changed.length;
    await artifacts.recover();
    expect(changed.slice(before), "recovery notified").toEqual(
      (await artifacts.list({ includeArchived: true })).items.map(
        (a) => `recovery:${a.id}`
      )
    );
    expect(changed, "commits notified").toContain(`commit:${page.id}`);

    for (const artifact of (await artifacts.list({ includeArchived: true }))
      .items) {
      await artifacts.delete(artifact.id);
    }
    expect((await artifacts.list()).items, "all deleted").toEqual([]);
    expect(await store.listBlobs(), "no blob left").toEqual([]);
    expect(await store.listContents(), "no content left").toEqual([]);
    if (blobs !== undefined) {
      expect(await publishedFiles(blobs), "no blob file left").toEqual([]);
    }
  });
});

async function created(
  artifacts: Artifacts,
  entries: Record<string, string> = { "a.txt": "a" }
): Promise<ArtifactResolved> {
  return artifacts.create({
    entries: Object.fromEntries(
      Object.entries(entries).map(([path, bytes]) => [path, { bytes }])
    ),
    name: "Fixture",
    type: "text/plain",
  });
}

describe("Artifacts refusals", () => {
  it("refuses bad input and stale or unusable state without changing anything", async () => {
    const store = new MemoryArtifactStore();
    const artifacts = new Artifacts({
      maxFileBytes: 16,
      maxTreeBytes: 24,
      store,
    });
    const one = await created(artifacts);
    const other = await created(artifacts);
    const content = required(one.contentId);
    const missing = "missing" as ContentId;
    const nobody = "nobody" as ArtifactId;
    const write =
      (
        input: Omit<WriteInput, "artifactId" | "changes"> & {
          changes?: WriteInput["changes"];
        }
      ) =>
      () =>
        artifacts.write({ artifactId: one.id, changes: {}, ...input });
    const put = (entries: EntryInputs) => write({ changes: { put: entries } });
    const { digest } = node(one.content, "a.txt");
    const cases: Record<string, () => Promise<unknown>> = {
      "blank name": () => artifacts.create({ name: " ", type: "t" }),
      "blank rename": () => artifacts.rename(one.id, " "),
      "blank tag": () => artifacts.tag(content, " "),
      "blank type": () => artifacts.create({ name: "n", type: "" }),
      "clear content that has not failed": () =>
        artifacts.clearFailedContent({
          artifactId: one.id,
          expectedContentId: content,
        }),
      "content of another artifact": () =>
        artifacts.select({ artifactId: other.id, contentId: content }),
      "delete unknown artifact": () => artifacts.delete(nobody),
      "digest with the wrong length": put({ "b.txt": { bytes: 99, digest } }),
      "file over the limit": put({ "big.txt": { bytes: "x".repeat(17) } }),
      "fractional chunk bytes in a transaction": async () =>
        runArtifactTransaction(store, () => Promise.resolve(), {
          chunkBytes: 1.5,
        }),
      "fractional read limit in a transaction": async () =>
        runArtifactTransaction(store, () => Promise.resolve(), {
          maxReadBytes: 0.5,
        }),
      "freeze at a stale revision": () =>
        artifacts.freeze(content, { expectedRevision: 9 as never }),
      "freeze unknown content": () => artifacts.freeze(missing),
      "grace that is no number": async () =>
        new Artifacts({ orphanGraceMs: Number.NaN }),
      "metadata that is no JSON": () =>
        artifacts.patchArtifactMetadata(one.id, { at: new Date() }),
      "negative read limit": async () => new Artifacts({ maxReadBytes: -1 }),
      "pointer to no file": write({ metadata: { entry: "nope.html" } }),
      "read unknown content": () => artifacts.readFile(missing, "a.txt"),
      "recover already aborted": () =>
        artifacts.recover({ signal: AbortSignal.abort() }),
      "recover with a negative grace": () =>
        artifacts.recover({ orphanGraceMs: -1 }),
      "rename unknown artifact": () => artifacts.rename(nobody, "n"),
      "revise another's content": () =>
        artifacts.revise({
          artifactId: other.id,
          contentId: content,
          expectedRevision: 1 as never,
        }),
      "stale content fence": write({ expectedContentId: null }),
      "stream shorter than declared": put({
        "s.txt": { bytes: 9, source: stream("abc") },
      }),
      "taken id": () => artifacts.create({ id: one.id, name: "n", type: "t" }),
      "traversal path": put({ "../x": { bytes: "x" } }),
      "tree over the limit": put({
        "b.txt": { bytes: "x".repeat(12) },
        "c.txt": { bytes: "y".repeat(12) },
      }),
      "unknown blob": put({ "b.txt": { blobId: "nope" as never } }),
      "zero chunk bytes": async () => new Artifacts({ chunkBytes: 0 }),
    };
    const outcomes: Record<string, string> = {};
    for (const [label, attempt] of Object.entries(cases)) {
      outcomes[label] = await attempt().then(
        () => "accepted",
        (error: unknown) => (error as Error).constructor.name
      );
    }
    const invalid = "InvalidArtifactInputError";
    expect(outcomes, "refusals").toEqual({
      "blank name": invalid,
      "blank rename": invalid,
      "blank tag": invalid,
      "blank type": invalid,
      "clear content that has not failed": "ContentStateError",
      "content of another artifact": invalid,
      "delete unknown artifact": "ArtifactNotFoundError",
      "digest with the wrong length": invalid,
      "file over the limit": "FileTooLargeError",
      "fractional chunk bytes in a transaction": "RangeError",
      "fractional read limit in a transaction": "RangeError",
      "freeze at a stale revision": "StaleContentError",
      "freeze unknown content": "ContentNotFoundError",
      "grace that is no number": "RangeError",
      "metadata that is no JSON": "TypeError",
      "negative read limit": "RangeError",
      "pointer to no file": "FilePointerError",
      "read unknown content": "ContentNotFoundError",
      "recover already aborted": "DOMException",
      "recover with a negative grace": "RangeError",
      "rename unknown artifact": "ArtifactNotFoundError",
      "revise another's content": invalid,
      "stale content fence": "StaleContentError",
      "stream shorter than declared": invalid,
      "taken id": "ArtifactExistsError",
      "traversal path": invalid,
      "tree over the limit": "FileTooLargeError",
      "unknown blob": invalid,
      "zero chunk bytes": "RangeError",
    });
    expect(await artifacts.get(one.id), "nothing changed").toEqual(one);
    expect((await artifacts.list()).items.length, "no artifact added").toBe(2);
  });
});

describe("two Artifacts instances over one store", () => {
  it.each(adapters)(
    "see each other's commits and refuse stale writes on %s",
    async (_, open) => {
      const { files, store } = await open();
      const options: ArtifactsOptions = { ...(files ? { files } : {}), store };
      const left = new Artifacts(options);
      const right = new Artifacts(options);
      const artifact = await created(left);
      const fence = {
        artifactId: artifact.id,
        expectedContentId: artifact.contentId,
        expectedRevision: required(artifact.content).revision,
      };
      await right.write({
        ...fence,
        changes: { put: { "a.txt": { bytes: "right" } } },
      });
      await expect(
        left.write({
          ...fence,
          changes: { put: { "a.txt": { bytes: "left" } } },
        }),
        "stale after the other's commit"
      ).rejects.toBeInstanceOf(StaleContentError);
      expect(
        decode(
          (await left.readFile(required(artifact.contentId), "a.txt"))?.blob
        ),
        "read the other's write"
      ).toBe("right");
    }
  );
});

describe("a transaction", () => {
  it.each(adapters)("lands whole or not at all on %s", async (_, open) => {
    const { blobs, files, store } = await open();
    const artifacts = new Artifacts({ ...(files ? { files } : {}), store });
    const artifact = await created(artifacts);
    const filesBefore = blobs ? await publishedFiles(blobs) : [];
    await expect(
      artifacts.transaction(async (scoped) => {
        await scoped.write({
          artifactId: artifact.id,
          changes: { put: { "a.txt": { bytes: "uncommitted bytes" } } },
        });
        await scoped.create({ name: "Never", type: "text/plain" });
        throw new Error("abandoned");
      }),
      "work threw"
    ).rejects.toThrow("abandoned");
    expect(await artifacts.get(artifact.id), "write rolled back").toEqual(
      artifact
    );
    expect((await artifacts.list()).items.length, "create rolled back").toBe(1);
    if (blobs) {
      expect(await publishedFiles(blobs), "published files removed").toEqual(
        filesBefore
      );
    }
    const both = await artifacts.transaction(async (scoped, effects) => {
      const made = await scoped.create({
        entries: { "b.txt": { bytes: "b" } },
        name: "Made",
        type: "text/plain",
      });
      await scoped.write({
        artifactId: made.id,
        changes: { put: { "c.txt": { bytes: "c" } } },
        expectedContentId: made.contentId,
      });
      const after: string[] = [];
      effects.afterCommit(async () => {
        after.push((await artifacts.get(made.id))?.name ?? "missing");
      });
      return { after, made };
    });
    expect(both.after, "after commit sees the commit").toEqual(["Made"]);
    expect(
      Object.keys(
        required((await artifacts.get(both.made.id))?.content).tree
      ).sort(),
      "both operations landed"
    ).toEqual(["b.txt", "c.txt"]);
  });
});

describe("Content another producer writes", () => {
  it("is kept while generating, cleared when it failed, and swept once unselected", async () => {
    const store = new MemoryArtifactStore();
    const clock = steppingClock();
    const artifacts = new Artifacts({ clock, store });
    const artifact = await created(artifacts);
    const ready = required(artifact.content);
    const version = (id: string, state: Content["state"]): Content => ({
      ...ready,
      id: id as ContentId,
      metadata:
        state === "failed" ? { failure: { code: "x", message: "boom" } } : {},
      revision: 1 as never,
      state,
    });
    await store.commit({
      putContents: [
        version("generating", "generating"),
        version("failed", "failed"),
      ],
    });
    await expect(
      artifacts.select({
        artifactId: artifact.id,
        contentId: "generating" as ContentId,
      }),
      "unusable content cannot displace usable"
    ).rejects.toBeInstanceOf(ContentStateError);
    await expect(
      artifacts.fork({ contentId: "failed" as ContentId }),
      "failed content cannot fork"
    ).rejects.toBeInstanceOf(ContentStateError);
    await expect(
      artifacts.freeze("generating" as ContentId),
      "generating content cannot freeze"
    ).rejects.toBeInstanceOf(ContentStateError);
    expect(
      await resolveReference(artifacts, {
        artifactId: artifact.id,
        contentId: "generating" as ContentId,
      }),
      "reference to generating content"
    ).toEqual({ reason: "content-unusable", status: "unavailable" });
    await store.commit({
      putArtifacts: [{ ...artifact, contentId: "failed" as ContentId }],
    });
    await expect(
      artifacts.write({ artifactId: artifact.id, changes: {} }),
      "failed content refuses writes"
    ).rejects.toBeInstanceOf(ContentStateError);
    const cleared = await artifacts.clearFailedContent({
      artifactId: artifact.id,
      expectedContentId: "failed" as ContentId,
    });
    expect(cleared.content, "cleared").toBeNull();
    const firstPage = await artifacts.sweep({
      limit: 1,
      olderThan: clock() + 1,
    });
    const rest = await artifacts.sweep({
      cursor: firstPage.nextCursor,
      limit: 5,
      olderThan: clock() + 1,
    });
    expect(
      firstPage.contents + rest.contents,
      "ready and failed swept, generating kept"
    ).toBe(2);
    expect(
      (await artifacts.listContents(artifact.id)).map((c) => c.state),
      "generating survives a sweep"
    ).toEqual(["generating"]);
  });
});

describe("a host that resolves references through a registry", () => {
  it("finds the handler for an Artifact's entry and reads it", async () => {
    const artifacts = new Artifacts();
    const site = await artifacts.create({
      entries: {
        "out/index.html": { bytes: "<h1>Built</h1>", mime: "text/html" },
        "src/main.ts": { bytes: "main" },
      },
      metadata: { entry: "out/index.html" },
      name: "Site",
      type: "application/x-site",
    });
    const registry = createRegistry({
      fallback: "download",
      handlers: {
        audio: "player",
        html: "preview",
        image: "image",
        structured: "json",
        video: "player",
      },
    });
    registry.register({ base: "structured", type: "composition" });
    registry.register({ handler: "module", type: "module" });
    expect(
      () => registry.register({ type: "module" }),
      "duplicate type"
    ).toThrow("already registered");
    const target = await resolveReference(artifacts, { artifactId: site.id });
    if (target.status !== "available") {
      throw new Error(target.reason);
    }
    expect(registry.resolve(target), "entry decides the base").toEqual({
      base: "html",
      handler: "preview",
      type: "application/x-site",
    });
    expect(
      [
        "composition",
        "module",
        " Image/PNG; q=1",
        "application/ld+json",
        "text/markdown",
        "video/mp4",
        "audio/mpeg",
        "application/octet-stream",
        "",
      ].map(
        (type) =>
          registry.resolve({ artifact: { type }, entry: target.entry }).handler
      ),
      "handlers by type"
    ).toEqual([
      "json",
      "module",
      "image",
      "json",
      "download",
      "player",
      "player",
      "preview",
      "preview",
    ]);
    const references = await Promise.all(
      [
        { artifactId: "nope" as ArtifactId },
        { artifactId: site.id, contentId: "nope" as ContentId },
        { artifactId: site.id, path: "a//b" },
        { artifactId: site.id, path: "src/main.ts" },
      ].map(async (reference) => {
        const result = await resolveReference(artifacts, reference);
        return result.status === "available" ? result.path : result.reason;
      })
    );
    expect(references, "references").toEqual([
      "artifact-missing",
      "content-missing",
      "path-invalid",
      "src/main.ts",
    ]);
  });
});

function objectStorage(urlBase?: string) {
  const objects = new Map<
    string,
    { readonly bytes: Uint8Array; modifiedAt: Date }
  >();
  let next = 0;
  const files: BlobFiles = {
    async *list() {
      for (const [path, { modifiedAt }] of [...objects]) {
        yield await Promise.resolve({ modifiedAt, path });
      }
    },
    publish(bytes) {
      next += 1;
      const path = `object-${String(next)}`;
      objects.set(path, { bytes: bytes.slice(), modifiedAt: new Date(0) });
      return Promise.resolve(path);
    },
    async *read(path, { start, end }) {
      const object = objects.get(path);
      if (object !== undefined) {
        yield await Promise.resolve(object.bytes.slice(start, end));
      }
    },
    remove(path) {
      objects.delete(path);
      return Promise.resolve();
    },
    ...(urlBase === undefined
      ? {}
      : {
          url: (path: string, options?: { readonly contentType?: string }) =>
            Promise.resolve(`${urlBase}/${path}?type=${options?.contentType}`),
        }),
  };
  return { files, objects };
}

describe("a transaction that reads what it has changed", () => {
  it("lists, finds and pages its pending records as the store will once they land", async () => {
    const store = new MemoryArtifactStore();
    const clock = steppingClock();
    const artifacts = new Artifacts({ clock, store });
    const kept = await created(artifacts, { "k.txt": "keep" });
    const renamed = await created(artifacts);
    const archived = await created(artifacts);
    const deleted = await created(artifacts);
    const listings = async (operations: ArtifactOperations) => {
      const walked: string[][] = [];
      for (const filter of [
        {},
        { includeArchived: true },
        { query: " keep " },
        { includeArchived: true, type: "image/png" },
      ]) {
        for (const limit of [1, 2, 20]) {
          let cursor: ArtifactCursor | undefined;
          const names: string[] = [];
          do {
            const page = await operations.list({ ...filter, cursor, limit });
            names.push(...page.items.map((a) => a.name));
            cursor = page.nextCursor;
          } while (cursor);
          walked.push(names);
        }
      }
      return walked;
    };
    const inside = await artifacts.transaction(async (scoped) => {
      await scoped.rename(renamed.id, "Keep renamed");
      await scoped.archive(archived.id);
      await scoped.delete(deleted.id);
      const added = await scoped.create({
        entries: { "p.png": { bytes: "png" } },
        metadata: { messageId: "m", sessionId: "s" },
        name: "Keep added",
        type: "image/png",
      });
      const addedContent = required(added.contentId);
      await scoped.tag(addedContent, "pending");
      const second = await scoped.revise({
        artifactId: added.id,
        contentId: addedContent,
        expectedRevision: required(await scoped.getContent(addedContent))
          .revision,
      });
      await scoped.select({ artifactId: added.id, contentId: addedContent });
      await scoped.tag(required(kept.contentId), "stored");
      return {
        addedContent,
        byLookup: (
          await scoped.getContent({
            artifactId: added.id,
            messageId: "m",
            sessionId: "s",
          })
        )?.id,
        byStoredTag: (
          await scoped.getContent({ artifactId: kept.id, tag: "stored" })
        )?.id,
        byTag: (
          await scoped.getContent({ artifactId: added.id, tag: "pending" })
        )?.id,
        listed: await listings(scoped),
        second: second.id,
        states: (
          await scoped.listContents(added.id, { state: ["frozen"] })
        ).map((c) => c.id),
        swept: await scoped.sweep({ limit: 10, olderThan: clock() + 10 }),
        tagged: (await scoped.listContents(added.id, { tagged: true })).length,
      };
    });
    expect(inside.listed, "pending listings match committed").toEqual(
      await listings(artifacts)
    );
    expect(
      [
        inside.byTag,
        inside.byLookup,
        inside.byStoredTag,
        inside.states,
        inside.tagged,
      ],
      "pending lookups"
    ).toEqual([
      inside.addedContent,
      inside.addedContent,
      kept.contentId,
      [inside.addedContent],
      1,
    ]);
    expect(inside.swept.contents, "pending version swept").toBe(1);
    expect(
      await artifacts.getContent(inside.second),
      "swept version never landed"
    ).toBeNull();
  });
});

describe("a cloud host", () => {
  it("attaches objects it uploaded itself, redirects reads, bounds reads and prunes orphans", async () => {
    const { files, objects } = objectStorage("https://cdn.example.test");
    const store = new MemoryArtifactStore();
    const now = Date.parse("2026-10-15T12:00:00Z");
    const artifacts = new Artifacts({
      clock: () => now,
      files,
      id: counter("cloud-"),
      maxReadBytes: 8,
      store,
    });
    const uploaded = new TextEncoder().encode("uploaded by the host");
    objects.set("uploads/one", { bytes: uploaded, modifiedAt: new Date(now) });
    const digest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", uploaded)),
      (byte) => byte.toString(16).padStart(2, "0")
    ).join("");
    const external = {
      bytes: uploaded.byteLength,
      digest,
      mime: "text/plain",
      path: "uploads/one",
    };
    const { effects, value: video } = await runArtifactTransaction(
      store,
      (operations) =>
        operations.create({
          entries: { "a.txt": external, "b.txt": external },
          name: "Upload",
          type: "text/plain",
        }),
      { clock: () => now, files, id: counter("tx-") }
    );
    expect(video.id, "ids from the host").toBe("tx-0001");
    expect(effects.published.size, "nothing published by the substrate").toBe(
      0
    );
    expect(node(video.content, "a.txt").blobId, "one object, one blob").toBe(
      node(video.content, "b.txt").blobId
    );
    const again = await artifacts.create({
      entries: { "c.txt": { ...external, path: "uploads/copy" } },
      name: "Same bytes elsewhere",
      type: "text/plain",
    });
    expect(
      node(again.content, "c.txt").blobId,
      "same digest reuses the blob"
    ).toBe(node(video.content, "a.txt").blobId);
    const content = required(video.content);
    await expect(
      artifacts.readFile(content.id, "a.txt"),
      "read over maxReadBytes"
    ).rejects.toBeInstanceOf(FileTooLargeError);
    expect(
      await artifacts.resolveFileUrl(content.id, "a.txt", {
        expiresInSeconds: 60,
      }),
      "presigned url"
    ).toBe("https://cdn.example.test/uploads/one?type=text/plain");
    const redirected = await fileResponse(artifacts, content, "a.txt", {
      redirect: true,
    });
    expect(
      [
        redirected.status,
        redirected.headers.get("Location"),
        redirected.headers.get("Cache-Control"),
      ],
      "redirected"
    ).toEqual([
      302,
      "https://cdn.example.test/uploads/one?type=text/plain",
      "private, no-store",
    ]);
    const local = new Artifacts({
      files: objectStorage("file:///etc").files,
      store,
    });
    const served = await fileResponse(local, content, "a.txt", {
      range: "bytes=0-7",
      redirect: true,
    });
    expect(
      [served.status, served.headers.get("Location")],
      "no redirect to a non-http url"
    ).toEqual([206, null]);
    await expect(
      runArtifactTransaction(store, (operations) =>
        operations.create({
          entries: { "x.txt": { ...external, digest: "f".repeat(64) } },
          name: "Clash",
          type: "text/plain",
        })
      ),
      "path owned by another blob"
    ).rejects.toThrow("already belongs to another blob");
    const badExternal = await Promise.all(
      [
        { ...external, path: "../escape" },
        { ...external, path: " padded" },
        { ...external, digest: "NOT-HEX" },
        { ...external, bytes: -1 },
      ].map((entry) =>
        artifacts
          .create({
            entries: { "x.txt": entry },
            name: "Bad",
            type: "text/plain",
          })
          .catch((error: unknown) => error)
      )
    );
    expect(
      badExternal.map((error) => error instanceof InvalidArtifactInputError),
      "bad external inputs"
    ).toEqual([true, true, true, true]);

    const page = await artifacts.create({
      entries: { "page.html": { bytes: "<b>a</b>", mime: "text/html" } },
      name: "Hosted",
      type: "text/html",
    });
    expect([...objects.keys()].sort(), "bytes published as an object").toEqual([
      "object-1",
      "uploads/one",
    ]);
    expect(
      decode(
        (await artifacts.readFile(required(page.contentId), "page.html"))?.blob
      ),
      "read from object storage"
    ).toBe("<b>a</b>");
    objects.set("orphan-old", {
      bytes: uploaded,
      modifiedAt: new Date(now - 120_000),
    });
    objects.set("orphan-recent", {
      bytes: uploaded,
      modifiedAt: new Date(now - 10_000),
    });
    objects.set("orphan-future", {
      bytes: uploaded,
      modifiedAt: new Date(now + 60_000),
    });
    await artifacts.recover({ orphanGraceMs: 60_000 });
    expect([...objects.keys()].sort(), "pruned past the grace").toEqual([
      "object-1",
      "orphan-future",
      "orphan-recent",
      "uploads/one",
    ]);
    await artifacts.recover();
    expect([...objects.keys()].sort(), "pruned without grace").toEqual([
      "object-1",
      "orphan-future",
      "uploads/one",
    ]);
    await artifacts.delete(page.id);
    expect(objects.has("object-1"), "object removed with its artifact").toBe(
      false
    );
  });
});

describe("a host that applies each commit", () => {
  it("hears every commit, learns which ones it failed to apply, and replays them page by page", async () => {
    const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
    const applied: string[] = [];
    const heard: string[] = [];
    const errors = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const stopHearing = artifacts.observe((id, cause) =>
      heard.push(`${cause}:${id}`)
    );
    const stopFailing = artifacts.observe(() => {
      throw new Error("observer down");
    });
    const failing = new Set<string>();
    const unbind = artifacts.bind((id) => {
      if (failing.has(id)) {
        return Promise.reject(new Error("disk full"));
      }
      applied.push(id);
      return Promise.resolve();
    });
    const one = await created(artifacts);
    expect(applied, "applied before returning").toEqual([one.id]);
    failing.add(one.id);
    const failure = await artifacts
      .write({
        artifactId: one.id,
        changes: { put: { "a.txt": { bytes: "b" } } },
      })
      .catch((error: unknown) => error);
    expect(failure, "application failure").toBeInstanceOf(
      ArtifactApplicationError
    );
    expect(failure, "the write committed").toMatchObject({
      artifactIds: [one.id],
      committed: true,
    });
    expect(
      decode(
        (await artifacts.readFile(required(one.contentId), "a.txt"))?.blob
      ),
      "committed bytes"
    ).toBe("b");
    failing.clear();
    const two = await created(artifacts);
    const three = await created(artifacts);
    applied.length = 0;
    heard.length = 0;
    const first = await artifacts.recover({ limit: 2 });
    const rest = await artifacts.recover({
      cursor: first.nextCursor,
      limit: 2,
    });
    expect(rest.nextCursor, "replayed to the end").toBeUndefined();
    expect(applied.sort(), "replayed in pages").toEqual(
      [one.id, two.id, three.id].sort()
    );
    expect(heard.sort(), "heard as recovery").toEqual(
      [one.id, two.id, three.id].map((id) => `recovery:${id}`).sort()
    );
    expect(
      errors,
      "a failing observer is reported, not thrown"
    ).toHaveBeenCalled();
    stopFailing();
    stopHearing();
    unbind();
    await artifacts.rename(one.id, "Quiet");
    expect(heard.length, "unobserved").toBe(3);
    errors.mockRestore();
  });
});

describe("work inside a transaction", () => {
  it("uses only its own operations, rolls back whole on a caught failure, and expires afterwards", async () => {
    const artifacts = new Artifacts();
    const one = await created(artifacts);
    const handle = await artifacts.transaction(async (scoped) => {
      const refused = await Promise.all(
        [
          () => artifacts.get(one.id),
          () => artifacts.rename(one.id, "outer"),
          () => created(artifacts),
          () => artifacts.transaction(() => Promise.resolve()),
          () => artifacts.recover(),
          () => artifacts.freeze(required(one.contentId)),
        ].map((call) => call().catch((error: unknown) => error))
      );
      expect(
        refused.map((error) => error instanceof ReentrantCallError),
        "outer calls refused"
      ).toEqual([true, true, true, true, true, true]);
      await scoped.patchArtifactMetadata(one.id, { step: 1 });
      expect(
        (await scoped.get(one.id))?.metadata,
        "reads its own write"
      ).toEqual({
        step: 1,
      });
      const range = required(
        await scoped.readFileRange(required(one.contentId), "a.txt", {
          start: 0,
        })
      );
      expect(await body(range.body), "reads a range of its own").toBe("a");
      return scoped;
    });
    await expect(handle.list(), "handle expired").rejects.toThrow("settled");
    let caught: unknown;
    const rolledBack = artifacts.transaction(async (scoped) => {
      await scoped.patchArtifactMetadata(one.id, { step: 2 });
      await scoped
        .create({
          entries: { "a.txt": { bytes: "a" } },
          metadata: { entry: "missing.txt" },
          name: "Partial",
          type: "text/plain",
        })
        .catch((error: unknown) => {
          caught = error;
        });
    });
    await expect(rolledBack, "rolled back").rejects.toBeInstanceOf(
      TransactionRolledBackError
    );
    await expect(rolledBack, "with the caught cause").rejects.toMatchObject({
      cause: caught,
    });
    expect((await artifacts.get(one.id))?.metadata, "first step kept").toEqual({
      step: 1,
    });
    expect((await artifacts.list()).items.length, "nothing created").toBe(1);
    const later = Promise.withResolvers<void>();
    let scheduled: Promise<unknown> = Promise.resolve();
    await artifacts.transaction(() => {
      scheduled = later.promise.then(() =>
        artifacts.patchArtifactMetadata(one.id, { later: true })
      );
      return Promise.resolve();
    });
    later.resolve();
    await scheduled;
    expect(
      (await artifacts.get(one.id))?.metadata,
      "work that outlives its transaction runs on its own"
    ).toEqual({ later: true, step: 1 });
  });
});

describe("a host that records change events in its own table", () => {
  it("receives each commit's events once, in order, and none for a change that does not land", async () => {
    const database = await sqliteInMemory.open();
    await database.run(
      sql`CREATE TABLE "recorded_events" ("event" text NOT NULL)`
    );
    const commits: string[][] = [];
    const store = new SqliteArtifactStore({
      database,
      onCommit: async (transaction, write) => {
        commits.push((write.events ?? []).map((event) => event.type));
        for (const event of write.events ?? []) {
          await transaction.insert(recordedEvents).values({ event });
        }
      },
      scope: "host",
    });
    const clock = steppingClock();
    const artifacts = new Artifacts({ clock, store });
    const text = { name: "A", type: "text/plain" } as const;
    const batches = async (run: () => Promise<unknown>) => {
      const from = commits.length;
      await run().catch(() => undefined);
      return commits.slice(from);
    };
    const one = await artifacts.create({
      ...text,
      entries: { "a.txt": { bytes: "a" } },
      freeze: { metadata: { title: "one" }, tag: "v1" },
    });
    expect(commits, "create with freeze").toEqual([
      [
        "artifact.created",
        "artifact.written",
        "artifact.tagged",
        "artifact.updated",
        "artifact.frozen",
        "artifact.published",
      ],
    ]);
    const first = required(one.contentId);
    let second = first;
    const revise = async () => {
      second = (
        await artifacts.revise({
          artifactId: one.id,
          contentId: first,
          expectedRevision: required(await artifacts.getContent(first))
            .revision,
        })
      ).id;
    };
    const ready = await artifacts.create({
      ...text,
      entries: { "r.txt": { bytes: "r" } },
    });
    const steps: readonly [string, () => Promise<unknown>, string[][]][] = [
      ["revise frozen", revise, [["artifact.revised"]]],
      [
        "write in place, twice the same",
        async () => {
          await artifacts.write({
            artifactId: one.id,
            changes: { put: { "a.txt": { bytes: "b" } } },
          });
          await artifacts.write({
            artifactId: one.id,
            changes: { put: { "a.txt": { bytes: "b" } } },
          });
        },
        [["artifact.written"]],
      ],
      [
        "freeze a later version",
        () => artifacts.freeze(second),
        [["artifact.frozen"]],
      ],
      ["freeze again", () => artifacts.freeze(second), []],
      [
        "select and select again",
        async () => {
          await artifacts.select({ artifactId: one.id, contentId: first });
          await artifacts.select({ artifactId: one.id, contentId: first });
        },
        [["artifact.selected"]],
      ],
      [
        "artifact changes and no-ops",
        async () => {
          for (const run of [
            () => artifacts.rename(one.id, "B"),
            () => artifacts.rename(one.id, "B"),
            () => artifacts.patchArtifactMetadata(one.id, { pinned: true }),
            () => artifacts.patchArtifactMetadata(one.id, {}),
            () => artifacts.archive(one.id),
            () => artifacts.unarchive(one.id),
            () => artifacts.unarchive(one.id),
          ]) {
            await run();
          }
        },
        [
          ["artifact.renamed"],
          ["artifact.updated"],
          ["artifact.archived"],
          ["artifact.unarchived"],
        ],
      ],
      [
        "tag, same tag, untag, metadata, same metadata",
        async () => {
          await artifacts.tag(second, "v2");
          await artifacts.tag(second, "v2");
          await artifacts.tag(second, null);
          await artifacts.setMetadata(second, { label: "x" });
          await artifacts.setMetadata(second, { label: "x" });
        },
        [["artifact.tagged"], ["artifact.tagged"], ["artifact.updated"]],
      ],
      [
        "fork a frozen source",
        () => artifacts.fork({ contentId: first }),
        [["artifact.forked"]],
      ],
      [
        "fork a ready source",
        () => artifacts.fork({ contentId: required(ready.contentId) }),
        [["artifact.frozen", "artifact.forked"]],
      ],
      [
        "discard a version, selecting another",
        () =>
          artifacts.deleteContent({
            contentId: first,
            replacementContentId: second,
          }),
        [["artifact.selected", "artifact.discarded"]],
      ],
      [
        "a transaction of three",
        () =>
          artifacts.transaction(async (scoped) => {
            await scoped.archive(one.id);
            await scoped.rename(one.id, "C");
            await scoped.patchArtifactMetadata(one.id, { updated: true });
          }),
        [["artifact.archived", "artifact.renamed", "artifact.updated"]],
      ],
      [
        "a transaction whose refusal wrote nothing",
        () =>
          artifacts.transaction(async (scoped) => {
            await scoped.create({ ...text, id: one.id }).catch(() => undefined);
            await scoped.unarchive(one.id);
          }),
        [["artifact.unarchived"]],
      ],
      [
        "a transaction whose refusal wrote part",
        () =>
          artifacts.transaction(async (scoped) => {
            await scoped.rename(one.id, "D");
            await scoped
              .create({
                ...text,
                entries: { "a.txt": { bytes: "a" } },
                metadata: { entry: "missing.txt" },
              })
              .catch(() => undefined);
          }),
        [],
      ],
      [
        "a transaction that throws",
        () =>
          artifacts.transaction(async (scoped) => {
            await scoped.rename(one.id, "E");
            throw new Error("gave up");
          }),
        [],
      ],
      [
        "a refused check",
        () =>
          artifacts.write({
            artifactId: one.id,
            changes: { put: { "../x": { bytes: "x" } } },
          }),
        [],
      ],
      [
        "a rename to unstorable text",
        () => artifacts.rename(one.id, "nul\u0000"),
        [],
      ],
      ["delete", () => artifacts.delete(one.id), [["artifact.removed"]]],
    ];
    for (const [label, run, expected] of steps) {
      expect(await batches(run), label).toEqual(expected);
    }
    const rows = (await database.select().from(recordedEvents)).map(
      (row) => row.event as ArtifactEvent
    );
    expect(rows.at(-1), "removal names what it removed").toStrictEqual({
      artifactId: one.id,
      artifactType: "text/plain",
      at: expect.any(String),
      id: expect.any(String),
      name: "C",
      type: "artifact.removed",
    });
    expect(new Set(rows.map((row) => row.id)).size, "unique event ids").toBe(
      rows.length
    );
    expect(
      rows.every((row) => new Date(row.at).toISOString() === row.at),
      "ISO times"
    ).toBe(true);
  });
});

describe("a store that offers only what every store must", () => {
  it("serves lookups, attachments, sweeps and recovery without the optional methods", async () => {
    const base = new MemoryArtifactStore();
    const store: ArtifactStore = {
      commit: (write) => base.commit(write),
      findBlobs: (digest) => base.findBlobs(digest),
      findReferences: (id) => base.findReferences(id),
      getArtifact: (id) => base.getArtifact(id),
      getBlob: (id) => base.getBlob(id),
      getContent: (id) => base.getContent(id),
      listArtifacts: async (query) => ({
        artifacts: (await base.listArtifacts(query)).artifacts,
      }),
      listBlobs: () => base.listBlobs(),
      listContents: (artifactId) => base.listContents(artifactId),
    };
    const { files, objects } = objectStorage();
    const clock = steppingClock();
    const artifacts = new Artifacts({ clock, files, store });
    const one = await artifacts.create({
      entries: { "a.txt": { bytes: "one" } },
      metadata: { messageId: "m", sessionId: "s" },
      name: "One",
      type: "text/plain",
    });
    const two = await created(artifacts, { "b.txt": "two" });
    const first = required(one.contentId);
    await artifacts.tag(first, "v1");
    const stored = required(
      await base.getBlob(node(one.content, "a.txt").blobId)
    );
    const attached = await artifacts.write({
      artifactId: two.id,
      changes: {
        put: {
          "c.txt": {
            bytes: stored.byteLength,
            digest: stored.digest,
            path: required(stored.path),
          },
        },
      },
    });
    expect(
      node(attached, "c.txt").blobId,
      "attached by path without getBlobByPath"
    ).toBe(stored.id);
    expect(
      [
        (await artifacts.getContent({ artifactId: one.id, tag: "v1" }))?.id,
        (
          await artifacts.getContent({
            artifactId: one.id,
            messageId: "m",
            sessionId: "s",
          })
        )?.id,
      ],
      "lookups by scan"
    ).toEqual([first, first]);
    const page = await artifacts.list({ limit: 1 });
    expect([page.items.length, page.total], "no total").toEqual([1, undefined]);
    const frozen = await artifacts.freeze(first, {
      expectedRevision: required(await artifacts.getContent(first)).revision,
    });
    const second = await artifacts.revise({
      artifactId: one.id,
      changes: { put: { "a.txt": { bytes: "second" } } },
      contentId: first,
      expectedRevision: frozen.revision,
    });
    await artifacts.select({ artifactId: one.id, contentId: first });
    const swept = await artifacts.sweep({ limit: 5, olderThan: clock() + 1 });
    expect(swept.contents, "paged sweep by scan").toBe(1);
    expect(await artifacts.getContent(second.id), "swept").toBeNull();
    objects.set("orphan", {
      bytes: new Uint8Array(1),
      modifiedAt: new Date(0),
    });
    await artifacts.recover();
    expect(objects.has("orphan"), "orphan pruned by scan").toBe(false);
    expect(
      decode((await artifacts.readFile(attached.id, "c.txt"))?.blob),
      "attached bytes kept"
    ).toBe("one");
  });
});

describe.each([
  {
    name: "memory",
    open: () => Promise.resolve(new MemoryArtifactStore()),
  },
  {
    name: "sqlite",
    open: async () =>
      new SqliteArtifactStore({
        database: await sqliteInMemory.open(),
        exactTotal: true,
        scope: "exclude-types-and-description",
      }),
  },
])("type exclusion and description metadata on $name", ({ open }) => {
  it("excludes system types across paged queries, transactions, and validates description metadata", async () => {
    const store = await open();
    const clock = steppingClock();
    const artifacts = new Artifacts({ clock, store });

    const note = await artifacts.create({
      entries: { "note.md": { bytes: "# Hello" } },
      name: "Note",
      type: "text/markdown",
    });
    const mod = await artifacts.create({
      entries: { "mod.json": { bytes: "{}" } },
      name: "Internal Module",
      type: "application/vnd.foundry.module+json",
    });
    const sheet = await artifacts.create({
      entries: { "sheet.json": { bytes: "{}" } },
      name: "Sheet",
      type: "application/vnd.foundry.workbook+json",
    });

    await artifacts.patchArtifactMetadata(note.id, {
      description: "Meeting notes",
    });
    expect(
      (await artifacts.get(note.id))?.metadata.description,
      "description stored"
    ).toBe("Meeting notes");
    await expect(
      artifacts.patchArtifactMetadata(note.id, { description: 42 }),
      "non-string description rejected"
    ).rejects.toThrow("Metadata");
    await artifacts.patchArtifactMetadata(note.id, { description: null });
    expect(
      (await artifacts.get(note.id))?.metadata.description,
      "description cleared"
    ).toBeUndefined();

    const firstPage = await artifacts.list({
      excludeTypes: [
        "application/vnd.foundry.module+json",
        "application/vnd.foundry.module+json",
      ],
      limit: 1,
    });
    expect(
      [firstPage.items.map((item) => item.id), firstPage.total],
      "first page excludes system type with exact total"
    ).toEqual([[note.id], 2]);
    expect(firstPage.nextCursor, "cursor returned").toBeDefined();

    const secondPage = await artifacts.list({
      cursor: firstPage.nextCursor,
      excludeTypes: ["application/vnd.foundry.module+json"],
      limit: 5,
    });
    expect(
      [secondPage.items.map((item) => item.id), secondPage.total],
      "second page returns remaining user artifact"
    ).toEqual([[sheet.id], 2]);

    const emptyIntersection = await artifacts.list({
      excludeTypes: ["application/vnd.foundry.module+json"],
      type: "application/vnd.foundry.module+json",
    });
    expect(
      [emptyIntersection.items.length, emptyIntersection.total],
      "same type included and excluded yields empty page"
    ).toEqual([0, 0]);

    await artifacts.transaction(async (scoped) => {
      await scoped.create({
        name: "Pending Module",
        type: "application/vnd.foundry.module+json",
      });
      const pending = await scoped.create({
        name: "Pending Text",
        type: "text/plain",
      });
      const listed = await scoped.list({
        excludeTypes: ["application/vnd.foundry.module+json"],
      });
      expect(
        listed.items.map((item) => item.id),
        "transaction listing excludes pending and stored system types"
      ).toEqual([note.id, sheet.id, pending.id]);
      expect(
        listed.items.some((item) => item.id === mod.id),
        "stored excluded artifact absent"
      ).toBe(false);
    });
  });
});
