import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Artifacts, InvalidArtifactInputError } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import {
  artifactBlobChunks,
  artifactBlobs,
  artifactContentBlobs,
  artifactContents,
  artifacts as artifactsTable,
} from "@foundry/artifacts/store/tables";
import { Events, type Observation, observe, subscribe } from "@foundry/events";
import { SqliteEventStore } from "@foundry/events/store/sqlite";
import { eventTables } from "@foundry/events/store/tables";
import { createTables } from "@foundry/lib/testing";
import { createRouterClient } from "@orpc/server";
import { sql } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { router } from "~/main/api";
import { WorksArtifacts } from "~/main/artifacts/service";
import { openWorksArtifacts } from "~/main/artifacts/store";
import { openWorksAuthorization } from "~/main/authorization";
import { fakeClient, openFakeVault } from "../helpers/fake-api";
import { COMPOSED_WORKS_TIMEOUT_MS, composeTestWorks } from "../helpers/works";

const PNG_DATA_URL_PATTERN = /^data:image\/png;base64,/;

const directories: string[] = [];

async function tempDirectory() {
  const dir = await mkdtemp(path.join(tmpdir(), "works-artifacts-"));
  directories.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => rm(dir, { force: true, recursive: true }))
  );
});

it("recovers artifact work after reopening Works without replaying live changes", async () => {
  const dir = await tempDirectory();
  const file = path.join(dir, "works.sqlite");
  const scope = "works-artifacts";
  const blobDirectory = path.join(dir, "blobs");
  const seen: string[] = [];
  const live: string[] = [];
  const open = async (
    database: Awaited<ReturnType<typeof openWorksAuthorization>>["database"]
  ) => {
    let observer: Observation | undefined;
    let off: (() => void) | undefined;
    const events = new Events({
      store: new SqliteEventStore({ database, scope }),
    });
    const artifacts = await openWorksArtifacts({
      blobDirectory,
      database,
      events,
      onOpen: async (source) => {
        off = subscribe(source, (event) => {
          live.push(event.id);
        });
        observer = await observe(
          source,
          (event) => {
            seen.push(event.data.artifactId);
          },
          { name: "preview", types: ["artifact.created"] }
        );
      },
      scope,
    });
    return {
      artifacts,
      close: async () => {
        off?.();
        await observer?.close();
      },
    };
  };
  const first = await openWorksAuthorization(file);
  let id: string;
  try {
    await createTables(first.database, eventTables);
    const host = await open(first.database);
    await host.close();
    const artifact = await host.artifacts.create({
      name: "Release",
      type: "text/plain",
    });
    ({ id } = artifact);
  } finally {
    first.close();
  }
  const second = await openWorksAuthorization(file);
  try {
    const host = await open(second.database);
    try {
      await vi.waitFor(() => expect(seen).toEqual([id]));
      expect(live).toEqual([]);
    } finally {
      await host.close();
    }
  } finally {
    second.close();
  }
});

describe("Works artifacts management", () => {
  it(
    "manages the full artifact lifecycle over real SQLite persistence and composeWorks",
    async () => {
      const dir = await tempDirectory();
      const { works } = await composeTestWorks(dir);
      try {
        const vault = await openFakeVault();
        const client = createRouterClient(router, {
          context: { ...works.rpc, vault },
        });

        const markdown = await client.artifacts.create({
          description: "Q4 roadmap notes",
          mime: "text/markdown",
          name: "Roadmap",
          text: "# Q4 Roadmap\n\nShip cloud-ready artifacts.\n",
        });
        expect(markdown.name, "created name").toBe("Roadmap");
        expect(markdown.description, "created description").toBe(
          "Q4 roadmap notes"
        );
        expect(markdown.files, "created file manifest").toHaveLength(1);
        expect(markdown.files[0]?.path, "default markdown filename").toBe(
          "roadmap.md"
        );
        expect(markdown.versions, "initial version recorded").toHaveLength(1);

        const workbook = await client.artifacts.create({
          mime: "application/vnd.foundry.workbook+json",
          name: "Budget",
          text: '{"sheets":[]}',
        });

        const all = await client.artifacts.list();
        expect(
          all.items.map((item) => item.id),
          "list returns active artifacts"
        ).toEqual([markdown.id, workbook.id]);
        expect(all.total, "exact total").toBe(2);

        const filtered = await client.artifacts.list({
          query: "road",
          type: "text/markdown",
        });
        expect(
          filtered.items.map((item) => item.id),
          "query + type filter"
        ).toEqual([markdown.id]);

        const preview = await client.artifacts.readText({ id: markdown.id });
        expect(preview.text, "lazy text preview").toContain(
          "Ship cloud-ready artifacts."
        );
        expect(preview.path, "default root path resolved").toBe("roadmap.md");

        const updated = await client.artifacts.update({
          description: "Updated summary",
          id: markdown.id,
          name: "Q4 Roadmap",
        });
        expect(
          [updated.name, updated.description],
          "renamed and described"
        ).toEqual(["Q4 Roadmap", "Updated summary"]);

        const cleared = await client.artifacts.update({
          description: null,
          id: markdown.id,
        });
        expect(cleared.description, "description cleared").toBeNull();

        const archived = await client.artifacts.archive({ id: workbook.id });
        expect(archived.status, "archived status").toBe("archived");
        expect(
          (await client.artifacts.list()).items.map((item) => item.id),
          "archived hidden from active list"
        ).toEqual([markdown.id]);
        expect(
          (await client.artifacts.list({ status: "archived" })).items.map(
            (item) => item.id
          ),
          "archived-only status filter"
        ).toEqual([workbook.id]);

        const restored = await client.artifacts.unarchive({ id: workbook.id });
        expect(restored.status, "restored status").not.toBe("archived");

        await client.artifacts.delete({ id: workbook.id });
        await expect(
          client.artifacts.get({ id: workbook.id }),
          "deleted artifact returns NOT_FOUND"
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      } finally {
        await works.close();
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );

  it("matches @foundry/artifacts SQLite schema and recovers orphaned blobs on open", async () => {
    const dir = await tempDirectory();
    const blobDirectory = path.join(dir, "blobs");
    const authority = await openWorksAuthorization(
      path.join(dir, "works.sqlite")
    );
    try {
      await openWorksArtifacts({
        blobDirectory,
        database: authority.database,
      });

      const expectedTables = [
        artifactsTable,
        artifactContents,
        artifactBlobs,
        artifactContentBlobs,
        artifactBlobChunks,
      ];
      for (const table of expectedTables) {
        const config = getTableConfig(table);
        const rows = await authority.database.all<{ name: string }>(
          sql.raw(`PRAGMA table_info("${config.name}")`)
        );
        const actualColumns = rows.map((row) => row.name).sort();
        const expectedColumns = config.columns
          .map((column) => column.name)
          .sort();
        expect(actualColumns, `columns for ${config.name}`).toEqual(
          expectedColumns
        );
      }

      const staleOrphanName = "00000000-0000-4000-8000-000000000001";
      const freshOrphanName = "00000000-0000-4000-8000-000000000002";
      const staleOrphan = path.join(blobDirectory, staleOrphanName);
      const freshOrphan = path.join(blobDirectory, freshOrphanName);
      await writeFile(staleOrphan, "stale");
      await writeFile(freshOrphan, "fresh");
      const staleTime = new Date(Date.now() - 120_000);
      await utimes(staleOrphan, staleTime, staleTime);
      await openWorksArtifacts({
        blobDirectory,
        database: authority.database,
      });
      const remaining = await readdir(blobDirectory);
      expect(
        remaining,
        "stale orphan blob pruned by startup recover"
      ).not.toContain(staleOrphanName);
      expect(
        remaining,
        "fresh orphan blob preserved within startup grace window"
      ).toContain(freshOrphanName);
    } finally {
      authority.close();
    }
  });

  it("bounds streaming reads, coalesces watch events, and keeps transactional updates race-safe", async () => {
    const substrate = new Artifacts({ store: new MemoryArtifactStore() });
    const service = new WorksArtifacts(substrate);
    const vault = await openFakeVault();
    const client = fakeClient(vault, undefined, { artifacts: service });

    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);
    const withPng = await substrate.create({
      entries: {
        "doc.md": { bytes: "Hello", mime: "text/markdown" },
        "thumb.png": { bytes: pngBytes, mime: "image/png" },
      },
      metadata: { entry: "doc.md", thumbnail: "thumb.png" },
      name: "Illustrated",
      type: "text/markdown",
    });
    const withOversizedThumb = await substrate.create({
      entries: {
        "thumb.png": {
          bytes: new Uint8Array(2 * 1024 * 1024 + 16),
          mime: "image/png",
        },
      },
      metadata: { thumbnail: "thumb.png" },
      name: "Huge Thumb",
      type: "text/markdown",
    });
    const withOversizedText = await substrate.create({
      entries: {
        "big.txt": { bytes: "x".repeat(512 * 1024 + 16), mime: "text/plain" },
      },
      metadata: { entry: "big.txt" },
      name: "Big Text",
      type: "text/plain",
    });
    const withSvg = await substrate.create({
      entries: {
        "bin.dat": {
          bytes: new Uint8Array([0, 1, 2, 3]),
          mime: "application/octet-stream",
        },
        "thumb.svg": { bytes: "<svg></svg>", mime: "image/svg+xml" },
      },
      metadata: { entry: "bin.dat", thumbnail: "thumb.svg" },
      name: "Binary",
      type: "application/octet-stream",
    });

    const pngThumb = await client.artifacts.thumbnail({ id: withPng.id });
    expect(pngThumb?.mime, "safe raster thumbnail served").toBe("image/png");
    expect(pngThumb?.dataUrl, "base64 data url").toMatch(PNG_DATA_URL_PATTERN);
    expect(
      await client.artifacts.thumbnail({ id: withSvg.id }),
      "SVG thumbnail blocked"
    ).toBeNull();
    expect(
      await client.artifacts.thumbnail({ id: withOversizedThumb.id }),
      "oversized thumbnail rejected"
    ).toBeNull();
    await expect(
      client.artifacts.readText({ id: withOversizedText.id }),
      "oversized text preview rejected"
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      client.artifacts.readText({ id: withSvg.id }),
      "binary file refused for text preview"
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    const renamed = await client.artifacts.create({
      mime: "text/plain",
      name: "Original",
    });
    await substrate.rename(renamed.id as never, "Concurrent");
    const restoredName = await client.artifacts.update({
      description: "updated",
      id: renamed.id,
      name: "Original",
    });
    expect(
      [restoredName.name, restoredName.description],
      "explicit rename applies inside transaction even when matching initial name"
    ).toEqual(["Original", "updated"]);

    const controller = new AbortController();
    const stream = await client.artifacts.watch(undefined, {
      signal: controller.signal,
    });
    const ready = await stream.next();
    expect(ready.value, "first watch event is ready").toEqual({
      type: "ready",
    });

    const first = await client.artifacts.create({
      mime: "text/plain",
      name: "Coalesced One",
    });
    const second = await client.artifacts.create({
      mime: "text/plain",
      name: "Coalesced Two",
    });
    const coalesced = await stream.next();
    expect(coalesced.value, "burst changes coalesced into one event").toEqual({
      ids: [first.id, second.id],
      type: "changed",
    });

    for (let index = 0; index < 205; index += 1) {
      await substrate.create({
        name: `Burst ${String(index)}`,
        type: "text/plain",
      });
    }
    const overflow = await stream.next();
    expect(overflow.value, "large paused burst collapses to resync").toEqual({
      type: "resync",
    });

    controller.abort();
    const closed = await stream.next();
    expect(closed.done, "aborted stream terminates cleanly").toBe(true);
  });

  it("confines file-backed Artifact entries to allowedFileRoots and denies arbitrary host paths and symlink escapes", async () => {
    const dir = await tempDirectory();
    const allowedRoot = path.join(dir, "workspace");
    const outsideDir = path.join(dir, "outside");
    await mkdir(allowedRoot, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    const insideFile = path.join(allowedRoot, "allowed.md");
    const outsideFile = path.join(outsideDir, "secret.txt");
    const escapingLink = path.join(allowedRoot, "escape.md");
    await writeFile(insideFile, "# Inside workspace\n");
    await writeFile(outsideFile, "outside secret");
    await symlink(outsideFile, escapingLink);

    const authority = await openWorksAuthorization(
      path.join(dir, "confinement.sqlite")
    );
    try {
      const confined = await openWorksArtifacts({
        allowedFileRoots: [allowedRoot],
        blobDirectory: path.join(dir, "blobs"),
        database: authority.database,
      });

      const created = await confined.create({
        entries: {
          "allowed.md": { file: insideFile, mime: "text/markdown" },
        },
        name: "Confined Doc",
        type: "text/markdown",
      });
      const readInside = await confined.readFile(
        created.contentId as never,
        "allowed.md"
      );
      expect(
        new TextDecoder().decode(readInside?.blob),
        "file inside allowedFileRoots reads back"
      ).toBe("# Inside workspace\n");

      const ranged = await confined.readFileRange(
        created.contentId as never,
        "allowed.md",
        { end: 8, start: 2 }
      );
      const rangedChunks: Uint8Array[] = [];
      for await (const chunk of ranged?.body ?? []) {
        rangedChunks.push(chunk);
      }
      expect(
        new TextDecoder().decode(Buffer.concat(rangedChunks)),
        "ranged read inside allowedFileRoots reads back"
      ).toBe("Inside");

      await rm(insideFile);
      await symlink(outsideFile, insideFile);
      await expect(
        confined.readFile(created.contentId as never, "allowed.md"),
        "blocks read when previously allowed file is swapped for an escaping symlink"
      ).rejects.toBeInstanceOf(InvalidArtifactInputError);
      await rm(insideFile);
      await writeFile(insideFile, "# Inside workspace\n");

      for (const forbidden of [
        "/etc/passwd",
        outsideFile,
        path.join(allowedRoot, "..", "outside", "secret.txt"),
        escapingLink,
      ]) {
        await expect(
          confined.create({
            entries: {
              "leak.txt": {
                bytes: 14,
                digest: "0".repeat(64),
                file: forbidden,
              },
            },
            name: "Leak",
            type: "text/plain",
          }),
          `rejects write targeting ${forbidden}`
        ).rejects.toBeInstanceOf(InvalidArtifactInputError);
      }

      const defaultDenied = await openWorksArtifacts({
        blobDirectory: path.join(dir, "blobs-default"),
        database: authority.database,
        scope: "works-default-denied",
      });
      await expect(
        defaultDenied.create({
          entries: {
            "allowed.md": { file: insideFile, mime: "text/markdown" },
          },
          name: "Denied By Default",
          type: "text/markdown",
        }),
        "denies file-backed entries when allowedFileRoots is omitted"
      ).rejects.toBeInstanceOf(InvalidArtifactInputError);
    } finally {
      authority.close();
    }
  });
});
