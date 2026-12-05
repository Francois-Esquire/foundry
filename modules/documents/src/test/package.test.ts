import { readFile } from "node:fs/promises";
import { Artifacts } from "@foundry/artifacts";
import { MemoryArtifactStore } from "@foundry/artifacts/store/memory";
import { importModulePackage, Modules } from "@foundry/modules";
import { expect, it } from "vitest";
import { DOCUMENTS_PACKAGE_PATH } from "../index";

it("imports as a strict release registering a Markdown write editor and agentic capabilities", async () => {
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
      format: "foundry.module-manifest/1",
      program: { entry: "outputs/program.js" },
      views: {
        editor: { path: "/", title: "Documents" },
        workflows: { path: "/workflows", title: "Workflows" },
      },
    },
    moduleId: "markdown-fixture",
    tag: "1.0.0",
  });

  const byAlias = new Map(
    version.manifest.capabilities.map((cap) => [cap.alias, cap])
  );
  expect(byAlias.get("ai-stream")).toMatchObject({
    capability: "works.ai.stream",
    constraints: { maxTokensPerRequest: 32_768, maxTokensPerSession: 400_000 },
    required: false,
    version: 1,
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
    version: 1,
  });
  expect(byAlias.get("agent-stream")).toMatchObject({
    capability: "works.agents.stream",
    required: true,
    version: 1,
  });
  expect(byAlias.get("agent-cancel")).toMatchObject({
    capability: "works.agents.cancel",
    required: true,
    version: 1,
  });
  expect(byAlias.get("theme")).toMatchObject({
    capability: "works.desktop.theme",
    required: true,
    version: 1,
  });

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
    "outputs/workflows.html",
    "outputs/workflows.js",
  ]);
});
