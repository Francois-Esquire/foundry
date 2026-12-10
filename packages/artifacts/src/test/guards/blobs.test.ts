import { Buffer } from "node:buffer";
import {
  ArtifactExistsError,
  type ArtifactId,
  Artifacts,
  type Blob,
  blobIdSchema,
  type Content,
  type ContentId,
  ContentNotFoundError,
  ContentStateError,
  digestTree,
  type FileRangeResolved,
  StaleContentError,
  type StoredFile,
  validateBlob,
} from "@foundry/artifacts";
import { fileResponse } from "@foundry/artifacts/delivery";
import { resolveReference } from "@foundry/artifacts/references";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { digestJson } from "@foundry/lib/digest";
import { describe, expect, it } from "vitest";
import { required } from "../helpers/required";
import { decoded, gated, storage, text } from "../helpers/staging";
import { openStore, STORE_KINDS } from "../helpers/stores";

const MAX_STAGING_STREAMS = 8;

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
