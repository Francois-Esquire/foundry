import { mkdtempSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { Artifacts } from "../index";
import { artifactFileSystem, blobFiles, JsonArtifactStore } from "../node";
import { describeArtifacts } from "../testing/artifacts";
import { describeArtifactStore } from "../testing/store";

const root = mkdtempSync(join(tmpdir(), "artifact-json-"));
afterAll(() => rm(root, { force: true, recursive: true }));

const recordsPath = () => join(root, crypto.randomUUID(), "records.json");
const store = () => new JsonArtifactStore({ path: recordsPath() });

function jsonStorage() {
  const directory = join(root, crypto.randomUUID());
  return (scope: string) =>
    new JsonArtifactStore({ path: join(directory, scope, "records.json") });
}

describeArtifactStore("JSON", jsonStorage, { hooked: false });
describeArtifacts("JSON", store);

describe("JSON Artifact store persistence", () => {
  it("reopens committed Artifacts with dates and inline bytes intact", async () => {
    const path = recordsPath();
    const created = await new Artifacts({
      store: new JsonArtifactStore({ path }),
    }).create({
      entries: { "entry.md": { bytes: "# Hello", mime: "text/markdown" } },
      metadata: { entry: "entry.md" },
      name: "Hello",
      type: "text/markdown",
    });

    const reopened = new Artifacts({
      store: new JsonArtifactStore({ path }),
    });
    const artifact = await reopened.get(created.id);
    expect(typeof artifact?.createdAt).toBe("number");
    expect(artifact?.createdAt).toBe(created.createdAt);
    if (!artifact?.content) {
      throw new Error("Expected Content");
    }
    const entry = await reopened.readRoot(artifact.content.id);
    expect(new TextDecoder().decode(entry?.blob)).toBe("# Hello");
  });

  it("keeps every write when two stores share one file", async () => {
    const path = recordsPath();
    const first = new Artifacts({
      store: new JsonArtifactStore({ path }),
    });
    const second = new Artifacts({
      store: new JsonArtifactStore({ path }),
    });
    await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        (index % 2 === 0 ? first : second).create({
          name: `Entry ${String(index)}`,
          type: "text/markdown",
        })
      )
    );
    expect((await first.list({})).total).toBe(6);
    expect((await second.list({})).total).toBe(6);
  });

  it("stores file bytes as blob files beside the records", async () => {
    const directory = join(root, crypto.randomUUID());
    const artifacts = new Artifacts({
      files: blobFiles(join(directory, "blobs")),
      store: new JsonArtifactStore({ path: join(directory, "records.json") }),
    });
    await artifacts.create({
      entries: { "entry.md": { bytes: "# Blob" } },
      name: "Blob",
      type: "text/markdown",
    });
    const text = await readFile(join(directory, "records.json"), "utf8");
    expect(text).not.toContain("$bytes");
    expect(text).toContain('"path"');
  });

  it("reopens metadata shaped like its own date and byte tags unchanged", async () => {
    const path = recordsPath();
    const metadata = {
      at: { $date: "not a date" },
      escaped: { $object: { $bytes: "kept" } },
      marker: { $bytes: "not base64!" },
      nested: [{ $date: "2020-01-01T00:00:00.000Z" }],
    };
    const created = await new Artifacts({
      store: new JsonArtifactStore({ path }),
    }).create({
      entries: { "notes.txt": { bytes: "notes" } },
      metadata,
      name: "Tagged",
      type: "text/plain",
    });

    const reopened = new Artifacts({
      store: new JsonArtifactStore({ path }),
    });
    const artifact = await reopened.get(created.id);
    expect(artifact?.content?.metadata).toMatchObject(metadata);
  });

  it("applies commits to a bound directory before the mutation returns", async () => {
    const directory = join(root, crypto.randomUUID());
    const artifacts = new Artifacts({
      store: new JsonArtifactStore({ path: join(directory, "records.json") }),
    });
    const filesystem = artifactFileSystem({
      artifacts,
      root: join(directory, "files"),
    });
    try {
      const created = await artifacts.create({
        entries: { "entry.md": { bytes: "# Bound" } },
        name: "Bound",
        type: "text/markdown",
      });
      const { path } = await filesystem.resolve({ artifactId: created.id });
      expect(await readFile(join(path, "entry.md"), "utf8")).toBe("# Bound");
    } finally {
      await filesystem.close();
    }
  }, 2000);

  it("refuses an unreadable records file instead of starting empty", async () => {
    const path = recordsPath();
    const artifacts = new Artifacts({
      store: new JsonArtifactStore({ path }),
    });
    await artifacts.create({ name: "Kept", type: "text/plain" });
    await writeFile(path, "{ not json");
    await expect(artifacts.list({})).rejects.toThrow();
    await writeFile(
      path,
      JSON.stringify({ artifacts: [], blobs: [], contents: [], version: 1 })
    );
    await expect(artifacts.list({})).rejects.toThrow(
      "Unrecognized artifact records file"
    );
  });

  it("captures query and lookup inputs before async deferral", async () => {
    const path = recordsPath();
    const jsonStore = new JsonArtifactStore({ path });
    const artifacts = new Artifacts({ store: jsonStore });
    const created = await artifacts.create({
      entries: { "a.txt": { bytes: "alpha" }, "b.txt": { bytes: "beta" } },
      metadata: { messageId: "m1", sessionId: "s1" },
      name: "Owned",
      type: "text/plain",
    });
    const contentId = created.content?.id;
    if (contentId === undefined) {
      throw new Error("Expected Content");
    }

    const blobQuery: { limit: number } = { limit: 1 };
    const pendingBlobs = jsonStore.listBlobsPage(blobQuery);
    blobQuery.limit = 2;
    expect((await pendingBlobs).items).toHaveLength(1);

    const states: ("ready" | "failed")[] = ["ready"];
    const contentQuery: {
      artifactId: typeof created.id;
      limit: number;
      state: ("ready" | "failed")[];
    } = {
      artifactId: created.id,
      limit: 1,
      state: states,
    };
    const pendingContents = jsonStore.listContentsPage(contentQuery);
    states[0] = "failed";
    contentQuery.limit = 0;
    expect((await pendingContents).items.map((row) => row.id)).toEqual([
      contentId,
    ]);

    const lookup = { messageId: "m1", sessionId: "s1" };
    const pendingLookup = jsonStore.getContentByLookup(created.id, lookup);
    lookup.messageId = "other";
    expect((await pendingLookup)?.id).toBe(contentId);

    await jsonStore.transaction(async (view) => {
      const viewBlobQuery: { limit: number } = { limit: 1 };
      const viewBlobs = view.listBlobsPage?.(viewBlobQuery);
      viewBlobQuery.limit = 2;
      expect((await viewBlobs)?.items).toHaveLength(1);

      const viewStates: ("ready" | "failed")[] = ["ready"];
      const viewContentQuery: {
        artifactId: typeof created.id;
        limit: number;
        state: ("ready" | "failed")[];
      } = {
        artifactId: created.id,
        limit: 1,
        state: viewStates,
      };
      const viewContents = view.listContentsPage?.(viewContentQuery);
      viewStates[0] = "failed";
      viewContentQuery.limit = 0;
      expect((await viewContents)?.items.map((row) => row.id)).toEqual([
        contentId,
      ]);

      const viewLookup = { messageId: "m1", sessionId: "s1" };
      const found = view.getContentByLookup?.(created.id, viewLookup);
      viewLookup.sessionId = "other";
      expect((await found)?.id).toBe(contentId);
    });
  });
});
