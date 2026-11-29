import { Buffer } from "node:buffer";
import { mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ArtifactApplicationError,
  ArtifactExistsError,
  type ArtifactId,
  Artifacts,
  type Blob,
  type BlobFiles,
  blobIdSchema,
  CHUNK_BYTES,
  type Content,
  type ContentId,
  ContentNotFoundError,
  ContentStateError,
  digestTree,
  type FileRangeResolved,
  FileTooLargeError,
  InvalidArtifactInputError,
  StaleContentError,
  type StoredFile,
  validateBlob,
} from "@foundry/artifacts";
import { fileResponse } from "@foundry/artifacts/delivery";
import { blobFiles } from "@foundry/artifacts/node";
import { resolveReference } from "@foundry/artifacts/references";
import type { ArtifactStore } from "@foundry/artifacts/store";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { interceptCommits } from "@foundry/artifacts/testing";
import { StorageApplicationError } from "@foundry/core/storage";
import { digestJson } from "@foundry/lib/digest";
import { describe, expect, it, vi } from "vitest";
import { required } from "./helpers/required";
import {
  chunk,
  decoded,
  gated,
  publishedFiles,
  referencedFiles,
  stagedFiles,
  storage,
  text,
} from "./helpers/staging";
import { openStore, STORE_KINDS } from "./helpers/stores";

const MAX_STAGING_STREAMS = 8;
const DAY = 24 * 60 * 60 * 1000;

function node(content: Content | null | undefined, path: string): StoredFile {
  const entry = required(content).tree[path];
  if (entry?.type !== "file") {
    throw new Error(`Expected a file at ${path}`);
  }
  return entry;
}

function tracked<T>(promise: Promise<T>) {
  const state = { settled: false };
  const done = promise.then(
    (value) => {
      state.settled = true;
      return value;
    },
    (error: unknown) => {
      state.settled = true;
      throw error;
    }
  );
  done.catch(() => undefined);
  return { done, state };
}

const read = async (artifacts: Artifacts, id: ContentId, path = "f.txt") =>
  decoded((await artifacts.readFile(id, path))?.blob);

const textFile = (artifacts: Artifacts, name: string, bytes = name) =>
  artifacts.create({
    entries: { "f.txt": { bytes } },
    name,
    type: "text/plain",
  });

describe.each(STORE_KINDS)("blob objects on the %s store", (kind) => {
  it("rewrite an owned object in place, but never one another file or a sibling write shares", async () => {
    const store = await openStore(kind);
    const artifacts = new Artifacts({ store });
    const other = await textFile(artifacts, "Other", "target");
    const owner = await textFile(artifacts, "Owner", "before");
    const owned = node(owner.content, "f.txt").blobId;
    const joined = await artifacts.write({
      artifactId: owner.id,
      changes: {
        put: Object.fromEntries([
          ["copy.txt", { bytes: "before" }],
          ["f.txt", { bytes: "changed" }],
        ]),
      },
    });
    expect(
      [
        await read(artifacts, joined.id, "copy.txt"),
        await read(artifacts, joined.id),
      ],
      "a sibling joined the owned bytes"
    ).toEqual(["before", "changed"]);
    expect(node(joined, "copy.txt").blobId, "sibling kept the object").toBe(
      owned
    );
    const current = node(joined, "f.txt").blobId;
    const rewritten = await artifacts.write({
      artifactId: owner.id,
      changes: { put: { "f.txt": { bytes: "target" } } },
    });
    expect(node(rewritten, "f.txt").blobId, "owned kept its id").toBe(current);
    expect(
      node(rewritten, "f.txt").blobId,
      "not merged into the other's"
    ).not.toBe(node(other.content, "f.txt").blobId);
    const referenced = await artifacts.write({
      artifactId: owner.id,
      changes: {
        put: {
          "f.txt": { bytes: "again" },
          "ref.txt": { blobId: current },
        },
      },
    });
    expect(
      await read(artifacts, referenced.id, "ref.txt"),
      "a sibling referenced the old bytes by id"
    ).toBe("target");
  });

  it("share chunks of bytes given whole or streamed, and survive a fork's edits and deletion", async () => {
    const store = await openStore(kind);
    const artifacts = new Artifacts({ chunkBytes: 4, store });
    async function* stream() {
      yield await Promise.resolve(text("abcdefghi").subarray(0, 3));
      yield await Promise.resolve(text("abcdefghi").subarray(3));
    }
    const whole = await artifacts.create({
      entries: { "f.txt": { bytes: "abcdefghi" } },
      name: "Whole",
      type: "text/plain",
    });
    const streamed = await artifacts.create({
      entries: { "f.txt": { source: stream() } },
      name: "Streamed",
      type: "text/plain",
    });
    const { blobId } = node(whole.content, "f.txt");
    expect(node(streamed.content, "f.txt").blobId, "one manifest").toBe(blobId);
    expect((await store.getBlob(blobId))?.chunks, "three chunks").toHaveLength(
      3
    );
    const reader = new Artifacts({ chunkBytes: 8, store });
    expect(
      await read(reader, required(whole.contentId)),
      "another chunk size reads it"
    ).toBe("abcdefghi");
    const mixed = await reader.create({
      entries: { "f.txt": { bytes: "abcdefgh12345678" } },
      name: "Mixed",
      type: "text/plain",
    });
    expect(
      await read(artifacts, required(mixed.contentId)),
      "no manifest becomes a chunk"
    ).toBe("abcdefgh12345678");
    const empty = required(
      await artifacts.readFileRange(required(whole.contentId), "f.txt", {
        end: 3,
        start: 3,
      })
    );
    expect(await Array.fromAsync(empty.body), "empty range").toEqual([]);
    const fork = await artifacts.fork({ contentId: required(whole.contentId) });
    await artifacts.write({
      artifactId: fork.id,
      changes: { put: { "f.txt": { bytes: "fork" } } },
    });
    expect(
      await read(artifacts, required(whole.contentId)),
      "source intact"
    ).toBe("abcdefghi");
    for (const artifact of [fork, whole, streamed, mixed]) {
      await artifacts.delete(artifact.id);
    }
    expect(await store.listBlobs(), "all reclaimed").toEqual([]);
  });

  it("refuse a second of two writes fenced on the same revision", async () => {
    const artifacts = new Artifacts({ store: await openStore(kind) });
    const created = await textFile(artifacts, "Fenced");
    const fence = {
      artifactId: created.id,
      expectedContentId: created.contentId,
      expectedRevision: required(created.content).revision,
    };
    const outcomes = await Promise.allSettled(
      ["first", "second"].map((bytes) =>
        artifacts.write({
          ...fence,
          changes: { put: { "f.txt": { bytes } } },
        })
      )
    );
    expect(
      outcomes.map((outcome) => outcome.status),
      "one lands"
    ).toEqual(["fulfilled", "rejected"]);
    expect(
      (outcomes[1] as PromiseRejectedResult).reason,
      "the other is stale"
    ).toBeInstanceOf(StaleContentError);
  });

  it("let several in-place writes to one path in one transaction commit together", async () => {
    const artifacts = new Artifacts({ store: await openStore(kind) });
    const [a, b] = await Promise.all([
      textFile(artifacts, "A"),
      textFile(artifacts, "B"),
    ]);
    const put = (bytes: string) => ({ put: { "f.txt": { bytes } } });
    await artifacts.transaction(async (scoped) => {
      await scoped.write({ artifactId: a.id, changes: put("A after") });
      await scoped.write({ artifactId: b.id, changes: put("B after") });
      await scoped.write({ artifactId: a.id, changes: put("A again") });
    });
    expect(
      [
        await read(artifacts, required(a.contentId)),
        await read(artifacts, required(b.contentId)),
      ],
      "both landed"
    ).toEqual(["A again", "B after"]);
  });
});

describe("stream bytes", () => {
  it("are copied when a source reuses its buffer", async () => {
    const artifacts = new Artifacts({ chunkBytes: 6 });
    const shared = new Uint8Array(4);
    const buffer = Buffer.alloc(4);
    async function* reused(target: Uint8Array, start: number) {
      for (let step = 0; step < 3; step += 1) {
        target.set([0, 1, 2, 3].map((offset) => start + step * 4 + offset));
        yield await Promise.resolve(target);
      }
    }
    const created = await artifacts.create({
      entries: {
        "a.bin": { bytes: 12, source: reused(shared, 65) },
        "b.bin": { source: reused(buffer, 97) },
      },
      name: "Reused",
      type: "application/octet-stream",
    });
    expect(
      [
        await read(artifacts, required(created.contentId), "a.bin"),
        await read(artifacts, required(created.contentId), "b.bin"),
      ],
      "every chunk kept"
    ).toEqual(["ABCDEFGHIJKL", "abcdefghijkl"]);
  });
});

describe("ordering of changes to one Artifact", () => {
  it("holds later changes behind an earlier stalled stream, but not other Artifacts", async () => {
    const { openArtifacts } = await storage("memory");
    const artifacts = openArtifacts();
    const target = await textFile(artifacts, "Target", "start");
    const other = await textFile(artifacts, "Other");
    const contentId = required(target.contentId);
    const gate = gated([], [text("streamed")]);
    const streaming = artifacts.write({
      artifactId: target.id,
      changes: { put: { "f.txt": { source: gate.source } } },
    });
    await gate.waiting;
    const tagged = tracked(artifacts.tag(contentId, "v1"));
    const later = tracked(
      artifacts.write({
        artifactId: target.id,
        changes: { put: { "f.txt": { bytes: "later" } } },
      })
    );
    const frozen = tracked(artifacts.freeze(contentId));
    await artifacts.write({
      artifactId: other.id,
      changes: { put: { "g.txt": { bytes: "elsewhere" } } },
    });
    await artifacts.tag(required(other.contentId), "elsewhere");
    await artifacts.list();
    expect(
      [tagged.state.settled, later.state.settled, frozen.state.settled],
      "held behind the stream"
    ).toEqual([false, false, false]);
    gate.release();
    await streaming;
    await tagged.done;
    await expect(later.done, "the write was next").resolves.toMatchObject({
      state: "ready",
    });
    await frozen.done;
    expect(
      await artifacts.getContent(contentId),
      "settled in call order"
    ).toMatchObject({ state: "frozen", tag: "v1" });
    expect(await read(artifacts, contentId), "later write won").toBe("later");
  });

  it("settles two streamed writes in call order and checks a stream after a create queued before it", async () => {
    const { openArtifacts } = await storage("memory");
    const artifacts = openArtifacts();
    const id = "ordered" as ArtifactId;
    const creating = artifacts.create({ id, name: "Ordered", type: "t" });
    async function* once() {
      yield await Promise.resolve(text("streamed"));
    }
    const first = await artifacts.write({
      artifactId: id,
      changes: { put: { "f.txt": { source: once() } } },
    });
    await creating;
    expect(await read(artifacts, first.id), "created first").toBe("streamed");
    const one = gated([], [text("first")]);
    const two = gated([], [text("second")]);
    const settled: string[] = [];
    const writes = [one, two].map((gate, index) =>
      artifacts
        .write({
          artifactId: id,
          changes: { put: { "f.txt": { source: gate.source } } },
        })
        .then(() => settled.push(String(index)))
    );
    await one.waiting;
    two.release();
    await artifacts.list();
    expect(settled, "second waits for first").toEqual([]);
    one.release();
    await Promise.all(writes);
    expect(settled, "call order").toEqual(["0", "1"]);
    expect(await read(artifacts, first.id), "last write wins").toBe("second");
  });

  it("releases its place when a stream change is refused, errors or ends early", async () => {
    const { openArtifacts } = await storage("memory");
    const artifacts = openArtifacts();
    const target = await textFile(artifacts, "Target");
    async function* never() {
      yield await Promise.resolve(text("never"));
    }
    async function* failing(): AsyncIterable<Uint8Array> {
      yield text("part");
      throw new Error("source failed");
    }
    const attempts = [
      {
        changes: { put: { "f.txt": { source: never() } } },
        expectedContentId: "elsewhere" as ContentId,
      },
      { changes: { put: { "f.txt": { source: failing() } } } },
      { changes: { put: { "f.txt": { bytes: 64, source: never() } } } },
    ];
    for (const attempt of attempts) {
      await expect(
        artifacts.write({ artifactId: target.id, ...attempt }),
        "refused"
      ).rejects.toThrow();
      await expect(
        artifacts.write({
          artifactId: target.id,
          changes: { put: { "f.txt": { bytes: "after" } } },
        }),
        "next change proceeds"
      ).resolves.toMatchObject({ state: "ready" });
    }
  });

  it("keeps a freeze ahead of a later write that the freeze then refuses", async () => {
    const { openArtifacts } = await storage("memory");
    const artifacts = openArtifacts();
    const target = await textFile(artifacts, "Target", "start");
    const contentId = required(target.contentId);
    const gate = gated([], [text("streamed")]);
    const streaming = artifacts.write({
      artifactId: target.id,
      changes: { put: { "f.txt": { source: gate.source } } },
    });
    await gate.waiting;
    const freezing = artifacts.freeze(contentId);
    const later = tracked(
      artifacts.write({
        artifactId: target.id,
        changes: { put: { "f.txt": { bytes: "later" } } },
      })
    );
    gate.release();
    await streaming;
    await freezing;
    await expect(later.done, "refused once frozen").rejects.toBeInstanceOf(
      ContentStateError
    );
    expect(await read(artifacts, contentId), "frozen bytes").toBe("streamed");
  });

  it.each(["memory", "json"] as const)(
    "puts a fork in its destination's order on the %s store",
    async (kind) => {
      const { openArtifacts } = await storage(kind);
      const artifacts = openArtifacts();
      const source = await textFile(artifacts, "Source");
      const id = "destination" as ArtifactId;
      const gate = gated([], [text("created")]);
      const creating = artifacts.create({
        entries: { "f.txt": { source: gate.source } },
        id,
        name: "Created",
        type: "text/plain",
      });
      await gate.waiting;
      const forking = tracked(
        artifacts.fork({ contentId: required(source.contentId), id })
      );
      await artifacts.list();
      expect(forking.state.settled, "fork waits").toBe(false);
      gate.release();
      await expect(creating, "create first").resolves.toMatchObject({ id });
      await expect(forking.done, "fork refused").rejects.toBeInstanceOf(
        ArtifactExistsError
      );
      const streamGate = gated([], [text("streamed")]);
      const streaming = artifacts.write({
        artifactId: source.id,
        changes: { put: { "f.txt": { source: streamGate.source } } },
      });
      await streamGate.waiting;
      const next = "next" as ArtifactId;
      const forked = artifacts.fork({
        contentId: required(source.contentId),
        id: next,
      });
      const renaming = tracked(artifacts.rename(next, "Renamed"));
      await artifacts.list();
      expect(renaming.state.settled, "rename waits on the fork").toBe(false);
      streamGate.release();
      await streaming;
      await forked;
      await expect(renaming.done, "then renames").resolves.toMatchObject({
        name: "Renamed",
      });
    }
  );

  it("frees a Content-named change's reservation when its lookup fails or finds nothing", async () => {
    class FailingLookups extends MemoryArtifactStore {
      failures = 0;

      override getContent(id: ContentId): Promise<Content | null> {
        if (this.failures > 0) {
          this.failures -= 1;
          return Promise.reject(new Error("lookup failed"));
        }
        return super.getContent(id);
      }
    }
    const store = new FailingLookups();
    const artifacts = new Artifacts({ store });
    const [streamed, other] = await Promise.all([
      textFile(artifacts, "Streamed"),
      textFile(artifacts, "Other"),
    ]);
    const gate = gated([], [text("streamed")]);
    const streaming = artifacts.write({
      artifactId: streamed.id,
      changes: { put: { "f.txt": { source: gate.source } } },
    });
    await gate.waiting;
    store.failures = 1;
    await expect(
      artifacts.tag(required(streamed.contentId), "v1"),
      "lookup failed"
    ).rejects.toThrow("lookup failed");
    await expect(
      artifacts.tag("missing" as ContentId, "v1"),
      "nothing found"
    ).rejects.toBeInstanceOf(ContentNotFoundError);
    await expect(
      artifacts.rename(other.id, "renamed while stalled"),
      "others proceed"
    ).resolves.toMatchObject({ name: "renamed while stalled" });
    gate.release();
    await streaming;
    await expect(
      artifacts.rename(streamed.id, "after"),
      "the streamed one proceeds after"
    ).resolves.toMatchObject({ name: "after" });
  });

  it("releases a streamed change's turn before its bindings run", async () => {
    const { openArtifacts } = await storage("memory");
    const artifacts = openArtifacts();
    const created = await textFile(artifacts, "Bound");
    const renamed: Promise<unknown>[] = [];
    const unbind = artifacts.bind(async (id) => {
      unbind();
      const renaming = artifacts.rename(id, "bound");
      renamed.push(renaming);
      await renaming;
    });
    async function* source() {
      yield await Promise.resolve(text("streamed"));
    }
    await artifacts.write({
      artifactId: created.id,
      changes: { put: { "f.txt": { source: source() } } },
    });
    await Promise.all(renamed);
    expect((await artifacts.get(created.id))?.name, "binding renamed").toBe(
      "bound"
    );
  });

  it("reads at most eight streams of one instance at once without holding other Artifacts", async () => {
    const { openArtifacts } = await storage("memory");
    const artifacts = openArtifacts();
    const other = await textFile(artifacts, "Other");
    const gates = Array.from({ length: MAX_STAGING_STREAMS + 1 }, () =>
      gated([], [text("x")])
    );
    const opened = gates.map(() => false);
    for (const [index, gate] of gates.entries()) {
      gate.waiting.then(() => {
        opened[index] = true;
      });
    }
    const creating = gates.map((gate, index) =>
      artifacts.create({
        entries: { "f.txt": { source: gate.source } },
        id: `stream-${String(index)}` as ArtifactId,
        name: `Stream ${String(index)}`,
        type: "text/plain",
      })
    );
    await Promise.all(
      gates.slice(0, MAX_STAGING_STREAMS).map((g) => g.waiting)
    );
    await artifacts.write({
      artifactId: other.id,
      changes: { put: { "f.txt": { bytes: "after" } } },
    });
    await artifacts.tag(required(other.contentId), "elsewhere");
    expect(opened.filter(Boolean).length, "eight read at once").toBe(
      MAX_STAGING_STREAMS
    );
    required(gates[0]).release();
    await required(gates.at(-1)).waiting;
    for (const gate of gates) {
      gate.release();
    }
    await Promise.all(creating);
    expect((await artifacts.list()).total, "all created").toBe(
      MAX_STAGING_STREAMS + 2
    );
  });
});

describe.each(STORE_KINDS)("staged bytes on the %s store", (kind) => {
  it.each([
    ["without", null],
    ["with", undefined],
  ] as const)(
    "keep a stalled source from holding the store for other instances, %s files",
    async (_, files) => {
      const { blobs, lockHeld, openArtifacts, settled } = await storage(kind);
      {
        const stalled = openArtifacts({ files });
        const other = openArtifacts({ files });
        const seed = await textFile(other, "Seed");
        const gate = gated([chunk(1)], [text("tail")]);
        const creating = stalled.create({
          entries: { "big.bin": { source: gate.source } },
          name: "Big",
          type: "application/octet-stream",
        });
        await gate.waiting;
        expect(lockHeld(), "no lock held while streaming").toBe(false);
        await stalled.list();
        await other.readFile(required(seed.contentId), "f.txt");
        await other.write({
          artifactId: seed.id,
          changes: { put: { "f.txt": { bytes: "changed" } } },
        });
        gate.release();
        const created = await creating;
        const tail = required(
          await stalled.readFileRange(required(created.contentId), "big.bin", {
            end: CHUNK_BYTES + 4,
            start: CHUNK_BYTES - 1,
          })
        );
        const bytes: number[] = [];
        for await (const part of tail.body) {
          bytes.push(...part);
        }
        expect(bytes, "read across the chunk").toEqual([1, ...text("tail")]);
      }
      expect(await stagedFiles(blobs), "nothing staged").toEqual([]);
      await settled();
    }
  );

  it("refuse a change whose fence moved or whose object became shared while its bytes were staged", {
    timeout: 30_000,
  }, async () => {
    const { blobs, openArtifacts, settled } = await storage(kind);
    const writer = openArtifacts();
    const other = openArtifacts();
    const seed = await textFile(other, "Fenced", "old");
    const gate = gated([chunk(2)], [text("mine")]);
    const fenced = writer.write({
      artifactId: seed.id,
      changes: { put: { "f.txt": { source: gate.source } } },
      expectedRevision: required(seed.content).revision,
    });
    await gate.waiting;
    expect(await stagedFiles(blobs), "staged").toHaveLength(1);
    await other.write({
      artifactId: seed.id,
      changes: { put: { "f.txt": { bytes: "theirs" } } },
    });
    gate.release();
    await expect(fenced, "fence moved").rejects.toBeInstanceOf(
      StaleContentError
    );
    expect(await read(other, required(seed.contentId)), "theirs kept").toBe(
      "theirs"
    );
    const shared = node((await other.get(seed.id))?.content, "f.txt").blobId;
    const second = gated([], [text("new")]);
    const owning = writer.write({
      artifactId: seed.id,
      changes: { put: { "f.txt": { source: second.source } } },
    });
    await second.waiting;
    const copy = await other.create({
      entries: { "copy.txt": { blobId: shared } },
      name: "Copy",
      type: "text/plain",
    });
    second.release();
    await expect(owning, "object became shared").rejects.toBeInstanceOf(
      StaleContentError
    );
    expect(
      await read(other, required(copy.contentId), "copy.txt"),
      "copy intact"
    ).toBe("theirs");
    await settled();
  });

  it("store identical bytes staged at once by two instances as one blob", async () => {
    const { openArtifacts, settled, store } = await storage(kind);
    const gates = [gated([], [text("same")]), gated([], [text("same")])];
    const creating = [openArtifacts(), openArtifacts()].map(
      (artifacts, index) =>
        artifacts.create({
          entries: { "same.txt": { source: required(gates[index]).source } },
          name: `Same ${String(index)}`,
          type: "text/plain",
        })
    );
    await Promise.all(gates.map((gate) => gate.waiting));
    for (const gate of gates) {
      gate.release();
    }
    const [one, two] = await Promise.all(creating);
    expect(node(one?.content, "same.txt").blobId, "one blob").toBe(
      node(two?.content, "same.txt").blobId
    );
    expect(await referencedFiles(store), "one file").toHaveLength(1);
    await settled();
  });

  it("leave no staged file when a change fails part way", {
    timeout: 30_000,
  }, async () => {
    const { blobs, open, openArtifacts, settled } = await storage(kind);
    const failing = (fail: () => Uint8Array) => {
      const seen: { staged?: number } = {};
      async function* source(): AsyncIterable<Uint8Array> {
        yield chunk(3);
        seen.staged = (await stagedFiles(blobs)).length;
        yield fail();
      }
      return { seen, source: source() };
    };
    const refusing = interceptCommits(open(), () =>
      Promise.reject(new Error("commit refused"))
    );
    const cases = [
      [
        "source error",
        () => {
          throw new Error("source failed");
        },
        {},
      ],
      [
        "aborted source",
        () => {
          throw new DOMException("The source was aborted", "AbortError");
        },
        {},
      ],
      ["file limit", () => text("over"), { maxFileBytes: CHUNK_BYTES + 1 }],
      ["tree limit", () => text("over"), { maxTreeBytes: CHUNK_BYTES }],
      ["commit refused", () => text("end"), { store: refusing }],
    ] as const;
    for (const [label, fail, options] of cases) {
      const { seen, source } = failing(fail);
      await expect(
        openArtifacts(options).create({
          entries: { "f.bin": { source } },
          name: label,
          type: "application/octet-stream",
        }),
        label
      ).rejects.toThrow();
      expect(seen.staged, `${label}: staged before failing`).toBe(1);
      expect(await stagedFiles(blobs), `${label}: staging removed`).toEqual([]);
    }
    const stalled = gated([text("over")], []);
    await expect(
      openArtifacts({ maxTreeBytes: CHUNK_BYTES }).create({
        entries: {
          "a.bin": { bytes: chunk(11) },
          "b.bin": { source: stalled.source },
        },
        name: "Too big",
        type: "application/octet-stream",
      }),
      "tree limit before a later stream ends"
    ).rejects.toBeInstanceOf(FileTooLargeError);
    stalled.release();
    await settled();
  });

  it("take every stream of one call in before the change, including a revision's", {
    timeout: 30_000,
  }, async () => {
    const { blobs, openArtifacts, settled } = await storage(kind);
    const stalled = openArtifacts();
    const other = openArtifacts();
    const free = gated([text("free")], []);
    free.release();
    const gate = gated([chunk(8)], [text("last")]);
    const creating = stalled.create({
      entries: {
        "a.txt": { source: free.source },
        "b.bin": { source: gate.source },
      },
      name: "Two streams",
      type: "application/octet-stream",
    });
    await gate.waiting;
    expect(await stagedFiles(blobs), "both staged").toHaveLength(2);
    await other.list();
    gate.release();
    const created = await creating;
    expect(
      await read(stalled, required(created.contentId), "a.txt"),
      "first stream"
    ).toBe("free");
    const seed = required(created.content);
    const next = gated([], [text("second")]);
    const revising = stalled.revise({
      artifactId: created.id,
      changes: { put: { "a.txt": { source: next.source } } },
      contentId: seed.id,
      expectedRevision: seed.revision,
    });
    await next.waiting;
    await other.list();
    next.release();
    expect(
      await read(other, (await revising).id, "a.txt"),
      "revision streamed"
    ).toBe("second");
    await settled();
  });

  it("are removed once abandoned by another owner, at first staging and at recover, while live staging stays", async () => {
    const { blobs, openArtifacts, store } = await storage(kind);
    const owner = async (age: number) => {
      const name = crypto.randomUUID();
      const directory = join(blobs, ".staging", name);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, crypto.randomUUID()), "staged elsewhere");
      const then = new Date(Date.now() - age);
      await utimes(directory, then, then);
      return name;
    };
    const old = await owner(DAY * 2);
    const fresh = await owner(0);
    const artifacts = openArtifacts();
    await textFile(artifacts, "Kept");
    const owners = async () => readdir(join(blobs, ".staging"));
    expect(await owners(), "abandoned removed at first staging").not.toContain(
      old
    );
    const older = await owner(DAY * 2);
    await writeFile(join(blobs, crypto.randomUUID()), "promoted, never named");
    const live = openArtifacts();
    const gate = gated([chunk(4)], [text("live")]);
    const staging = live.create({
      entries: { "live.bin": { source: gate.source } },
      name: "Live",
      type: "application/octet-stream",
    });
    await gate.waiting;
    const own = required(
      (await stagedFiles(blobs))
        .map((path) => path.split("/")[0])
        .find((name) => name !== fresh)
    );
    const then = new Date(Date.now() - DAY * 2);
    await utimes(join(blobs, ".staging", own), then, then);
    await artifacts.recover();
    expect(await owners(), "recover removes the abandoned").not.toContain(
      older
    );
    expect(await owners(), "fresh and live kept").toEqual(
      expect.arrayContaining([fresh, own])
    );
    gate.release();
    await staging;
    expect(await publishedFiles(blobs), "orphan pruned").toEqual(
      await referencedFiles(store)
    );
  });

  it("are never listed, read or removed as published files", async () => {
    const { blobs, openArtifacts } = await storage(kind);
    const files = blobFiles(blobs);
    const gate = gated([chunk(6)], []);
    const creating = openArtifacts({ files }).create({
      entries: { "big.bin": { source: gate.source } },
      name: "Hidden",
      type: "application/octet-stream",
    });
    await gate.waiting;
    const [staged] = await stagedFiles(blobs);
    const name = join(".staging", required(staged));
    expect(await Array.fromAsync(files.list()), "not listed").toEqual([]);
    await expect(
      Array.fromAsync(files.read(name, { end: 1, start: 0 })),
      "not read"
    ).rejects.toThrow("Invalid blob storage path");
    await expect(files.remove(name), "not removed").rejects.toThrow(
      "Invalid blob storage path"
    );
    gate.release();
    await creating;
  });
});

describe.each(
  STORE_KINDS.flatMap((kind) =>
    (["none", "staging", "plain"] as const).map(
      (files) => [files, kind] as const
    )
  )
)("chunked blob objects with %s files on the %s store", (files, kind) => {
  it("dedup, read across chunks, rewrite in place and reclaim, alone or in a transaction", {
    timeout: 30_000,
  }, async () => {
    const { blobs, openArtifacts, store } = await storage(kind);
    const staged = blobFiles(blobs);
    const chosen = {
      none: null,
      plain: {
        list: () => staged.list(),
        publish: (data: Uint8Array) => staged.publish(data),
        read: (path: string, span: { end: number; start: number }) =>
          staged.read(path, span),
        remove: (path: string) => staged.remove(path),
      },
      staging: staged,
    }[files];
    const artifacts = openArtifacts({ files: chosen });
    async function* twoChunks() {
      yield await Promise.resolve(chunk(7));
      yield await Promise.resolve(text("rest"));
    }
    const input = (name: string) => ({
      entries: { "f.bin": { source: twoChunks() } },
      name,
      type: "application/octet-stream",
    });
    const one = await artifacts.create(input("One"));
    const two = await artifacts.transaction((scoped) =>
      scoped.create(input("Two"))
    );
    expect(node(one.content, "f.bin").blobId, "deduplicated").toBe(
      node(two.content, "f.bin").blobId
    );
    expect(await store.listBlobs(), "manifest and two chunks").toHaveLength(3);
    const range = required(
      await artifacts.readFileRange(required(two.contentId), "f.bin", {
        start: CHUNK_BYTES - 2,
      })
    );
    const bytes: number[] = [];
    for await (const part of range.body) {
      bytes.push(...part);
    }
    expect(bytes, "across chunks").toEqual([7, 7, ...text("rest")]);
    const owned = await textFile(artifacts, "Owned", "before");
    for (const [next, grouped] of [
      ["after", false],
      ["again", true],
    ] as const) {
      const changes = { put: { "f.txt": { bytes: next } } };
      const written = grouped
        ? await artifacts.transaction((scoped) =>
            scoped.write({ artifactId: owned.id, changes })
          )
        : await artifacts.write({ artifactId: owned.id, changes });
      expect(node(written, "f.txt").blobId, `${next}: in place`).toBe(
        node(owned.content, "f.txt").blobId
      );
      expect(await read(artifacts, written.id), `${next}: read`).toBe(next);
    }
    for (const artifact of [one, two, owned]) {
      await artifacts.delete(artifact.id);
    }
    expect(await store.listBlobs(), "reclaimed").toEqual([]);
    expect(await publishedFiles(blobs), "no files").toEqual([]);
    expect(await stagedFiles(blobs), "no staging").toEqual([]);
  });
});

function failingFiles(root: string) {
  const files = blobFiles(root);
  const area = required(files.staging);
  const fail = { discard: false, promote: false, stage: false };
  const once = (key: keyof typeof fail) => {
    if (fail[key]) {
      fail[key] = false;
      throw new Error(`${key} failed`);
    }
  };
  const wrapped: BlobFiles = {
    ...files,
    staging: {
      abandon: () => area.abandon(),
      discard: async (staged) => {
        once("discard");
        await area.discard(staged);
      },
      promote: async (staged) => {
        once("promote");
        return area.promote(staged);
      },
      stage: async (bytes) => {
        once("stage");
        return area.stage(bytes);
      },
    },
  };
  return { fail, files: wrapped };
}

describe("staging that fails part way", () => {
  it("leaves nothing published or staged, and keeps a change's own outcome when its cleanup fails", async () => {
    const { blobs, settled, store } = await storage("memory");
    const { fail, files } = failingFiles(blobs);
    const artifacts = new Artifacts({ files, store });
    const logged = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const create = (bytes: string, name = "A") =>
      artifacts.create({
        entries: { "f.txt": { bytes } },
        name,
        type: "text/plain",
      });
    for (const key of ["stage", "promote"] as const) {
      fail[key] = true;
      await expect(create("x"), `${key} failed`).rejects.toThrow(
        `${key} failed`
      );
      expect(await artifacts.list(), `${key}: nothing created`).toMatchObject({
        total: 0,
      });
    }
    await settled();
    await create("same", "First");
    fail.discard = true;
    expect((await create("same", "Second")).name, "outcome kept").toBe(
      "Second"
    );
    expect(logged, "cleanup failure logged").toHaveBeenCalledWith(
      "Staged blob cleanup failed",
      expect.objectContaining({ message: "discard failed" })
    );
    async function* broken() {
      yield new Uint8Array(CHUNK_BYTES);
      fail.discard = true;
      yield await Promise.reject(new Error("source failed"));
    }
    await expect(
      artifacts.create({
        entries: { "f.bin": { source: broken() } },
        name: "Broken",
        type: "application/octet-stream",
      }),
      "own error kept"
    ).rejects.toThrow("source failed");
    expect(await store.listBlobs(), "one blob").toHaveLength(1);
    logged.mockRestore();
  });
});

describe("refusals ahead of reading a byte", () => {
  it.each(STORE_KINDS)("never pull a stream on the %s store", async (kind) => {
    const { openArtifacts } = await storage(kind);
    const artifacts = openArtifacts({ maxFileBytes: 4 });
    const watched = () => {
      const pulled = { value: false };
      async function* source(): AsyncIterable<Uint8Array> {
        pulled.value = true;
        yield await new Promise<Uint8Array>(() => undefined);
      }
      return { pulled, source: source() };
    };
    const created = await artifacts.create({ name: "Target", type: "t" });
    const cases = [
      ["missing artifact", "nowhere" as ArtifactId, {}, undefined],
      ["stale fence", created.id, {}, "elsewhere" as ContentId],
      [
        "missing blob reference",
        created.id,
        { "b.txt": { blobId: blobIdSchema.parse("nope") } },
        undefined,
      ],
    ] as const;
    for (const [label, artifactId, more, expectedContentId] of cases) {
      const { pulled, source } = watched();
      await expect(
        artifacts.write({
          artifactId,
          changes: { put: { "a.bin": { source }, ...more } },
          ...(expectedContentId === undefined ? {} : { expectedContentId }),
        }),
        label
      ).rejects.toThrow();
      expect(pulled.value, `${label}: never pulled`).toBe(false);
    }
    await expect(
      artifacts.write({
        artifactId: created.id,
        changes: {
          put: {
            "a.txt": { bytes: "far too long" },
            "b.txt": { bytes: 3, digest: "0".repeat(64) },
          },
        },
      }),
      "a missing digest wins over a byte limit"
    ).rejects.toBeInstanceOf(InvalidArtifactInputError);
  });
});

describe("a commit that fails", () => {
  it("removes the files it published unless its write landed", async () => {
    const { blobs, open } = await storage("memory");
    class FailsAfterLanding extends MemoryArtifactStore {
      override async transaction<T>(
        work: (view: ArtifactStore) => Promise<T>
      ): Promise<T> {
        let committed = false;
        const result = await super.transaction((view) =>
          work(
            interceptCommits(view, async (write, commit) => {
              committed = true;
              await commit(write);
            })
          )
        );
        if (committed) {
          throw new Error("failed after landing");
        }
        return result;
      }
    }
    const create = (store: ArtifactStore) =>
      new Artifacts({ files: blobFiles(blobs), store }).create({
        entries: { "entry.md": { bytes: "# Kept" } },
        metadata: { entry: "entry.md" },
        name: "Notes",
        type: "text/markdown",
      });
    await expect(
      create(
        interceptCommits(open(), () => Promise.reject(new Error("refused")))
      ),
      "refused before landing"
    ).rejects.toThrow("refused");
    expect(await publishedFiles(blobs), "files removed").toEqual([]);
    const landed = new FailsAfterLanding();
    await expect(create(landed), "failed after landing").rejects.toThrow(
      "failed after landing"
    );
    const [artifact] = (await new Artifacts({ store: landed }).list()).items;
    expect(await publishedFiles(blobs), "files kept").toHaveLength(1);
    expect(
      decoded(
        (
          await new Artifacts({
            files: blobFiles(blobs),
            store: landed,
          }).readRoot(required(artifact?.contentId))
        )?.blob
      ),
      "readable"
    ).toBe("# Kept");
  });

  it("runs every commit effect after an application failure and keeps every error", async () => {
    const artifacts = new Artifacts();
    const original = new Error("host application failed");
    const effectError = new Error("effect failed");
    let completed = false;
    artifacts.bind(() => Promise.reject(original));
    const failure = await artifacts
      .transaction(async (scoped, effects) => {
        await scoped.create({ name: "A", type: "text/plain" });
        effects.afterCommit(() => Promise.reject(effectError));
        effects.afterCommit(() => {
          completed = true;
          return Promise.resolve();
        });
      })
      .catch((error: unknown) => error);
    expect(completed, "later effect ran").toBe(true);
    expect(failure, "committed failure").toBeInstanceOf(
      StorageApplicationError
    );
    const { errors } = (failure as { cause: AggregateError }).cause;
    expect(errors[0], "application error first").toBeInstanceOf(
      ArtifactApplicationError
    );
    expect(
      [(errors[0] as Error).cause, errors[1]],
      "original errors kept"
    ).toEqual([original, effectError]);
  });
});

describe("a durable recover started while a store transaction runs", () => {
  it.each(
    STORE_KINDS.flatMap((kind) =>
      (["commit", "rollback"] as const).map(
        (outcome) => [kind, outcome] as const
      )
    )
  )(
    "on the %s store waits for it to %s, then reclaims only what no record names",
    async (kind, outcome) => {
      const { blobs, openArtifacts, store } = await storage(kind);
      const files = blobFiles(blobs);
      const durable = openArtifacts({ files, store });
      const created = await textFile(durable, "A", "before");
      const original = await publishedFiles(blobs);
      const written = Promise.withResolvers<void>();
      const proceed = Promise.withResolvers<void>();
      const settled = required(store.transaction)
        .call(store, async (view) => {
          await new Artifacts({ files, store: view }).write({
            artifactId: created.id,
            changes: { put: { "f.txt": { bytes: "after" } } },
          });
          written.resolve();
          await proceed.promise;
          if (outcome === "rollback") {
            throw new Error("rolled back");
          }
        })
        .catch(() => undefined);
      await written.promise;
      const recovering = durable.recover();
      expect(
        await publishedFiles(blobs),
        "published while the transaction runs"
      ).toHaveLength(original.length + 1);
      proceed.resolve();
      await settled;
      await recovering;
      expect(
        await read(durable, required(created.contentId)),
        "records decide"
      ).toBe(outcome === "commit" ? "after" : "before");
      const after = await publishedFiles(blobs);
      expect(after, "one file left").toHaveLength(1);
      expect(
        after.join() === original.join(),
        "original kept on rollback"
      ).toBe(outcome === "rollback");
    }
  );

  it.each(STORE_KINDS)(
    "keeps the file a change retired when work over the %s store's view throws",
    async (kind) => {
      const { blobs, store } = await storage(kind);
      const files = blobFiles(blobs);
      const outer = new Artifacts({ files, store });
      const created = await textFile(outer, "A", "before");
      await expect(
        required(store.transaction).call(store, async (view) => {
          await new Artifacts({ files, store: view }).write({
            artifactId: created.id,
            changes: { put: { "f.txt": { bytes: "after" } } },
          });
          throw new Error("rolled back");
        }),
        "work threw"
      ).rejects.toThrow("rolled back");
      expect(await read(outer, required(created.contentId)), "original").toBe(
        "before"
      );
    }
  );
});

describe("metadata", () => {
  it("keeps keys a patch leaves undefined, keeps failure detail, and refuses what is not plain JSON", async () => {
    const store = new MemoryArtifactStore();
    const artifacts = new Artifacts({ store });
    const created = await artifacts.create({
      entries: { "index.html": { bytes: "<h1>Hi</h1>", mime: "text/html" } },
      metadata: { entry: "index.html", kept: "yes" },
      name: "Page",
      type: "text/html",
    });
    const contentId = required(created.contentId);
    const failure = { code: "failed", message: "why", retryAfter: 30 };
    expect(
      (
        await artifacts.setMetadata(contentId, {
          added: 1,
          failure,
          kept: undefined,
        })
      ).metadata,
      "undefined keeps, failure detail kept"
    ).toEqual({ added: 1, entry: "index.html", failure, kept: "yes" });
    const ownProto = <T extends object>(value: T, proto: unknown) =>
      Object.defineProperty(value, "__proto__", {
        enumerable: true,
        value: proto,
        writable: true,
      });
    const refused = await Promise.all(
      [
        () => artifacts.setMetadata(contentId, ownProto({}, { nested: true })),
        () => artifacts.patchArtifactMetadata(created.id, ownProto({}, 1)),
        () => artifacts.setMetadata(contentId, { at: new Date(0) }),
        () => artifacts.setMetadata(contentId, { big: 1n }),
        () =>
          artifacts.setMetadata(contentId, { far: Number.POSITIVE_INFINITY }),
        () => artifacts.patchArtifactMetadata(created.id, { owner: new Map() }),
        () =>
          artifacts.setMetadata(contentId, {
            failure: Object.assign(new Date(0), { code: "x", message: "y" }),
          }),
      ].map((attempt) =>
        attempt().then(
          () => "accepted",
          () => "refused"
        )
      )
    );
    expect(refused, "not plain JSON").toEqual(
      Array.from({ length: 7 }, () => "refused")
    );
    const stored = required(await store.getContent(contentId));
    await store.commit({
      putContents: [
        {
          ...stored,
          metadata: ownProto({ ...stored.metadata }, { nested: true }),
        },
      ],
    });
    const reread = required(await artifacts.getContent(contentId));
    expect(
      Object.getOwnPropertyDescriptor(reread.metadata, "__proto__")?.value,
      "an own __proto__ key a store holds reads back as data"
    ).toEqual({ nested: true });
  });
});

describe("tree digests", () => {
  it("match digests written before explicit parents, and differ for every special entry", async () => {
    const file = {
      bytes: 3,
      digest: "a".repeat(64),
      mime: null,
      type: "file",
    } as const;
    expect(
      await digestTree({ src: { type: "directory" }, "src/file": file }),
      "legacy file-only digest"
    ).toBe(await digestJson([["src/file", file.digest]]));
    const digests = await Promise.all(
      [
        {},
        { item: { type: "directory" } },
        { item: { type: "socket" } },
        { item: { type: "device" } },
        { item: { type: "pipe" } },
        { item: { target: "one", type: "symlink" } },
        { item: { target: "two", type: "symlink" } },
      ].map((tree) => digestTree(tree as never))
    );
    expect(new Set(digests).size, "all distinct").toBe(digests.length);
    expect(
      await digestTree({ a: { type: "directory" }, z: file }),
      "order free"
    ).toBe(await digestTree({ a: { type: "directory" }, z: file }));
  });
});

describe("validateBlob", () => {
  it("accepts one source and refuses the rest with stable messages", () => {
    const id = blobIdSchema.parse("blob");
    const valid = {
      byteLength: 1,
      bytes: new Uint8Array(1),
      createdAt: 0,
      digest: "a".repeat(64),
      id,
    };
    const check = (overrides: Record<string, unknown>) => {
      try {
        validateBlob({ ...valid, ...overrides } as unknown as Blob);
        return "valid";
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(
      [
        {},
        { bytes: undefined, path: "blobs/a" },
        { bytes: undefined, chunks: [blobIdSchema.parse("leaf")] },
        { id: "" },
        { path: "blobs/a" },
        { bytes: undefined },
        { digest: "A".repeat(64) },
        { byteLength: 1.5 },
        { byteLength: 2 },
        { bytes: undefined, path: "a\0b" },
        { bytes: undefined, chunks: [] },
        { bytes: undefined, chunks: [id] },
      ].map(check),
      "outcomes"
    ).toEqual([
      "valid",
      "valid",
      "valid",
      "Invalid blob: ",
      "Invalid blob: blob",
      "Invalid blob: blob",
      "Invalid blob: blob",
      "Invalid blob: blob",
      "Blob size mismatch: blob",
      "Invalid blob path: blob",
      "Invalid blob chunks: blob",
      "Invalid blob chunks: blob",
    ]);
  });
});

describe("file responses", () => {
  it("serve ranges, honour caller headers, ignore malformed ranges and close a cancelled source", async () => {
    const artifacts = new Artifacts();
    const created = await artifacts.create({
      entries: {
        "clip.mp4": { bytes: "0123456789", mime: "video/mp4" },
        "index.html": { bytes: "<p>page</p>", mime: "text/html" },
        "raw.bin": { bytes: "raw" },
      },
      name: "Media",
      type: "text/html",
    });
    const content = required(created.content);
    const overridden = await fileResponse(artifacts, content, "index.html", {
      headers: { "Content-Type": "text/plain" },
    });
    expect(
      [
        overridden.headers.get("Content-Type"),
        overridden.headers.get("Content-Length"),
      ],
      "caller type kept"
    ).toEqual(["text/plain", "11"]);
    await overridden.body?.cancel();
    expect(
      (await fileResponse(artifacts, content, "raw.bin")).headers.get(
        "Content-Type"
      ),
      "no mime"
    ).toBe("application/octet-stream");
    const served = await Promise.all(
      [
        "bytes=2-5",
        "bytes=7-",
        "bytes=7-99",
        "bytes=-3",
        "bytes=4-1",
        "bytes=0-1,4-5",
        "invalid",
        "bytes=9007199254740992-",
      ].map(async (range) => {
        const response = await fileResponse(artifacts, content, "clip.mp4", {
          range,
        });
        return [
          response.status,
          response.headers.get("Content-Range"),
          await response.text(),
        ];
      })
    );
    expect(served, "ranges").toEqual([
      [206, "bytes 2-5/10", "2345"],
      [206, "bytes 7-9/10", "789"],
      [206, "bytes 7-9/10", "789"],
      [200, null, "0123456789"],
      [200, null, "0123456789"],
      [200, null, "0123456789"],
      [200, null, "0123456789"],
      [200, null, "0123456789"],
    ]);
    const source = { closed: undefined as unknown, pulled: 0 };
    const body = {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          source.pulled += 1;
          return Promise.resolve({ done: false, value: new Uint8Array([1]) });
        },
        return: (reason: unknown) => {
          source.closed = reason;
          return Promise.resolve({ done: true, value: undefined });
        },
      }),
    };
    const seeking = await fileResponse(
      {
        readFileRange: () =>
          Promise.resolve({
            ...node(content, "clip.mp4"),
            body,
            path: "clip.mp4",
            range: { end: 10, start: 0 },
          } as FileRangeResolved),
      },
      content,
      "clip.mp4"
    );
    expect(source.pulled, "nothing prefetched").toBe(0);
    const stream = required(seeking.body).getReader();
    await stream.read();
    await stream.cancel("new seek");
    expect([source.pulled, source.closed], "closed on cancel").toEqual([
      1,
      "new seek",
    ]);
    const vanished = await fileResponse(
      { readFileRange: () => Promise.resolve(null) },
      content,
      "clip.mp4"
    );
    expect(vanished.status, "a file gone between lookup and read").toBe(404);
  });
});

describe("references", () => {
  it("keep a selected version, choose a default root, and report broken or foreign entries", async () => {
    const store = new MemoryArtifactStore();
    const artifacts = new Artifacts({ store });
    const make = (entries: Record<string, string>, metadata = {}) =>
      artifacts.create({
        entries: Object.fromEntries(
          Object.entries(entries).map(([path, bytes]) => [path, { bytes }])
        ),
        metadata,
        name: "R",
        type: "application/octet-stream",
      });
    const page = await make({ "index.html": "v1", "style.css": "s" });
    const old = required(page.content);
    const next = await artifacts.revise({
      artifactId: page.id,
      changes: { put: { "index.html": { bytes: "v2" } } },
      contentId: old.id,
      expectedRevision: old.revision,
    });
    const resolve = async (
      reference: Parameters<typeof resolveReference>[1]
    ) => {
      const result = await resolveReference(artifacts, reference);
      return result.status === "available"
        ? [result.content?.id ?? null, result.path, result.entry?.type ?? null]
        : result.reason;
    };
    const image = await make({ "image.png": "png" });
    const two = await make({ "one.txt": "1", "two.txt": "2" });
    const built = await make(
      { "out/index.html": "built", "src/main.ts": "src" },
      { entry: "out/index.html" }
    );
    const empty = await artifacts.create({ name: "Empty", type: "files" });
    const other = await make({ "x.txt": "x" });
    const broken = await make({ "index.html": "page" });
    const stored = required(broken.content);
    await store.commit({
      putContents: [{ ...stored, metadata: { entry: "missing.html" } }],
    });
    expect(
      await Promise.all(
        [
          { artifactId: page.id },
          { artifactId: page.id, contentId: old.id },
          { artifactId: image.id },
          { artifactId: two.id },
          { artifactId: built.id },
          { artifactId: built.id, path: "src/main.ts" },
          { artifactId: built.id, path: "out" },
          { artifactId: built.id, path: "nope.txt" },
          { artifactId: empty.id },
          { artifactId: empty.id, path: "route" },
          { artifactId: page.id, contentId: required(other.contentId) },
          { artifactId: broken.id },
          ...["", "../secret", "/absolute", "a/../b", "a\\b", "a\0b"].map(
            (path) => ({ artifactId: page.id, path })
          ),
        ].map(resolve)
      ),
      "resolved"
    ).toEqual([
      [next.id, "index.html", "file"],
      [old.id, "index.html", "file"],
      [required(image.contentId), "image.png", "file"],
      [required(two.contentId), null, null],
      [required(built.contentId), "out/index.html", "file"],
      [required(built.contentId), "src/main.ts", "file"],
      [required(built.contentId), "out", "directory"],
      [required(built.contentId), "nope.txt", null],
      [null, null, null],
      [null, "route", null],
      "content-mismatch",
      "entry-missing",
      ...Array.from({ length: 6 }, () => "path-invalid"),
    ]);
    expect(
      (await artifacts.getContent(next.id))?.state,
      "resolving does not freeze"
    ).toBe("ready");
  });
});

describe("blobs another writer left behind", () => {
  it("refuse reads whose descriptors, manifests or chunks do not add up", async () => {
    const store = new MemoryArtifactStore();
    const artifacts = new Artifacts({ chunkBytes: 4, store });
    const created = await artifacts.create({
      entries: { "f.txt": { bytes: "abcdefghij" } },
      name: "Chunked",
      type: "text/plain",
    });
    const content = required(created.content);
    const file = node(content, "f.txt");
    const manifest = required(await store.getBlob(file.blobId));
    const [first, second] = required(manifest.chunks);
    const leaf = required(await store.getBlob(required(first)));
    const corrupt = async (blobs: readonly Blob[], tree?: Content["tree"]) => {
      const scratch = new MemoryArtifactStore({
        records: await store.records(),
      });
      await scratch.commit({
        putBlobs: blobs,
        ...(tree ? { putContents: [{ ...content, tree }] } : {}),
      });
      return new Artifacts({ store: scratch })
        .readFile(content.id, "f.txt")
        .then(
          (found) => decoded(found?.blob),
          (error: unknown) => (error as Error).message
        );
    };
    expect(
      await Promise.all([
        corrupt([], { "f.txt": { ...file, bytes: 3 } }),
        corrupt([
          {
            ...manifest,
            chunks: [required(first), required(second), required(second)],
          } as Blob,
        ]),
        corrupt([
          { ...leaf, bytes: undefined, chunks: [required(second)] } as Blob,
        ]),
        corrupt([{ ...manifest, chunks: [required(first)] } as Blob]),
        corrupt([], {
          "f.txt": { ...file, blobId: blobIdSchema.parse("gone") },
        }),
      ]),
      "refused"
    ).toEqual([
      "Blob descriptor mismatch: f.txt",
      `Invalid manifest chunk size: ${required(second)}`,
      "Nested blob manifests are invalid",
      `Invalid manifest size: ${file.blobId}`,
      '[artifacts] invalid blobId: Missing blob "gone"',
    ]);
  });
});

describe("a commit that races another instance", () => {
  it("is refused by the store when the Content or pointer it read has moved", async () => {
    const backing = new MemoryArtifactStore();
    const bare = (store: ArtifactStore): ArtifactStore => ({
      commit: (write) => store.commit(write),
      findBlobs: (digest) => store.findBlobs(digest),
      findReferences: (id) => store.findReferences(id),
      getArtifact: (id) => store.getArtifact(id),
      getBlob: (id) => store.getBlob(id),
      getContent: (id) => store.getContent(id),
      listArtifacts: (query) => store.listArtifacts(query),
      listBlobs: () => store.listBlobs(),
      listContents: (artifactId) => store.listContents(artifactId),
    });
    const peer = new Artifacts({ store: backing });
    const created = await textFile(peer, "Doc", "c1");
    const frozen = await peer.freeze(required(created.contentId));
    const racing = (race: () => Promise<unknown>) => {
      let raced = false;
      return new Artifacts({
        store: interceptCommits(bare(backing), async (write, commit) => {
          if (!raced) {
            raced = true;
            await race();
          }
          await commit(write);
        }),
      });
    };
    await expect(
      racing(() =>
        peer.revise({
          artifactId: created.id,
          changes: { put: { "f.txt": { bytes: "c2" } } },
          contentId: frozen.id,
          expectedRevision: frozen.revision,
        })
      ).revise({
        artifactId: created.id,
        changes: { put: { "f.txt": { bytes: "stale" } } },
        contentId: frozen.id,
        expectedRevision: frozen.revision,
      }),
      "pointer moved under a revise"
    ).rejects.toBeInstanceOf(StaleContentError);
    const current = required((await peer.get(created.id))?.content);
    await expect(
      racing(() =>
        peer.write({
          artifactId: created.id,
          changes: { put: { "f.txt": { bytes: "raced" } } },
        })
      ).freeze(current.id, { expectedRevision: current.revision }),
      "revision moved under a freeze"
    ).rejects.toBeInstanceOf(StaleContentError);
    await expect(
      backing.commit({
        preconditions: {
          artifactContentIds: { [created.id]: "wrong" as ContentId },
        },
      }),
      "stale pointer precondition"
    ).rejects.toBeInstanceOf(StaleContentError);
    await expect(
      backing.commit({
        preconditions: { contentRevisions: { ["gone" as ContentId]: 1 } },
      }),
      "precondition on missing Content"
    ).rejects.toMatchObject({ artifactId: null });
    const multi = await peer.transaction(async (scoped) => {
      const made = await scoped.create({
        entries: { "f.txt": { bytes: "v1" } },
        name: "Multi",
        type: "text/plain",
      });
      const next = await scoped.write({
        artifactId: made.id,
        changes: { put: { "f.txt": { bytes: "v2" } } },
        expectedContentId: made.contentId,
        expectedRevision: required(made.content).revision,
      });
      return scoped.freeze(next.id, { expectedRevision: next.revision });
    });
    expect(multi.state, "own writes never conflict").toBe("frozen");
  });
});

describe("a memory store's starting records", () => {
  it("are its own, even where the caller's bytes sit over shared memory", async () => {
    const bytes = new Uint8Array(new SharedArrayBuffer(1));
    bytes[0] = 1;
    const id = blobIdSchema.parse("shared");
    const store = new MemoryArtifactStore({
      records: {
        artifacts: [],
        blobs: [
          { byteLength: 1, bytes, createdAt: 0, digest: "a".repeat(64), id },
        ],
        contents: [],
      },
    });
    bytes[0] = 9;
    const stored = await store.getBlob(id);
    expect(stored?.bytes, "copied").toEqual(new Uint8Array([1]));
    expect(
      stored?.bytes?.buffer instanceof SharedArrayBuffer,
      "not shared"
    ).toBe(false);
  });
});
