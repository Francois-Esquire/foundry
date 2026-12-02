import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { MODULE_MIME } from "@foundry/modules";
import { createRouterClient } from "@orpc/server";
import { afterEach, describe, expect, it } from "vitest";
import { router } from "~/main/api";
import { WorksArtifacts } from "~/main/artifacts/service";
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

        // Seed a hidden Module package artifact directly into the substrate to
        // ensure system types never leak into user Artifact listings or reads.
        const hiddenModule = await works.testing.artifacts.create({
          entries: { "manifest.json": { bytes: "{}" } },
          name: "Hidden Module Package",
          type: MODULE_MIME,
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
          "list returns user artifacts and excludes MODULE_MIME"
        ).toEqual([markdown.id, workbook.id]);
        expect(all.total, "exact total excludes system type").toBe(2);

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
          (await client.artifacts.list({ includeArchived: true })).items.map(
            (item) => item.id
          ),
          "archived visible when requested"
        ).toEqual([markdown.id, workbook.id]);

        const restored = await client.artifacts.unarchive({ id: workbook.id });
        expect(restored.status, "restored status").not.toBe("archived");

        await client.artifacts.delete({ id: workbook.id });
        await expect(
          client.artifacts.get({ id: workbook.id }),
          "deleted artifact returns NOT_FOUND"
        ).rejects.toMatchObject({ code: "NOT_FOUND" });

        await expect(
          client.artifacts.get({ id: hiddenModule.id }),
          "MODULE_MIME hidden from direct get"
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
          client.artifacts.create({
            mime: MODULE_MIME,
            name: "Disallowed",
          }),
          "cannot create MODULE_MIME through user artifacts API"
        ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      } finally {
        await works.close();
      }
    },
    COMPOSED_WORKS_TIMEOUT_MS
  );

  it("streams live changes, validates safe thumbnails, and guards text previews over portable MemoryArtifactStore", async () => {
    const substrate = new Artifacts({ store: new MemoryArtifactStore() });
    const service = new WorksArtifacts(substrate);
    const vault = await openFakeVault();
    const client = fakeClient(vault, undefined, { artifacts: service });

    // PNG thumbnail vs unsafe SVG thumbnail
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
    await expect(
      client.artifacts.readText({ id: withSvg.id }),
      "binary file refused for text preview"
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Live watch stream
    const controller = new AbortController();
    const stream = await client.artifacts.watch(
      { includeArchived: false },
      { signal: controller.signal }
    );
    const first = await stream.next();
    expect(first.done, "snapshot delivered").toBe(false);
    expect(first.value?.type, "first event is snapshot").toBe("snapshot");

    const added = await client.artifacts.create({
      mime: "text/plain",
      name: "Live Note",
      text: "hello live",
    });
    const next = await stream.next();
    expect(next.value, "changed event delivered").toMatchObject({
      id: added.id,
      type: "changed",
    });
    if (next.value?.type === "changed") {
      expect(next.value.item?.name, "changed item payload").toBe("Live Note");
    }

    await client.artifacts.archive({ id: added.id });
    const archivedEvent = await stream.next();
    expect(
      archivedEvent.value,
      "archived item hidden from active watch"
    ).toEqual({
      id: added.id,
      item: null,
      type: "changed",
    });
    controller.abort();
  });
});
