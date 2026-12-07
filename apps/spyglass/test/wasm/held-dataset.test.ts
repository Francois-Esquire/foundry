import { afterEach, describe, expect, it, vi } from "vitest";
import { loadWasmModule } from "../../src/host/engine";
import { SpyglassWasmWorkspace } from "../../src/wasm/runtime";
import {
  DatasetReplacedError,
  type DatasetTransport,
  datasetReader,
} from "../../src/web/data/dataset-reader";
import {
  loadHeldSpyglass,
  loadImports,
  loadLateReadings,
} from "../../src/web/layout/load-spyglass";
import { createBrowserScanner } from "../../src/web/scan/scan-client";
import { createInProcessScanWorker } from "../helpers/in-process-scan-worker";
import { fakeGitHub } from "../scan/helpers/github-fake";

const files = {
  "package.json": JSON.stringify({
    name: "held",
    private: true,
    workspaces: ["packages/*"],
  }),
  "packages/a/package.json": JSON.stringify({ name: "@held/a" }),
  "packages/a/src/index.ts": "export const a = 1;\n",
  "packages/b/package.json": JSON.stringify({ name: "@held/b" }),
  "packages/b/src/index.ts":
    'import { a } from "@held/a";\nexport const b = a;\n',
};

function createWasmTransport(
  workspace: SpyglassWasmWorkspace
): DatasetTransport {
  return async (path) => {
    const raw = workspace.readFile(path);
    return raw === undefined ? undefined : (JSON.parse(raw) as unknown);
  };
}

function scanHeld(analyzedAt: string) {
  const workspace = SpyglassWasmWorkspace.fromModule(loadWasmModule());
  workspace.loadSourceTree({
    files,
    gitUnavailableReason: "not-git-repository",
    options: {
      analyzedAt,
      includeInternals: true,
      includeModuleEdges: true,
    },
    root: "/github/octo/held",
  });
  workspace.analyze();
  const transport = createWasmTransport(workspace);
  return { reader: () => datasetReader(transport), transport };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a held WASM dataset in the viewer", () => {
  it("lays out and reads every later reading through its own transport", async () => {
    const fetch = vi.fn(() => {
      throw new Error("a held dataset must not be fetched");
    });
    vi.stubGlobal("fetch", fetch);

    const dataset = scanHeld("2026-11-09T00:00:00.000Z");
    const data = await loadHeldSpyglass(dataset.transport);
    expect(data.territories.map((territory) => territory.id).sort()).toEqual([
      "@held/a",
      "@held/b",
    ]);
    const [frame] = data.frames;
    expect(frame?.dataset.transport).toBe(dataset.transport);
    expect(frame?.dataset.generatedAt).toBe(
      (await dataset.reader().manifest()).generatedAt
    );
    await loadLateReadings(data);
    expect(await loadImports(data)).toContainEqual({
      source: "packages/b/src/index.ts",
      target: "packages/a/src/index.ts",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses reads on a prior scanner transport after replacement or reset", async () => {
    const commitA = "1111111111111111111111111111111111111111";
    const commitB = "2222222222222222222222222222222222222222";
    const github = fakeGitHub({
      "octo/first": {
        commits: {
          [commitA]: {
            "package.json": JSON.stringify({
              name: "first",
              private: true,
              workspaces: ["packages/*"],
            }),
            "packages/one/package.json": JSON.stringify({ name: "@first/one" }),
            "packages/one/src/index.ts": "export const one = 1;\n",
          },
        },
        defaultBranch: "main",
        refs: { main: commitA },
      },
      "octo/second": {
        commits: {
          [commitB]: {
            "package.json": JSON.stringify({
              name: "second",
              private: true,
              workspaces: ["packages/*"],
            }),
            "packages/two/package.json": JSON.stringify({
              name: "@second/two",
            }),
            "packages/two/src/index.ts": "export const two = 2;\n",
          },
        },
        defaultBranch: "main",
        refs: { main: commitB },
      },
    });

    const scanner = createBrowserScanner({
      fetch: github.fetch,
      spawnWorker: createInProcessScanWorker,
    });
    const first = await scanner.scanGitHubRepository({
      now: new Date("2026-11-09T00:00:00.000Z"),
      url: "https://github.com/octo/first",
    });
    const firstManifest = await first.dataset.transport("manifest.json");
    expect(firstManifest).toBeDefined();

    const second = await scanner.scanGitHubRepository({
      now: new Date("2026-11-09T00:00:00.000Z"),
      url: "https://github.com/octo/second",
    });
    await expect(first.dataset.transport("workspace.json")).rejects.toThrow(
      DatasetReplacedError
    );
    expect(await second.dataset.transport("workspace.json")).toBeDefined();

    scanner.reset();
    await expect(second.dataset.transport("workspace.json")).rejects.toThrow(
      DatasetReplacedError
    );
  });
});
