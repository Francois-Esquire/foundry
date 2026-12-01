import { readFile } from "node:fs/promises";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { importModulePackage, Modules } from "@foundry/modules";
import { expect, it } from "vitest";
import { SHEETS_PACKAGE_PATH } from "..";
import { WORKBOOK_MIME } from "../workbook/file";

it("imports as a strict release registering a workbook write editor", async () => {
  const artifacts = new Artifacts({ store: new MemoryArtifactStore() });
  const version = await importModulePackage({
    artifacts,
    encoded: await readFile(SHEETS_PACKAGE_PATH, "utf8"),
    modules: new Modules(),
  });
  expect(version).toMatchObject({
    manifest: {
      editors: [{ mimeTypes: [WORKBOOK_MIME], mode: "write", view: "editor" }],
      format: "foundry.module-manifest/1",
      program: { entry: "outputs/program.js" },
    },
    moduleId: "sheets",
    tag: "1.0.0",
  });
  const create = version.manifest.capabilities.find(
    ({ alias }) => alias === "create"
  );
  expect(create?.constraints).toEqual({
    maxBytes: 1_000_000,
    mimeTypes: [WORKBOOK_MIME],
  });
  const content = await artifacts.getContent(version.contentId);
  expect(
    Object.entries(content?.tree ?? {})
      .filter(([, node]) => node.type === "file")
      .map(([path]) => path)
      .sort()
  ).toEqual([
    "outputs/program.js",
    "outputs/sdk.js",
    "outputs/view.html",
    "outputs/view.js",
  ]);
});
