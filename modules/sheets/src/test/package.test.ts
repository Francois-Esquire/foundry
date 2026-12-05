import { readFile } from "node:fs/promises";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { importModulePackage, Modules } from "@foundry/modules";
import { expect, it } from "vitest";
import { SHEETS_PACKAGE_PATH } from "..";
import { WORKBOOK_MIME } from "../workbook/file";

it("imports as a strict release registering a workbook write editor and agentic capabilities", async () => {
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
  const byAlias = new Map(
    version.manifest.capabilities.map((cap) => [cap.alias, cap])
  );
  expect(byAlias.get("create")?.constraints).toEqual({
    maxBytes: 1_000_000,
    mimeTypes: [WORKBOOK_MIME, "text/markdown"],
  });
  expect(byAlias.get("files")).toMatchObject({
    capability: "works.artifacts.list",
    constraints: { types: [WORKBOOK_MIME, "text/markdown"] },
    required: false,
  });
  expect(byAlias.get("ai-stream")).toMatchObject({
    capability: "works.ai.stream",
    constraints: { maxTokensPerRequest: 32_768, maxTokensPerSession: 400_000 },
    required: false,
  });
  expect(byAlias.get("agent-run")).toMatchObject({
    capability: "works.agents.run",
    constraints: {
      allowedCapabilities: [],
      maxSteps: 8,
      maxTokensPerRequest: 32_768,
      maxTokensPerSession: 400_000,
    },
    required: false,
  });
  expect(byAlias.get("agent-stream")?.required).toBe(false);
  expect(byAlias.get("agent-cancel")?.required).toBe(false);
  expect(byAlias.get("theme")?.required).toBe(true);

  const content = await artifacts.getContent(version.contentId);
  expect(
    Object.entries(content?.tree ?? {})
      .filter(([, node]) => node.type === "file")
      .map(([path]) => path)
      .sort()
  ).toEqual([
    "outputs/agentic.css",
    "outputs/program.js",
    "outputs/sdk.js",
    "outputs/view.html",
    "outputs/view.js",
  ]);
});
