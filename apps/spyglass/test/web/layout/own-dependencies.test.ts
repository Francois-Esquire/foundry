import { describe, expect, it } from "vitest";
import { datasetReader } from "../../../src/web/data/dataset-reader";
import { visualizationPolicyVersion } from "../../../src/web/data/visualization-types";
import {
  DATASET_SCHEMA_VERSION,
  type DependencyInventory,
} from "../../../src/web/data/wire-types";
import { ownDependencies } from "../../../src/web/layout/islands-layout/own-dependencies";

const makeInventory = (): DependencyInventory => ({
  graph: {
    edges: [
      {
        kind: "dependencies",
        name: "shared",
        range: "^1.0.0",
        resolution: "resolved",
        source: "@acme/a",
        target: "lock:shared",
        usage: {
          importingFiles: ["a/src/index.ts"],
          runtimeFiles: ["a/src/index.ts"],
          typeOnlyFiles: [],
        },
      },
      {
        kind: "dependencies",
        name: "shared",
        range: "^1.0.0",
        resolution: "resolved",
        source: "@acme/b",
        target: "lock:shared",
        usage: {
          importingFiles: ["b/src/index.ts"],
          runtimeFiles: ["b/src/index.ts"],
          typeOnlyFiles: [],
        },
      },
      {
        kind: "dependencies",
        name: "sole-runtime",
        range: "^2.0.0",
        resolution: "resolved",
        source: "@acme/a",
        target: "lock:sole-runtime",
        usage: {
          importingFiles: ["a/src/index.ts"],
          runtimeFiles: ["a/src/index.ts"],
          typeOnlyFiles: [],
        },
      },
      {
        kind: "dependencies",
        name: "sole-types",
        range: "^1.0.0",
        resolution: "resolved",
        source: "@acme/b",
        target: "lock:sole-types",
        usage: {
          importingFiles: ["b/src/types.ts"],
          runtimeFiles: [],
          typeOnlyFiles: ["b/src/types.ts"],
        },
      },
    ],
    nodes: [
      { id: "@acme/a", kind: "workspace", name: "@acme/a" },
      { id: "@acme/b", kind: "workspace", name: "@acme/b" },
      { id: "lock:shared", kind: "external", name: "shared", version: "1.0.0" },
      {
        id: "lock:sole-runtime",
        kind: "external",
        name: "sole-runtime",
        version: "2.0.0",
      },
      {
        id: "lock:sole-types",
        kind: "external",
        name: "sole-types",
        version: "1.0.0",
      },
    ],
    resolution: { issues: [], source: "bun.lock", status: "complete" },
    schemaVersion: 1,
  },
  packages: [
    {
      analysis: "available",
      declaredDependencies: {
        dependencies: { shared: "^1.0.0", "sole-runtime": "^2.0.0" },
      },
      id: "@acme/a",
      name: "@acme/a",
      path: "packages/a",
      role: "workspace",
    },
    {
      analysis: "available",
      declaredDependencies: {
        dependencies: { shared: "^1.0.0", "sole-types": "^1.0.0" },
      },
      id: "@acme/b",
      name: "@acme/b",
      path: "packages/b",
      role: "workspace",
    },
  ],
  schemaVersion: 1,
  skipped: [],
});

describe("ownDependencies and datasetReader validators", () => {
  it("reports only single-territory external dependencies with runtime vs type-only reliance", () => {
    const owned = ownDependencies(makeInventory(), ["@acme/a", "@acme/b"]);
    expect(owned.map((entry) => entry.name)).toEqual([
      "sole-runtime",
      "sole-types",
    ]);
    const runtime = owned.find((entry) => entry.name === "sole-runtime");
    const typesOnly = owned.find((entry) => entry.name === "sole-types");
    expect(runtime?.territoryId).toBe("@acme/a");
    expect(typesOnly?.territoryId).toBe("@acme/b");
    expect(runtime?.reliance ?? 0).toBeGreaterThan(typesOnly?.reliance ?? 1);
  });

  it("rejects malformed internals, dependency inventory, and stale prepared visualizations", async () => {
    const manifest = {
      files: {
        dependencyInventory: "dependencies/inventory.json",
        moduleIndex: "modules/index.json",
        projections: { dependencyGraph: "projections/dependency-graph.json" },
        visualization: "visualization.json",
        workspace: "workspace.json",
      },
      generatedAt: "2027-01-01T00:00:00.000Z",
      lenses: {},
      packages: [
        {
          id: "@acme/a",
          internals: "internals/a.json",
          path: "packages/a",
          report: "packages/a.json",
          status: "complete",
        },
      ],
      schemaVersion: DATASET_SCHEMA_VERSION,
    };

    const reader = datasetReader(async (path) => {
      if (path === "manifest.json") {
        return manifest;
      }
      if (path === "internals/a.json") {
        return { topology: { package: { id: "@acme/a" } } };
      }
      if (path === "dependencies/inventory.json") {
        return { packages: [], schemaVersion: 99, skipped: [] };
      }
      if (path === "visualization.json") {
        return {
          foundations: [],
          groups: [],
          height: 100,
          inputKey: "k",
          internalFoundations: [],
          islands: [],
          policyVersion: visualizationPolicyVersion + 1,
          schemaVersion: 1,
          settings: { foundationInfluence: 1, islandClearance: 45 },
          width: 100,
        };
      }
    });

    await expect(reader.internals("@acme/a")).rejects.toThrow("incomplete");
    await expect(reader.dependencyInventory()).rejects.toThrow(
      "dependency inventory"
    );
    expect(await reader.visualization()).toBeUndefined();
  });
});
