import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SpyglassWasmWorkspace } from "../../src/wasm/runtime";
import { datasetReader } from "../../src/web/data/dataset-reader";
import {
  DATASET_SCHEMA_VERSION,
  LENS_IDS,
  LENS_SCHEMA_VERSIONS,
} from "../../src/web/data/wire-types";

const WASM_FILE = resolve(
  import.meta.dirname,
  "../../dist/wasm/spyglass_wasm.wasm"
);

let cachedModule: WebAssembly.Module | undefined;

function loadWasmModule(): WebAssembly.Module {
  if (cachedModule !== undefined) {
    return cachedModule;
  }
  if (!existsSync(WASM_FILE)) {
    throw new Error(
      `Missing compiled WASM binary at ${WASM_FILE}. Run \`bun run --cwd apps/spyglass build:wasm\` first.`
    );
  }
  cachedModule = new WebAssembly.Module(readFileSync(WASM_FILE));
  return cachedModule;
}

describe("spyglass-wasm universal runtime", () => {
  it("runs full analysis, progress callbacks, dependency inventory, and lazy file reads", async () => {
    const workspace = SpyglassWasmWorkspace.fromModule(loadWasmModule());
    const version = workspace.engineVersion();
    expect(version.datasetSchema).toBe(DATASET_SCHEMA_VERSION);
    expect(version.analysisPolicy).toBeGreaterThan(0);

    workspace.loadSourceTree({
      files: {
        "bun.lock": JSON.stringify({
          lockfileVersion: 1,
          packages: {
            "@acme/app": ["@acme/app@workspace:packages/app"],
            "@acme/core": ["@acme/core@workspace:packages/core"],
            zod: ["zod@4.0.0", "", {}],
          },
          workspaces: {
            "": { name: "acme" },
            "packages/app": {
              dependencies: { "@acme/core": "workspace:*", zod: "^4.0.0" },
              name: "@acme/app",
            },
            "packages/core": { name: "@acme/core" },
          },
        }),
        "package.json": JSON.stringify({
          name: "acme",
          private: true,
          workspaces: ["packages/*"],
        }),
        "packages/app/package.json": JSON.stringify({
          dependencies: { "@acme/core": "workspace:*", zod: "^4.0.0" },
          exports: { ".": "./src/index.ts" },
          name: "@acme/app",
          private: true,
        }),
        "packages/app/src/index.ts":
          'import { greet } from "@acme/core";\nimport { z } from "zod";\nexport const run = (name: string) => z.string().parse(greet(name));\n',
        "packages/core/package.json": JSON.stringify({
          exports: { ".": "./src/index.ts" },
          name: "@acme/core",
          private: true,
        }),
        "packages/core/src/index.ts":
          'export const greet = (name: string) => "hi " + name;\n',
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: false,
            target: "ES2022",
          },
        }),
      },
      gitUnavailableReason: "not-collected",
      options: {
        analyzedAt: "2027-01-01T00:00:00.000Z",
      },
      root: "/acme",
    });

    const phases: string[] = [];
    const summary = workspace.analyze((phase, detail) => {
      phases.push(detail === undefined ? phase : `${phase}:${detail}`);
    });

    expect(summary.packages).toEqual(["@acme/app", "@acme/core"]);
    expect(summary.modules).toBeGreaterThanOrEqual(2);
    expect(summary.checkOutcome).toBe("clean");
    expect(phases).toContain("discover");
    expect(phases).toContain("prepare");
    expect(phases).toContain("analyze:@acme/core");
    expect(phases).toContain("derive");
    expect(phases).toContain("assemble");

    const manifest = JSON.parse(workspace.manifestJson()) as {
      files: { dependencyInventory?: string; visualization?: string };
      schemaVersion: number;
    };
    expect(manifest.schemaVersion).toBe(5);
    expect(manifest.files.dependencyInventory).toBe(
      "dependencies/inventory.json"
    );
    expect(manifest.files.visualization).toBeUndefined();

    const listed = workspace.listFiles();
    expect(listed).toContain("manifest.json");
    expect(listed).toContain("dependencies/inventory.json");
    expect(listed).toContain("internals/@acme__core.json");

    const inventoryRaw = workspace.readFile("dependencies/inventory.json");
    expect(inventoryRaw).toBeDefined();
    const inventory = JSON.parse(inventoryRaw ?? "{}") as {
      graph?: {
        edges: {
          name: string;
          resolution: string;
          source: string;
          usage?: { runtimeFiles: string[] };
        }[];
        resolution: { status: string };
      };
    };
    expect(inventory.graph?.resolution.status).toBe("complete");
    expect(
      inventory.graph?.edges.find(
        (edge) => edge.source === "@acme/app" && edge.name === "zod"
      )
    ).toMatchObject({
      resolution: "resolved",
      usage: { runtimeFiles: ["packages/app/src/index.ts"] },
    });

    expect(workspace.readFile("missing/file.json")).toBeUndefined();

    const reader = datasetReader(async (path) => {
      const raw = workspace.readFile(path);
      return raw === undefined ? undefined : (JSON.parse(raw) as unknown);
    });
    const parsedManifest = await reader.manifest();
    expect(parsedManifest.schemaVersion).toBe(DATASET_SCHEMA_VERSION);
    expect(Object.keys(parsedManifest.lenses).sort()).toEqual(
      [...LENS_IDS].sort()
    );
    for (const id of LENS_IDS) {
      expect(parsedManifest.lenses[id]?.schemaVersion).toBe(
        LENS_SCHEMA_VERSIONS[id]
      );
      expect(await reader.lens(id)).toBeDefined();
    }
    expect(await reader.dependencyInventory()).toBeDefined();
    expect((await reader.internals("@acme/core")).topology.package.id).toBe(
      "@acme/core"
    );
    expect(
      (await reader.packageReport("@acme/core")).summary.totalSymbols
    ).toBeGreaterThan(0);
    expect((await reader.workspaceReport()).workspace.packageCount).toBe(2);
  });

  it("supports async instantiation, suffix-colliding package names, and safe progress callbacks", async () => {
    const workspace = await SpyglassWasmWorkspace.fromBytesAsync(
      readFileSync(WASM_FILE)
    );
    const sourceTree = {
      files: {
        "package.json": JSON.stringify({
          name: "edge-cases",
          private: true,
          workspaces: ["packages/*"],
        }),
        "packages/core/package.json": JSON.stringify({
          exports: { ".": "./src/index.ts" },
          name: "core.projection",
          private: true,
        }),
        "packages/core/src/index.ts": "export const value = 1;\n",
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: false,
            target: "ES2022",
          },
        }),
      },
      gitUnavailableReason: "not-collected" as const,
      options: { analyzedAt: "2027-01-01T00:00:00.000Z" },
      root: "/edge-cases",
    };

    workspace.loadSourceTree(sourceTree);
    expect(() =>
      workspace.analyze(() => {
        throw new Error("callback boom");
      })
    ).toThrow("callback boom");
    expect(workspace.engineVersion().datasetSchema).toBe(5);

    workspace.loadSourceTree(sourceTree);
    expect(() =>
      workspace.analyze(() => {
        workspace.engineVersion();
      })
    ).toThrow("reentrantly");
    expect(workspace.engineVersion().datasetSchema).toBe(5);

    const summary = workspace.analyze();
    expect(summary.packages).toEqual(["core.projection"]);
    expect(workspace.listFiles()).toContain("packages/core.projection.json");
    expect(workspace.readFile("packages/core.projection.json")).toBeDefined();
    expect(
      workspace.readFile("packages/core.projection.projection.json")
    ).toBeDefined();
  });
});
