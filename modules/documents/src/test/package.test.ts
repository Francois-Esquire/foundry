import { readFile } from "node:fs/promises";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { importModulePackage, Modules } from "@foundry/modules";
import { expect, it } from "vitest";
import { DOCUMENTS_PACKAGE_PATH } from "../index";

it("imports as a strict release registering a Markdown write editor with its program entry", async () => {
  const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
  const version = await importModulePackage({
    artifacts,
    encoded: await readFile(DOCUMENTS_PACKAGE_PATH, "utf8"),
    modules: new Modules(),
  });
  expect(version).toMatchObject({
    manifest: {
      editors: [
        { mimeTypes: ["text/markdown"], mode: "write", view: "editor" },
      ],
    },
    moduleId: "markdown-fixture",
  });

  const content = await artifacts.getContent(version.contentId);
  expect(content?.tree[version.manifest.program.entry]?.type).toBe("file");
});
