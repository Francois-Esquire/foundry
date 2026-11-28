import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileNode, StorageNode } from "@foundry/core/storage";
import { describe, expect, expectTypeOf, onTestFinished, test } from "vitest";
import { Artifacts } from "../artifacts";
import { CHUNK_BYTES } from "../blob-staging";
import type { BlobId } from "../ids";
import { blobFiles } from "../node";
import type { ContentTree, StoredFile } from "../schema";
import {
  artifactMetadataSchema,
  artifactRecordsSchema,
  artifactSchema,
  contentMetadataSchema,
  contentTreeSchema,
} from "../schema";
import { MemoryArtifactStore } from "../store/memory";

function withOwnProto<T extends object>(fields: T, value: unknown): T {
  return Object.defineProperty({ ...fields }, "__proto__", {
    configurable: true,
    enumerable: true,
    value,
    writable: true,
  });
}

function ownProto(value: object | undefined): unknown {
  if (value === undefined || !Object.hasOwn(value, "__proto__")) {
    throw new Error("Expected an own __proto__ property");
  }
  return Object.getOwnPropertyDescriptor(value, "__proto__")?.value;
}

async function storedRecords(withFiles: boolean) {
  const store = new MemoryArtifactStore();
  let files: ReturnType<typeof blobFiles> | undefined;
  if (withFiles) {
    const root = await mkdtemp(join(tmpdir(), "artifact-schema-"));
    onTestFinished(() => rm(root, { force: true, recursive: true }));
    files = blobFiles(join(root, "blobs"));
  }
  const artifacts = new Artifacts({
    store,
    ...(files ? { files } : {}),
  });
  const created = await artifacts.create({
    entries: {
      assets: { type: "directory" },
      "index.html": { bytes: "<h1>Hi</h1>", mime: "text/html" },
      large: { bytes: new Uint8Array(CHUNK_BYTES + 1) },
      latest: { target: "index.html", type: "symlink" },
    },
    freeze: { tag: "v1" },
    metadata: { entry: "index.html", label: "first" },
    name: "Page",
    type: "text/html",
  });
  await artifacts.archive(created.id);
  return store.records();
}

describe("Artifact record schema", () => {
  test.each([
    ["inline and chunked blobs", false],
    ["backing-file blobs", true],
  ])("accepts the records a store holds with %s", async (_, withFiles) => {
    const records = await storedRecords(withFiles);

    expect(artifactRecordsSchema.safeParse(records).error).toBeUndefined();
    expect(records.blobs.some((blob) => blob.chunks !== undefined)).toBe(true);
    expect(
      records.blobs.some((blob) =>
        withFiles ? blob.path !== undefined : blob.bytes !== undefined
      )
    ).toBe(true);
  });

  test("refuses keys a record does not define", async () => {
    const [artifact] = (await storedRecords(false)).artifacts;

    expect(artifactSchema.safeParse({ ...artifact, extra: 1 }).success).toBe(
      false
    );
  });

  test("keeps failure fields beyond code and message", async () => {
    const store = new MemoryArtifactStore();
    const artifacts = new Artifacts({ store });
    const created = await artifacts.create({
      entries: { "a.txt": { bytes: "a" } },
      name: "A",
      type: "text/plain",
    });
    const contentId = created.content?.id;
    if (contentId === undefined) {
      throw new Error("Expected Content");
    }
    const failure = { code: "failed", message: "why", retryAfter: 30 };
    await artifacts.setMetadata(contentId, { failure });

    const records = await store.records();
    const [content] = artifactRecordsSchema.parse(records).contents;

    expect(content?.metadata.failure).toStrictEqual(failure);
  });

  test("returns own __proto__ keys the store keeps while metadata patches reject own __proto__", async () => {
    const store = new MemoryArtifactStore();
    const artifacts = new Artifacts({ store });
    const created = await artifacts.create({
      entries: withOwnProto(
        { "index.html": { bytes: "<h1>Hi</h1>", mime: "text/html" } },
        { type: "directory" }
      ),
      metadata: {
        entries: { home: "index.html" },
        entry: "index.html",
      },
      name: "Page",
      type: "text/html",
    });
    const contentId = created.content?.id;
    if (contentId === undefined) {
      throw new Error("Expected Content");
    }
    await expect(
      artifacts.setMetadata(
        contentId,
        withOwnProto({ entry: "index.html" }, { nested: true })
      )
    ).rejects.toThrow(TypeError);
    await expect(
      artifacts.patchArtifactMetadata(
        created.id,
        withOwnProto({ sessionId: "s" }, 1)
      )
    ).rejects.toThrow(TypeError);

    const storedArtifact = await store.getArtifact(created.id);
    const storedContent = await store.getContent(contentId);
    if (storedArtifact === null || storedContent === null) {
      throw new Error("Expected stored artifact and content");
    }
    await store.commit({
      putArtifacts: [
        {
          ...storedArtifact,
          metadata: withOwnProto({ sessionId: "s" }, 1),
        },
      ],
      putContents: [
        {
          ...storedContent,
          metadata: withOwnProto(
            {
              entries: withOwnProto({ home: "index.html" }, "index.html"),
              entry: "index.html",
              failure: withOwnProto(
                { code: "failed", message: "why", retryAfter: 30 },
                "cause"
              ),
            },
            { nested: true }
          ),
        },
      ],
    });
    const records = await store.records();
    const [stored] = records.contents;
    expect(ownProto(stored?.tree)).toStrictEqual({ type: "directory" });

    const parsed = artifactRecordsSchema.parse(records);

    expect(parsed).toStrictEqual(records);
    const [artifact] = parsed.artifacts;
    const [content] = parsed.contents;
    expect(ownProto(artifact?.metadata)).toBe(1);
    expect(ownProto(content?.metadata)).toStrictEqual({ nested: true });
    expect(ownProto(content?.metadata.entries)).toBe("index.html");
    expect(ownProto(content?.metadata.failure)).toBe("cause");
    expect(content?.metadata.failure).toMatchObject({ retryAfter: 30 });
    expect(ownProto(content?.tree)).toStrictEqual({ type: "directory" });
  });

  test("accepts a tree without a prototype, as `Artifacts` builds them", () => {
    const tree = Object.assign(Object.create(null) as object, {
      assets: { type: "directory" },
    });

    expect(contentTreeSchema.parse(tree)).toBe(tree);
  });

  test("checks an own __proto__ entry like any other", () => {
    expect(
      contentTreeSchema.safeParse(withOwnProto({}, { type: "bogus" })).success
    ).toBe(false);
    expect(
      contentMetadataSchema.safeParse({ entries: withOwnProto({}, 1) }).success
    ).toBe(false);
  });

  test.each([
    ["a path that escapes the root", { "../escape": { type: "directory" } }],
    ["an empty path", { "": { type: "directory" } }],
    ["an empty symlink target", { link: { target: "", type: "symlink" } }],
    [
      "a symlink target with NUL",
      { link: { target: "a\0b", type: "symlink" } },
    ],
  ])("refuses a tree with %s", (_, tree) => {
    expect(contentTreeSchema.safeParse(tree).success).toBe(false);
  });

  test.each([
    ["a bigint", 1n],
    ["a Date", new Date(0)],
    ["undefined", undefined],
    ["a non-finite number", Number.POSITIVE_INFINITY],
  ])("refuses metadata holding %s", (_, value) => {
    expect(artifactMetadataSchema.safeParse({ value }).success).toBe(false);
    expect(contentMetadataSchema.safeParse({ value }).success).toBe(false);
    expect(
      contentMetadataSchema.safeParse({
        failure: { code: "failed", message: "why", value },
      }).success
    ).toBe(false);
  });

  test.each([
    ["a Date", new Date(0)],
    ["a Map", new Map()],
    ["an array", []],
    ["null", null],
  ])("refuses %s as metadata", (_, value) => {
    expect(artifactMetadataSchema.safeParse(value).success).toBe(false);
    expect(contentMetadataSchema.safeParse(value).success).toBe(false);
  });

  test("refuses non-plain objects nested in metadata", () => {
    const dated = Object.assign(new Date(0), { code: "x", message: "y" });

    expect(contentMetadataSchema.safeParse({ failure: dated }).success).toBe(
      false
    );
    expect(
      contentMetadataSchema.safeParse({ label: { at: new Date(0) } }).success
    ).toBe(false);
    expect(artifactMetadataSchema.safeParse({ owner: new Map() }).success).toBe(
      false
    );
  });

  test("restates Core's storage nodes exactly", () => {
    expectTypeOf<Omit<StoredFile, "blobId">>().toEqualTypeOf<FileNode>();
    expectTypeOf<StoredFile["blobId"]>().toEqualTypeOf<BlobId>();
    expectTypeOf<Exclude<ContentTree[string], StoredFile>>().toEqualTypeOf<
      Exclude<StorageNode, FileNode>
    >();
  });
});
