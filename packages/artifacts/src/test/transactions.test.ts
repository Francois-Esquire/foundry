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
  type StoredFile,
  TransactionRolledBackError,
} from "@foundry/artifacts";
import { fileResponse } from "@foundry/artifacts/delivery";
import { blobFiles, JsonArtifactStore } from "@foundry/artifacts/node";
import type { ArtifactStore } from "@foundry/artifacts/store";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { SqliteArtifactStore } from "@foundry/artifacts/store/sqlite";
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
  for await (const part of source) {
    parts.push(part);
  }
  return decode(new Uint8Array(await new Blob(parts).arrayBuffer()));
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
