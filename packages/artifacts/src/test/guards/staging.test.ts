import { mkdir, readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ArtifactApplicationError,
  type ArtifactId,
  Artifacts,
  type Blob,
  type BlobFiles,
  blobIdSchema,
  CHUNK_BYTES,
  type Content,
  type ContentId,
  FileTooLargeError,
  InvalidArtifactInputError,
  StaleContentError,
  type StoredFile,
} from "@foundry/artifacts";
import { blobFiles } from "@foundry/artifacts/node";
import type { ArtifactStore } from "@foundry/artifacts/store";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { interceptCommits } from "@foundry/artifacts/testing";
import { StorageApplicationError } from "@foundry/core/storage";
import { describe, expect, it, vi } from "vitest";
import { required } from "../helpers/required";
import {
  chunk,
  decoded,
  gated,
  publishedFiles,
  referencedFiles,
  stagedFiles,
  storage,
  text,
} from "../helpers/staging";
import { STORE_KINDS } from "../helpers/stores";

const DAY = 24 * 60 * 60 * 1000;

function node(content: Content | null | undefined, path: string): StoredFile {
  const entry = required(content).tree[path];
  if (entry?.type !== "file") {
    throw new Error(`Expected a file at ${path}`);
  }
  return entry;
}

const read = async (artifacts: Artifacts, id: ContentId, path = "f.txt") =>
  decoded((await artifacts.readFile(id, path))?.blob);

const textFile = (artifacts: Artifacts, name: string, bytes = name) =>
  artifacts.create({
    entries: { "f.txt": { bytes } },
    name,
    type: "text/plain",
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
    const shared = required(
      node((await other.get(seed.id))?.content, "f.txt").blob
    );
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
    expect(node(one?.content, "same.txt").blob, "one blob").toBe(
      node(two?.content, "same.txt").blob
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
    await artifacts.recover({ pruneOrphanFiles: true });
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
    expect(node(one.content, "f.bin").blob, "deduplicated").toBe(
      node(two.content, "f.bin").blob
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
      expect(node(written, "f.txt").blob, `${next}: in place`).toBe(
        node(owned.content, "f.txt").blob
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
      const recovering = durable.recover({ pruneOrphanFiles: true });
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
    const fileBlob = required(file.blob);
    const manifest = required(await store.getBlob(fileBlob));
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
          "f.txt": {
            blob: blobIdSchema.parse("gone"),
            bytes: file.bytes,
            digest: file.digest,
            mime: file.mime,
            type: "file",
          },
        }),
      ]),
      "refused"
    ).toEqual([
      "Blob descriptor mismatch: f.txt",
      `Invalid manifest chunk size: ${required(second)}`,
      "Nested blob manifests are invalid",
      `Invalid manifest size: ${fileBlob}`,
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
