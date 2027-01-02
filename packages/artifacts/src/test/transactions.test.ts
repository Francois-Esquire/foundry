import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArtifactApplicationError,
  type ArtifactCursor,
  type ArtifactEvent,
  type ArtifactOperations,
  type ArtifactResolved,
  Artifacts,
  type BlobFiles,
  type Content,
  FileTooLargeError,
  InvalidArtifactInputError,
  runArtifactTransaction,
  StaleContentError,
  type StoredFile,
  TransactionRolledBackError,
} from "@foundry/artifacts";
import { fileResponse } from "@foundry/artifacts/delivery";
import { blobFiles, JsonArtifactStore } from "@foundry/artifacts/node";
import type { ArtifactStore } from "@foundry/artifacts/store";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite";
import { interceptCommits } from "@foundry/artifacts/testing";
import { ReentrantCallError } from "@foundry/lib/turns";
import { sql } from "drizzle-orm";
import { sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { afterAll, describe, expect, it, vi } from "vitest";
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
  it("references external files without blobs, redirects reads, bounds reads and prunes orphans explicitly", async () => {
    const { files, objects } = objectStorage("https://cdn.example.test");
    const externalObjects = new Map<string, Uint8Array>();
    const makeFileReader = (urlBase: string) => ({
      async *read(
        file: string,
        range?: { readonly end?: number; readonly start: number }
      ) {
        const bytes = externalObjects.get(file);
        if (bytes !== undefined) {
          const start = range?.start ?? 0;
          const end = range?.end ?? bytes.byteLength;
          yield await Promise.resolve(bytes.slice(start, end));
        }
      },
      url: (file: string, options?: { readonly contentType?: string }) =>
        Promise.resolve(`${urlBase}/${file}?type=${options?.contentType}`),
    });
    const fileReader = makeFileReader("https://cdn.example.test");
    const store = new MemoryArtifactStore();
    const now = Date.parse("2026-10-15T12:00:00Z");
    const artifacts = new Artifacts({
      clock: () => now,
      fileReader,
      files,
      id: counter("cloud-"),
      maxReadBytes: 8,
      store,
    });
    const uploaded = new TextEncoder().encode("uploaded by the host");
    externalObjects.set("uploads/one", uploaded);
    const digest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", uploaded)),
      (byte) => byte.toString(16).padStart(2, "0")
    ).join("");
    const external = {
      bytes: uploaded.byteLength,
      digest,
      file: "uploads/one",
      mime: "text/plain",
    };
    const { effects, value: video } = await runArtifactTransaction(
      store,
      (operations) =>
        operations.create({
          entries: { "a.txt": external, "b.txt": external },
          name: "Upload",
          type: "text/plain",
        }),
      { clock: () => now, fileReader, files, id: counter("tx-") }
    );
    expect(video.id, "ids from the host").toBe("tx-0001");
    expect(effects.published.size, "nothing published by the substrate").toBe(
      0
    );
    expect(await store.listBlobs(), "no blob row for external files").toEqual(
      []
    );
    expect(node(video.content, "a.txt").file, "locator stored on tree").toBe(
      "uploads/one"
    );
    expect(node(video.content, "b.txt").file, "same locator on sibling").toBe(
      "uploads/one"
    );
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
      fileReader: makeFileReader("file:///etc"),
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
    const badExternal = await Promise.all(
      [
        { ...external, file: "" },
        { ...external, file: "   " },
        { ...external, file: "a\0b" },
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
    ).toEqual([true, true, true, true, true]);
    await expect(
      new Artifacts({ store }).create({
        entries: { "x.txt": { file: "uploads/one" } },
        name: "No reader",
        type: "text/plain",
      }),
      "omitted bytes/digest without fileReader refused"
    ).rejects.toBeInstanceOf(InvalidArtifactInputError);

    const page = await artifacts.create({
      entries: { "page.html": { bytes: "<b>a</b>", mime: "text/html" } },
      name: "Hosted",
      type: "text/html",
    });
    expect([...objects.keys()].sort(), "bytes published as an object").toEqual([
      "object-1",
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
    await artifacts.recover();
    expect(
      [...objects.keys()].sort(),
      "default recover does not prune blob files"
    ).toEqual(["object-1", "orphan-future", "orphan-old", "orphan-recent"]);
    await artifacts.recover({ orphanGraceMs: 60_000, pruneOrphanFiles: true });
    expect([...objects.keys()].sort(), "pruned past the grace").toEqual([
      "object-1",
      "orphan-future",
      "orphan-recent",
    ]);
    await artifacts.recover({ pruneOrphanFiles: true });
    expect([...objects.keys()].sort(), "pruned without grace").toEqual([
      "object-1",
      "orphan-future",
    ]);
    await artifacts.delete(page.id);
    expect(objects.has("object-1"), "object removed with its artifact").toBe(
      false
    );
    await artifacts.delete(video.id);
    expect(
      externalObjects.has("uploads/one"),
      "external file never removed on artifact delete"
    ).toBe(true);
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
      findBlobs: (hash) => base.findBlobs(hash),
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
      await base.getBlob(required(node(one.content, "a.txt").blob))
    );
    const attached = await artifacts.write({
      artifactId: two.id,
      changes: {
        put: {
          "c.txt": {
            bytes: stored.byteLength,
            digest: stored.digest,
          },
        },
      },
    });
    expect(
      node(attached, "c.txt").blob,
      "referenced by digest without optional store methods"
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
    await artifacts.recover({ pruneOrphanFiles: true });
    expect(objects.has("orphan"), "orphan pruned by scan").toBe(false);
    expect(
      decode((await artifacts.readFile(attached.id, "c.txt"))?.blob),
      "attached bytes kept"
    ).toBe("one");
  });
});

describe("reliability regressions", () => {
  it("cleans up published blobs when runArtifactTransaction commit fails, unless the write landed", async () => {
    const blobs = await place();
    const files = blobFiles(blobs);
    const base = new MemoryArtifactStore();
    const seeded = await new Artifacts({ files, store: base }).create({
      entries: { "a.txt": { bytes: "seed" } },
      name: "Seed",
      type: "text/plain",
    });
    const before = await publishedFiles(blobs);
    const rev = required(seeded.content).revision;

    const transactionalRefusal = interceptCommits(base, () =>
      Promise.reject(
        new StaleContentError(seeded.id, {
          contentId: seeded.contentId,
          revision: rev,
          updatedAt: required(seeded.content).updatedAt,
        })
      )
    );
    await expect(
      runArtifactTransaction(
        transactionalRefusal,
        (ops) =>
          ops.write({
            artifactId: seeded.id,
            changes: { put: { "b.txt": { bytes: "leaked candidate" } } },
            expectedContentId: seeded.contentId,
            expectedRevision: rev,
          }),
        { files }
      ),
      "stale commit on transactional store rejects"
    ).rejects.toBeInstanceOf(StaleContentError);
    expect(
      (await publishedFiles(blobs)).length,
      "unpublished blob cleaned up on transactional StaleContentError"
    ).toBe(before.length);

    const nonTransactionalBase = new MemoryArtifactStore();
    const { files: nonTxFiles, objects: nonTxObjects } = objectStorage();
    const nonTransactionalStore: ArtifactStore = {
      commit: () => Promise.reject(new Error("commit failed")),
      findBlobs: (hash) => nonTransactionalBase.findBlobs(hash),
      findReferences: (id) => nonTransactionalBase.findReferences(id),
      getArtifact: (id) => nonTransactionalBase.getArtifact(id),
      getBlob: (id) => nonTransactionalBase.getBlob(id),
      getContent: (id) => nonTransactionalBase.getContent(id),
      listArtifacts: (query) => nonTransactionalBase.listArtifacts(query),
      listBlobs: () => nonTransactionalBase.listBlobs(),
      listContents: (artifactId) =>
        nonTransactionalBase.listContents(artifactId),
    };
    await expect(
      runArtifactTransaction(
        nonTransactionalStore,
        (ops) =>
          ops.create({
            entries: { "deferred.txt": { bytes: "left for recover" } },
            name: "Deferred",
            type: "text/plain",
          }),
        { files: nonTxFiles }
      ),
      "non-transactional commit failure rejects"
    ).rejects.toThrow("commit failed");
    expect(
      nonTxObjects.size,
      "non-transactional store defers failed-commit cleanup to recover()"
    ).toBe(1);
    await new Artifacts({
      files: nonTxFiles,
      store: nonTransactionalStore,
    }).recover({ pruneOrphanFiles: true });
    expect(nonTxObjects.size, "recover() prunes the deferred orphan file").toBe(
      0
    );

    class FailsAfterCommit extends MemoryArtifactStore {
      override async commit(
        write: Parameters<MemoryArtifactStore["commit"]>[0]
      ): Promise<void> {
        await super.commit(write);
        throw new Error("transport dropped after commit");
      }
      override async transaction<T>(
        work: (view: ArtifactStore) => Promise<T>
      ): Promise<T> {
        await super.transaction(work);
        throw new Error("transport dropped after transaction");
      }
    }
    const ambiguousBlobs = await place();
    const ambiguousFiles = blobFiles(ambiguousBlobs);
    const ambiguousStore = new FailsAfterCommit();
    await expect(
      runArtifactTransaction(
        ambiguousStore,
        (ops) =>
          ops.create({
            entries: { "kept.txt": { bytes: "landed bytes" } },
            name: "Ambiguous",
            type: "text/plain",
          }),
        { files: ambiguousFiles }
      ),
      "ambiguous failure rejects"
    ).rejects.toThrow("transport dropped");
    expect(
      await publishedFiles(ambiguousBlobs),
      "blob retained when commit actually landed"
    ).toHaveLength(1);
  });

  it("serializes concurrent writes in one transaction so expectedRevision cannot be bypassed", async () => {
    const store = new MemoryArtifactStore();
    const artifacts = new Artifacts({ store });
    const one = await created(artifacts, { "a.txt": "initial" });
    const rev = required(one.content).revision;

    const outcomes = await artifacts.transaction((scoped) =>
      Promise.allSettled([
        scoped.write({
          artifactId: one.id,
          changes: { put: { "a.txt": { bytes: "first" } } },
          expectedContentId: one.contentId,
          expectedRevision: rev,
        }),
        scoped.write({
          artifactId: one.id,
          changes: { put: { "a.txt": { bytes: "second" } } },
          expectedContentId: one.contentId,
          expectedRevision: rev,
        }),
      ])
    );
    expect(
      outcomes.map((outcome) => outcome.status),
      "only one fenced write succeeds inside one transaction"
    ).toEqual(["fulfilled", "rejected"]);
    expect(
      (outcomes[1] as PromiseRejectedResult).reason,
      "second write fails with StaleContentError"
    ).toBeInstanceOf(StaleContentError);
    expect(
      decode(
        (await artifacts.readFile(required(one.contentId), "a.txt"))?.blob
      ),
      "first write preserved"
    ).toBe("first");
  });

  it("guards sweep against non-finite olderThan, concurrent select/freeze, and retired path re-attachment", async () => {
    const base = new MemoryArtifactStore();
    const nonTransactional: ArtifactStore = {
      commit: (write) => base.commit(write),
      findBlobs: (hash) => base.findBlobs(hash),
      findReferences: (id) => base.findReferences(id),
      getArtifact: (id) => base.getArtifact(id),
      getBlob: (id) => base.getBlob(id),
      getContent: (id) => base.getContent(id),
      listArtifacts: (query) => base.listArtifacts(query),
      listBlobs: () => base.listBlobs(),
      listContents: (artifactId) => base.listContents(artifactId),
    };
    const clock = steppingClock();
    const artifacts = new Artifacts({ clock, store: nonTransactional });
    const one = await created(artifacts, { "a.txt": "v1" });
    const first = required(one.contentId);
    const second = await artifacts.revise({
      artifactId: one.id,
      changes: { put: { "a.txt": { bytes: "v2" } } },
      contentId: first,
      expectedRevision: required(one.content).revision,
    });
    await artifacts.select({ artifactId: one.id, contentId: first });

    for (const olderThan of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      await expect(
        artifacts.sweep({ olderThan }),
        `rejects ${String(olderThan)}`
      ).rejects.toBeInstanceOf(InvalidArtifactInputError);
    }
    expect(
      await artifacts.getContent(second.id),
      "unselected content untouched by non-finite sweep"
    ).not.toBeNull();

    const selectRacing = new Artifacts({
      clock,
      store: interceptCommits(nonTransactional, async (write, commit) => {
        await artifacts.select({ artifactId: one.id, contentId: second.id });
        await commit(write);
      }),
    });
    await expect(
      selectRacing.sweep({ olderThan: clock() + 100 }),
      "sweep refuses when concurrent select picks candidate"
    ).rejects.toBeInstanceOf(StaleContentError);
    expect(
      await artifacts.getContent(second.id),
      "concurrently selected content survived sweep"
    ).not.toBeNull();

    await artifacts.select({ artifactId: one.id, contentId: first });
    const freezeRacing = new Artifacts({
      clock,
      store: interceptCommits(nonTransactional, async (write, commit) => {
        await artifacts.freeze(second.id);
        await commit(write);
      }),
    });
    await expect(
      freezeRacing.sweep({ olderThan: clock() + 100 }),
      "sweep refuses when concurrent freeze modifies candidate"
    ).rejects.toBeInstanceOf(StaleContentError);
    expect(
      (await artifacts.getContent(second.id))?.state,
      "concurrently frozen content survived sweep"
    ).toBe("frozen");

    const third = await artifacts.revise({
      artifactId: one.id,
      changes: { put: { "a.txt": { bytes: "v3" } } },
      contentId: first,
      expectedRevision: required(await artifacts.getContent(first)).revision,
    });
    await artifacts.select({ artifactId: one.id, contentId: first });

    const touchedSelectRacing = new Artifacts({
      clock,
      store: interceptCommits(nonTransactional, async (write, commit) => {
        await artifacts.select({ artifactId: one.id, contentId: third.id });
        await commit(write);
      }),
    });
    await expect(
      touchedSelectRacing.transaction(async (scoped) => {
        await scoped.rename(one.id, "Renamed before sweep");
        await scoped.tag(third.id, "keep");
        await scoped.sweep({ olderThan: clock() + 100 });
      }),
      "sweep still enforces stored artifact precondition after earlier rename/tag in same transaction"
    ).rejects.toBeInstanceOf(StaleContentError);
    expect(
      await artifacts.getContent(third.id),
      "concurrently selected candidate survived touched-row sweep"
    ).not.toBeNull();

    await artifacts.select({ artifactId: one.id, contentId: first });
    const touchedFreezeRacing = new Artifacts({
      clock,
      store: interceptCommits(nonTransactional, async (write, commit) => {
        await artifacts.freeze(third.id);
        await commit(write);
      }),
    });
    await expect(
      touchedFreezeRacing.transaction(async (scoped) => {
        await scoped.rename(one.id, "Renamed before sweep");
        await scoped.tag(third.id, "keep");
        await scoped.sweep({ olderThan: clock() + 100 });
      }),
      "sweep still enforces stored revision precondition after earlier tag in same transaction"
    ).rejects.toBeInstanceOf(StaleContentError);
    expect(
      (await artifacts.getContent(third.id))?.state,
      "concurrently frozen candidate survived touched-row sweep"
    ).toBe("frozen");

    const fourth = await artifacts.revise({
      artifactId: one.id,
      changes: { put: { "a.txt": { bytes: "v4" } } },
      contentId: first,
      expectedRevision: required(await artifacts.getContent(first)).revision,
    });
    const uncontended = await artifacts.transaction(async (scoped) => {
      await scoped.select({ artifactId: one.id, contentId: first });
      await scoped.tag(fourth.id, "transient");
      return scoped.sweep({ olderThan: clock() + 100 });
    });
    expect(
      uncontended.contents,
      "uncontended select+tag+sweep in one transaction still commits cleanly"
    ).toBe(1);
    expect(
      await artifacts.getContent(fourth.id),
      "uncontended candidate was swept"
    ).toBeNull();

    const { files, objects } = objectStorage();
    const bindingStore = new MemoryArtifactStore();
    const withBinding = new Artifacts({ files, store: bindingStore });
    const payload = new TextEncoder().encode("reattached");
    const digest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", payload)),
      (byte) => byte.toString(16).padStart(2, "0")
    ).join("");
    objects.set("uploads/reused", { bytes: payload, modifiedAt: new Date(0) });
    const external = {
      bytes: payload.byteLength,
      digest,
      file: "uploads/reused",
    };
    const holder = await withBinding.create({
      entries: { "a.txt": external },
      name: "Holder",
      type: "text/plain",
    });
    const unbind = withBinding.bind(async (id) => {
      if (id !== holder.id) {
        return;
      }
      unbind();
      await withBinding.create({
        entries: { "reused.txt": external },
        name: "Reattached",
        type: "text/plain",
      });
    });
    await withBinding.delete(holder.id);
    expect(
      objects.has("uploads/reused"),
      "deleting a file-backed entry never deletes its external file"
    ).toBe(true);
  });

  it("preserves published status across archive/unarchive for epoch-0 publications", async () => {
    const artifacts = new Artifacts({ clock: () => 0 });
    const made = await artifacts.create({
      entries: { "a.txt": { bytes: "epoch zero" } },
      freeze: {},
      name: "Epoch Zero",
      type: "text/plain",
    });
    expect(made.publishedAt, "published at epoch 0").toBe(0);
    expect(made.status, "published").toBe("published");
    await artifacts.archive(made.id);
    const restored = await artifacts.unarchive(made.id);
    expect(restored.status, "unarchived back to published").toBe("published");
    expect(restored.publishedAt, "publishedAt kept at 0").toBe(0);
  });

  it("rejects invalid readFileRange bounds and tampered external blob digests", async () => {
    const { files, objects } = objectStorage();
    const fileReader = {
      async *read(
        locator: string,
        slice?: { readonly end?: number; readonly start?: number }
      ) {
        const entry = objects.get(locator);
        if (entry === undefined) {
          throw new Error(`Missing external file ${locator}`);
        }
        yield await Promise.resolve(
          entry.bytes.slice(
            slice?.start ?? 0,
            slice?.end ?? entry.bytes.byteLength
          )
        );
      },
      stat(locator: string) {
        const entry = objects.get(locator);
        if (entry === undefined) {
          return Promise.reject(new Error(`Missing external file ${locator}`));
        }
        return Promise.resolve({ bytes: entry.bytes.byteLength });
      },
    };
    const artifacts = new Artifacts({ fileReader, files });
    const good = new TextEncoder().encode("0123456789");
    const goodDigest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", good)),
      (byte) => byte.toString(16).padStart(2, "0")
    ).join("");
    const tamperedExpected = new TextEncoder().encode("expected!!");
    const tamperedExpectedDigest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", tamperedExpected)),
      (byte) => byte.toString(16).padStart(2, "0")
    ).join("");
    objects.set("uploads/good", { bytes: good, modifiedAt: new Date(0) });
    objects.set("uploads/tampered", {
      bytes: new TextEncoder().encode("XXXXXXXXXX"),
      modifiedAt: new Date(0),
    });
    const createdArtifact = await artifacts.create({
      entries: {
        "good.txt": {
          bytes: good.byteLength,
          digest: goodDigest,
          file: "uploads/good",
        },
        "tampered.txt": {
          bytes: tamperedExpected.byteLength,
          digest: tamperedExpectedDigest,
          file: "uploads/tampered",
        },
      },
      name: "Bounds and Digest",
      type: "text/plain",
    });
    const contentId = required(createdArtifact.contentId);

    for (const badRange of [
      { start: -1 },
      { start: Number.NaN },
      { start: Number.POSITIVE_INFINITY },
      { start: 1.5 },
      { end: -1, start: 0 },
      { end: Number.NaN, start: 0 },
      { end: Number.POSITIVE_INFINITY, start: 0 },
      { end: 2.5, start: 0 },
      { end: 2, start: 5 },
    ]) {
      await expect(
        artifacts.readFileRange(contentId, "good.txt", badRange),
        `rejects ${JSON.stringify(badRange)}`
      ).rejects.toBeInstanceOf(InvalidArtifactInputError);
    }

    expect(
      decode((await artifacts.readFile(contentId, "good.txt"))?.blob),
      "matching external file digest succeeds"
    ).toBe("0123456789");

    await expect(
      artifacts.readFile(contentId, "tampered.txt"),
      "readFile rejects tampered external file"
    ).rejects.toThrow("File digest mismatch");

    const range = required(
      await artifacts.readFileRange(contentId, "tampered.txt", { start: 0 })
    );
    await expect(
      body(range.body),
      "full readFileRange rejects tampered external file"
    ).rejects.toThrow("File digest mismatch");

    await expect(
      artifacts.transaction(async (ops) => {
        async function* reentrantBytes() {
          await ops.rename(createdArtifact.id, "Reenter");
          yield new Uint8Array([1]);
        }
        await ops.write({
          artifactId: createdArtifact.id,
          changes: { put: { "reenter.txt": { source: reentrantBytes() } } },
        });
      }),
      "reentrant write inside an active transaction operation rejects instead of deadlocking"
    ).rejects.toThrow("Reentrant call");
  });
});
