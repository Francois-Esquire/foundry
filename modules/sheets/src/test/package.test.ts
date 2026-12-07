import { readFile } from "node:fs/promises";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { importModulePackage, Modules } from "@foundry/modules";
import { expect, it } from "vitest";
import { SHEETS_PACKAGE_PATH } from "..";
import { WORKBOOK_MIME } from "../workbook/file";

it("imports as a strict release registering a workbook write editor with its program entry", async () => {
  const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
  const version = await importModulePackage({
    artifacts,
    encoded: await readFile(SHEETS_PACKAGE_PATH, "utf8"),
    modules: new Modules(),
  });
  expect(version).toMatchObject({
    manifest: {
      editors: [{ mimeTypes: [WORKBOOK_MIME], mode: "write", view: "editor" }],
    },
    moduleId: "sheets",
  });

  const content = await artifacts.getContent(version.contentId);
  expect(content?.tree[version.manifest.program.entry]?.type).toBe("file");
});
