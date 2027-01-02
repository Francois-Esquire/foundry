import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ArtifactId,
  type ArtifactResolved,
  Artifacts,
  type ArtifactsOptions,
  type BlobFiles,
  type Content,
  type ContentId,
  ContentStateError,
  DuplicateTagError,
  type EntryInputs,
  InvalidArtifactInputError,
  runArtifactTransaction,
  StaleContentError,
  type StoredFile,
  type WriteInput,
} from "@foundry/artifacts";
import { fileResponse } from "@foundry/artifacts/delivery";
import { blobFiles, JsonArtifactStore } from "@foundry/artifacts/node";
import { resolveReference } from "@foundry/artifacts/references";
import { createRegistry } from "@foundry/artifacts/registry";
import type { ArtifactStore } from "@foundry/artifacts/store";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { required } from "./helpers/required";
import { libsqlDatabases } from "./helpers/sqlite";
import { publishedFiles } from "./helpers/staging";

const scratch = mkdtemp(join(tmpdir(), "artifacts-domain-"));

afterAll(async () => rm(await scratch, { force: true, recursive: true }));

const place = async () => join(await scratch, crypto.randomUUID());

const sqliteInMemory = libsqlDatabases("memory");

const sqliteOnFile = libsqlDatabases("file");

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
  let length = 0;
  for await (const part of source) {
    parts.push(part);
    length += part.byteLength;
  }
  const merged = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    merged.set(part, offset);
    offset += part.byteLength;
  }
  return decode(merged);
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
      node(echo.content, "copy.md").blob,
      "same bytes, streamed or whole, share one blob"
    ).toBe(node(notes.content, "draft.md").blob);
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
    const logoBlob = required(logo.blob);
    const reworked = await artifacts.write({
      artifactId: page.id,
      changes: {
        put: {
          "about.html": { bytes: "<p>About</p>", mime: "text/html" },
          "assets/copy.png": { blobId: logoBlob, mime: "image/png" },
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
        node(reworked, "assets/copy.png").blob,
        node(reworked, "assets/digest.png").blob,
      ],
      "referenced by id and digest"
    ).toEqual([logoBlob, logoBlob]);
    expect(
      node(reworked, "index.html").blob,
      "owned blob rewritten in place"
    ).toBe(node(page.content, "index.html").blob);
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
      node(revised, "assets/logo.png").blob,
      "unchanged files shared with the source"
    ).toBe(logoBlob);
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
      node(forkEdit, "draft.md").blob,
      "shared blob not rewritten"
    ).not.toBe(node(notes.content, "draft.md").blob);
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
        scope: "status-and-description",
      }),
  },
])("lifecycle status filter and description metadata on $name", ({ open }) => {
  it("filters by status with exact totals across pages and transactions, and validates description metadata", async () => {
    const store = await open();
    const clock = steppingClock();
    const artifacts = new Artifacts({ clock, store });

    const firstActive = await artifacts.create({
      entries: { "note.md": { bytes: "# Hello" } },
      name: "First Active",
      type: "text/markdown",
    });
    const archivedOne = await artifacts.create({
      entries: { "old-1.md": { bytes: "old 1" } },
      name: "Archived One",
      type: "text/markdown",
    });
    await artifacts.archive(archivedOne.id);
    const archivedTwo = await artifacts.create({
      entries: { "old-2.md": { bytes: "old 2" } },
      name: "Archived Two",
      type: "text/markdown",
    });
    await artifacts.archive(archivedTwo.id);

    await artifacts.patchArtifactMetadata(firstActive.id, {
      description: "Meeting notes",
    });
    expect(
      (await artifacts.get(firstActive.id))?.metadata.description,
      "description stored"
    ).toBe("Meeting notes");
    await expect(
      artifacts.patchArtifactMetadata(firstActive.id, { description: 42 }),
      "non-string description rejected"
    ).rejects.toThrow("Metadata");
    await artifacts.patchArtifactMetadata(firstActive.id, {
      description: null,
    });
    expect(
      (await artifacts.get(firstActive.id))?.metadata.description,
      "description cleared"
    ).toBeUndefined();

    const firstArchivedPage = await artifacts.list({
      limit: 1,
      status: "archived",
    });
    expect(
      [firstArchivedPage.items.map((item) => item.id), firstArchivedPage.total],
      "first archived page excludes active items with exact total"
    ).toEqual([[archivedOne.id], 2]);
    expect(firstArchivedPage.nextCursor, "cursor returned").toBeDefined();

    const secondArchivedPage = await artifacts.list({
      cursor: firstArchivedPage.nextCursor,
      limit: 5,
      status: "archived",
    });
    expect(
      [
        secondArchivedPage.items.map((item) => item.id),
        secondArchivedPage.total,
      ],
      "second archived page returns remaining archived item"
    ).toEqual([[archivedTwo.id], 2]);

    await artifacts.transaction(async (scoped) => {
      const pendingArchived = await scoped.create({
        name: "Pending Archived",
        type: "text/plain",
      });
      await scoped.archive(pendingArchived.id);
      const listed = await scoped.list({ status: "archived" });
      expect(
        listed.items.map((item) => item.id),
        "transaction status filter includes stored and pending archived items"
      ).toEqual([archivedOne.id, archivedTwo.id, pendingArchived.id]);
    });
  });
});

describe.each(adapters)("hybrid file-backed ContentTree on %s", (_, open) => {
  it("stores external file pointers without creating blobs, reads ranges and URLs, and never deletes external files", async () => {
    const { blobs, files, store } = await open();
    const external = new Map<string, Uint8Array>([
      ["/workspace/notes.md", new TextEncoder().encode("# External notes\n")],
      ["s3://bucket/video.mp4", new TextEncoder().encode("0123456789")],
    ]);
    const fileReader = {
      async *read(
        locator: string,
        range?: { readonly end?: number; readonly start: number }
      ) {
        const bytes = external.get(locator);
        if (bytes === undefined) {
          throw new Error(`Missing external file: ${locator}`);
        }
        const start = range?.start ?? 0;
        const end = range?.end ?? bytes.byteLength;
        yield await Promise.resolve(bytes.slice(start, end));
      },
      stat(locator: string) {
        const bytes = external.get(locator);
        if (bytes === undefined) {
          return Promise.reject(new Error(`Missing external file: ${locator}`));
        }
        return Promise.resolve({ bytes: bytes.byteLength });
      },
      url(locator: string, options?: { readonly contentType?: string }) {
        return Promise.resolve(
          locator.startsWith("s3://")
            ? `https://cdn.example.test/${locator.slice(5)}?type=${options?.contentType}`
            : null
        );
      },
    };
    const artifacts = new Artifacts({
      fileReader,
      ...(files ? { files } : {}),
      store,
    });

    const hybrid = await artifacts.create({
      entries: {
        "inline.txt": { bytes: "managed blob", mime: "text/plain" },
        "notes.md": { file: "/workspace/notes.md", mime: "text/markdown" },
        "video.mp4": { file: "s3://bucket/video.mp4", mime: "video/mp4" },
      },
      metadata: { entry: "notes.md" },
      name: "Hybrid",
      type: "text/markdown",
    });

    const content = required(hybrid.content);
    const notesNode = node(content, "notes.md");
    const inlineNode = node(content, "inline.txt");
    expect(notesNode.file, "file locator stored on ContentTree").toBe(
      "/workspace/notes.md"
    );
    expect("blob" in notesNode, "no blob key on file-backed entry").toBe(false);
    expect(notesNode.bytes, "bytes pre-populated via fileReader").toBe(17);
    expect(inlineNode.blob, "blob-backed entry has blob id").toBeDefined();
    expect("file" in inlineNode, "no file key on blob-backed entry").toBe(
      false
    );

    expect(
      await store.listBlobs(),
      "only managed blob-backed file creates an artifact_blobs row"
    ).toHaveLength(1);
    if (blobs !== undefined) {
      expect(
        await publishedFiles(blobs),
        "external file bytes are never copied into blobs/"
      ).toHaveLength(1);
    }

    expect(
      decode((await artifacts.readRoot(content.id))?.blob),
      "readRoot reads external file via fileReader"
    ).toBe("# External notes\n");
    const slice = required(
      await artifacts.readFileRange(content.id, "video.mp4", {
        end: 7,
        start: 2,
      })
    );
    expect(
      await body(slice.body),
      "readFileRange reads external file range"
    ).toBe("23456");
    expect(
      await artifacts.resolveFileUrl(content.id, "video.mp4"),
      "resolveFileUrl delegates to fileReader.url"
    ).toBe("https://cdn.example.test/bucket/video.mp4?type=video/mp4");

    const frozen = await artifacts.freeze(content.id);
    expect(frozen.state, "frozen as-is").toBe("frozen");
    expect(
      node(frozen, "notes.md").file,
      "freeze keeps external file reference without copying to blob"
    ).toBe("/workspace/notes.md");
    expect(
      await store.listBlobs(),
      "freeze creates zero new blobs"
    ).toHaveLength(1);

    await artifacts.delete(hybrid.id);
    expect(await store.listBlobs(), "managed blob reclaimed").toEqual([]);
    expect(
      external.has("/workspace/notes.md") &&
        external.has("s3://bucket/video.mp4"),
      "delete never touches external files"
    ).toBe(true);
  });

  it("validates full reads of 0-byte external files while keeping empty subranges empty", async () => {
    const { files, store } = await open();
    const external = new Map<string, Uint8Array>([
      ["/workspace/empty.txt", new Uint8Array()],
      ["/workspace/nonempty.txt", new TextEncoder().encode("abcdef")],
    ]);
    const fileReader = {
      async *read(
        locator: string,
        range?: { readonly end?: number; readonly start: number }
      ) {
        const bytes = external.get(locator);
        if (bytes === undefined) {
          throw new Error(`Missing external file: ${locator}`);
        }
        const start = range?.start ?? 0;
        const end = range?.end ?? bytes.byteLength;
        if (start < end) {
          yield await Promise.resolve(bytes.slice(start, end));
        }
      },
      stat(locator: string) {
        const bytes = external.get(locator);
        if (bytes === undefined) {
          return Promise.reject(new Error(`Missing external file: ${locator}`));
        }
        return Promise.resolve({ bytes: bytes.byteLength });
      },
    };
    const artifacts = new Artifacts({
      fileReader,
      ...(files ? { files } : {}),
      store,
    });

    const zeroByte = await artifacts.create({
      entries: {
        "bad-empty.txt": {
          bytes: 0,
          digest: "0".repeat(64),
          file: "/workspace/empty.txt",
        },
        "empty.txt": { file: "/workspace/empty.txt", mime: "text/plain" },
        "nonempty.txt": { file: "/workspace/nonempty.txt", mime: "text/plain" },
      },
      name: "Zero Byte",
      type: "text/plain",
    });
    const content = required(zeroByte.content);

    expect(
      (await artifacts.readFile(content.id, "empty.txt"))?.blob.byteLength,
      "valid 0-byte external file reads empty"
    ).toBe(0);

    const emptySubrange = required(
      await artifacts.readFileRange(content.id, "nonempty.txt", {
        end: 2,
        start: 2,
      })
    );
    expect(
      await body(emptySubrange.body),
      "empty subrange on non-empty file returns empty"
    ).toBe("");

    await expect(
      artifacts.readFile(content.id, "bad-empty.txt"),
      "0-byte external file with wrong digest rejects"
    ).rejects.toThrow("File digest mismatch");

    external.delete("/workspace/empty.txt");
    await expect(
      artifacts.readFile(content.id, "empty.txt"),
      "deleted 0-byte external file fails to read"
    ).rejects.toThrow("Missing external file");
  });
});
