import { afterEach, describe, expect, it, vi } from "vitest";
import {
  footprint,
  labelPriority,
  latitude,
  territoryLabelSize,
} from "../../src/web/data/bindings";
import {
  pinnedRead,
  REPLACED_MESSAGE,
  viewerDataset,
} from "../../src/web/data/dataset";
import { datasetReader } from "../../src/web/data/dataset-reader";
import type {
  DependencyEdge,
  DependencyInventory,
  DependencyNode,
} from "../../src/web/data/wire-types";
import {
  deriveFoundations,
  deriveInternalFoundations,
} from "../../src/web/layout/islands-layout/foundations";
import {
  prepareVisualization,
  visualizationInputKey,
} from "../../src/web/layout/islands-layout/prepare";
import { readVisualizationInput } from "../../src/web/layout/islands-layout/read";
import { loadSpyglass } from "../../src/web/layout/load-spyglass";
import { memoryTransport, stubFetch } from "../helpers/dataset-transport";

describe("viewer dataset", () => {
  const manifest = {
    files: { workspace: "workspace.json" },
    generatedAt: "2026-10-10T00:00:00.000Z",
    packages: [
      { id: "@s/a", report: "packages/@s__a.json", status: "complete" },
    ],
    schemaVersion: 5,
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    "http://localhost:4173/",
    "http://localhost:4173/foundry/spyglass/examples/foundry/",
  ])("reads the dataset served beneath %s", async (base) => {
    stubFetch(
      memoryTransport({
        "manifest.json": manifest,
        "packages/@s__a.json": { churn: { available: false } },
      }),
      { base }
    );
    await expect(viewerDataset().packageReport("@s/a")).resolves.toEqual({
      churn: { available: false },
    });
  });

  it("asks every time, and stops when the viewer does", async () => {
    const fetch = stubFetch(memoryTransport({ "manifest.json": manifest }));
    const { signal } = new AbortController();
    await viewerDataset({ signal }).manifest();
    expect(fetch).toHaveBeenCalledWith("./data/manifest.json", {
      cache: "no-store",
      signal,
    });
  });

  it("treats a file the server does not have as missing from the dataset", async () => {
    stubFetch(memoryTransport({ "manifest.json": manifest }));
    await expect(viewerDataset().workspaceReport()).rejects.toThrow(
      "The dataset is missing workspace.json. Run spyglass scan again."
    );
    stubFetch(memoryTransport({}));
    await expect(viewerDataset().manifest()).rejects.toThrow(
      "No dataset found. Run spyglass scan to save one."
    );
  });

  it("names the file the server failed to serve", async () => {
    stubFetch(memoryTransport({ "manifest.json": manifest }), { status: 500 });
    await expect(viewerDataset().workspaceReport()).rejects.toThrow(
      "Could not load workspace.json (500)."
    );
  });

  it("names the file the server served that is not JSON", async () => {
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("<html>")));
    await expect(viewerDataset().manifest()).rejects.toThrow(
      "Could not parse manifest.json."
    );
  });

  it("tells a reader to reload when a read after load finds a later scan's dataset, and lets other failures through", async () => {
    stubFetch(memoryTransport({ "manifest.json": manifest }));
    const pinned = viewerDataset({ pin: "2026-01-01T00:00:00.000Z" });
    await expect(pinnedRead(() => pinned.manifest())).rejects.toThrow(
      REPLACED_MESSAGE
    );
    expect(REPLACED_MESSAGE).toBe(
      "A later scan replaced this dataset. Reload to see it."
    );
    await expect(
      pinnedRead(() => Promise.reject(new Error("offline")))
    ).rejects.toThrow("offline");
    await expect(pinnedRead(() => Promise.resolve(3))).resolves.toBe(3);
  });
});

describe("visualization loading", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  function scanned(): Record<string, unknown> {
    const ids = ["b", "a"];
    const scanInventory = {
      graph: {
        edges: ids.map((source) => ({
          kind: "dependencies",
          name: "zod",
          range: "4",
          resolution: "resolved",
          source,
          target: "lock:zod",
        })),
        nodes: [
          ...ids.map((id) => ({ id, kind: "workspace", name: id })),
          { id: "lock:zod", kind: "external", name: "zod", version: "4.0.0" },
        ],
        resolution: { issues: [], source: "bun.lock", status: "complete" },
        schemaVersion: 1,
      },
      packages: ids.map((id) => ({
        analysis: "available",
        declaredDependencies: { dependencies: { zod: "4" } },
        id,
        name: id,
        path: `packages/${id}`,
        role: "workspace",
      })),
      schemaVersion: 1,
      skipped: [],
    };
    return {
      "dependencies/inventory.json": scanInventory,
      "lenses/domains.json": { domains: [], placements: [] },
      "lenses/file-roles.json": { packages: [] },
      "lenses/import-traffic.json": { pairs: [] },
      "lenses/package-sizes.json": {
        packages: ids.map((id, index) => ({
          analyzed: true,
          id,
          layer: index,
          modules: { byKind: { source: 1 }, total: 1 },
        })),
      },
      "lenses/placement.json": {
        packages: [],
        places: [],
        policy: { dominantShare: 0.6 },
      },
      "lenses/responsibility-groups.json": { packages: [] },
      "manifest.json": {
        coverage: "complete",
        files: {
          dependencyInventory: "dependencies/inventory.json",
          moduleIndex: "modules/index.json",
          projections: { dependencyGraph: "projections/graph.json" },
          visualization: "visualization/map.json",
        },
        generatedAt: "2026-10-19T00:00:00.000Z",
        lenses: Object.fromEntries(
          [
            "domains",
            "file-roles",
            "import-traffic",
            "package-sizes",
            "placement",
            "responsibility-groups",
          ].map((id) => [
            id,
            {
              file: `lenses/${id}.json`,
              schemaVersion: id === "responsibility-groups" ? 2 : 1,
            },
          ])
        ),
        packages: ids.map((id) => ({
          declaredDependencies: { dependencies: { zod: "4" } },
          id,
          path: `packages/${id}`,
        })),
        schemaVersion: 5,
      },
      "modules/index.json": {
        modules: ["a", "b"].map((id, index) => ({
          fanIn: 1,
          fanOut: 1,
          fileKind: "source",
          id: `packages/${id}/index.ts`,
          mapPosition: { x: index * 10, y: 3 },
          package: id,
          path: `packages/${id}/index.ts`,
          shard: `modules/${id}.json`,
        })),
      },
      "projections/graph.json": {
        edges: [
          {
            concepts: { total: 0 },
            dependency: { moduleEdges: 2 },
            from: "b",
            kind: "dependency",
            to: "a",
          },
        ],
      },
    };
  }

  it("uses scan-prepared geometry with exactly the viewer input key, including differently ordered module indexes", async () => {
    const files = scanned();
    const input = await readVisualizationInput(
      datasetReader(memoryTransport(files))
    );
    const baked = prepareVisualization(input);
    expect(visualizationInputKey(input)).toBe(baked.inputKey);
    expect(
      visualizationInputKey({
        ...input,
        modules: [...input.modules].reverse(),
      })
    ).toBe(baked.inputKey);

    const [firstIsland] = baked.islands;
    if (!firstIsland) {
      throw new Error("Expected at least one baked island.");
    }
    const sentinelX = 12_345;
    const saved = {
      ...baked,
      islands: baked.islands.map((island) =>
        island.id === firstIsland.id ? { ...island, x: sentinelX } : island
      ),
    };
    files["visualization/map.json"] = saved;
    stubFetch(memoryTransport(files));
    const data = await loadSpyglass();
    expect(data.foundations).toEqual(saved.foundations);
    expect(data.foundationGroups).toEqual(saved.groups);
    expect(data.internalFoundations).toEqual(saved.internalFoundations);
    expect(data.territories.find((item) => item.id === firstIsland.id)?.x).toBe(
      sentinelX
    );
  });

  it("prepares compatible geometry locally when a saved artifact has a future policy", async () => {
    const files = scanned();
    const input = await readVisualizationInput(
      datasetReader(memoryTransport(files))
    );
    const baked = prepareVisualization(input);
    const [firstIsland] = baked.islands;
    if (!firstIsland) {
      throw new Error("Expected at least one baked island.");
    }
    const sentinelX = 12_345;
    files["visualization/map.json"] = {
      ...baked,
      islands: baked.islands.map((island) =>
        island.id === firstIsland.id ? { ...island, x: sentinelX } : island
      ),
      policyVersion: 7,
      schemaVersion: 1,
    };
    stubFetch(memoryTransport(files));
    const data = await loadSpyglass();
    expect(data.territories).toHaveLength(2);
    expect(data.foundationGroups).toHaveLength(1);
    expect(data.territories.find((item) => item.id === firstIsland.id)?.x).toBe(
      firstIsland.x
    );
  });
});

const workspace = (id: string): DependencyNode => ({
  id,
  kind: "workspace",
  name: id,
});
const external = (
  id: string,
  name = id,
  version = "1.0.0"
): DependencyNode => ({ id, kind: "external", name, version });
const edge = (
  source: string,
  target: string,
  kind: DependencyEdge["kind"] = "dependencies"
): DependencyEdge => ({
  kind,
  name: target,
  range: "*",
  resolution: "resolved",
  source,
  target,
});
function inventory(
  nodes: DependencyNode[],
  edges: DependencyEdge[]
): DependencyInventory {
  return {
    graph: {
      edges,
      nodes,
      resolution: { issues: [], status: "complete" },
      schemaVersion: 1,
    },
    packages: nodes
      .filter((node) => node.kind === "workspace")
      .map((node) => ({
        analysis: "available",
        declaredDependencies: {},
        id: node.id,
        name: node.name,
        path: node.id,
        role: "workspace",
      })),
    schemaVersion: 1,
    skipped: [],
  };
}

describe("shared dependency foundations", () => {
  it("deduplicates diamond and cyclic transitive paths using the shortest consumer distance", () => {
    const data = inventory(
      [
        workspace("a"),
        workspace("b"),
        external("left"),
        external("right"),
        external("z"),
      ],
      [
        edge("a", "left"),
        edge("a", "right"),
        edge("left", "z"),
        edge("right", "z"),
        edge("z", "left"),
        edge("b", "z"),
      ]
    );
    const z = deriveFoundations(data, ["a", "b", "a"]).find(
      (foundation) => foundation.name === "z"
    );
    expect(z?.members).toEqual([
      { direct: false, distance: 2, territoryId: "a", weight: 0.45 },
      { direct: true, distance: 1, territoryId: "b", weight: 1 },
    ]);
    expect(z?.prominence).toBe(2);
  });
  it("includes workspace runtime chains but excludes development and peer chains", () => {
    const data = inventory(
      [
        workspace("a"),
        workspace("b"),
        external("runtime"),
        external("dev"),
        external("peer"),
        external("optional"),
      ],
      [
        edge("a", "b"),
        edge("b", "runtime"),
        edge("a", "dev", "devDependencies"),
        edge("b", "dev", "devDependencies"),
        edge("a", "peer", "peerDependencies"),
        edge("b", "peer", "peerDependencies"),
        edge("a", "optional", "optionalDependencies"),
        edge("b", "optional", "optionalDependencies"),
      ]
    );
    expect(
      deriveFoundations(data, ["a", "b"]).map((foundation) => foundation.name)
    ).toEqual(["optional", "runtime"]);
  });
  it("groups resolved aliases and versions by external name while preserving concrete versions", () => {
    const data = inventory(
      [
        workspace("a"),
        workspace("b"),
        external("z3", "zod", "3.0.0"),
        external("z4", "zod", "4.0.0"),
      ],
      [
        { ...edge("a", "z3"), name: "zod-alias" },
        edge("a", "z4"),
        edge("b", "z4"),
      ]
    );
    const foundations = deriveFoundations(data, ["a", "b"]);
    expect(foundations).toHaveLength(1);
    expect(foundations[0]).toMatchObject({
      name: "zod",
      prominence: 2,
      versions: ["3.0.0", "4.0.0"],
    });
    expect(foundations[0]?.members).toHaveLength(2);
  });
  it("retains unresolved external declarations without inventing versions or workspace foundations", () => {
    const data = inventory(
      [workspace("a"), workspace("b"), workspace("core")],
      [
        {
          ...edge("a", "unknown"),
          range: "^7",
          resolution: "unresolved",
          target: undefined,
        },
        {
          ...edge("b", "unknown"),
          range: "^7",
          resolution: "unresolved",
          target: undefined,
        },
        { ...edge("a", "core"), resolution: "unresolved", target: undefined },
        { ...edge("b", "core"), resolution: "unresolved", target: undefined },
      ]
    );
    expect(deriveFoundations(data, ["a", "b"])).toMatchObject([
      { name: "unknown", prominence: 2, versions: [] },
    ]);
  });
  it("never turns excluded workspaces or unresolved workspace protocols into external foundations", () => {
    const unresolved = (
      source: string,
      name: string,
      range: string
    ): DependencyEdge => ({
      ...edge(source, name),
      range,
      resolution: "unresolved",
      target: undefined,
    });
    const data = inventory(
      [workspace("a"), workspace("b")],
      [
        unresolved("a", "excluded", "^1"),
        unresolved("b", "excluded", "^1"),
        unresolved("a", "unregistered", "workspace:*"),
        unresolved("b", "unregistered", "workspace:*"),
        unresolved("a", "external", "^1"),
        unresolved("b", "external", "^1"),
      ]
    );
    data.skipped = [{ name: "excluded", path: "excluded", reason: "excluded" }];
    expect(deriveFoundations(data, ["a", "b"]).map(({ name }) => name)).toEqual(
      ["external"]
    );
  });
  it("has deterministic membership despite reordered graph data and excludes unique dependencies", () => {
    const data = inventory(
      [workspace("a"), workspace("b"), external("z"), external("unique")],
      [edge("a", "z"), edge("b", "z"), edge("a", "unique")]
    );
    const original = deriveFoundations(data, ["b", "a"]);
    data.graph?.nodes.reverse();
    data.graph?.edges.reverse();
    expect(deriveFoundations(data, ["a", "b"])).toEqual(original);
    expect(original.map((foundation) => foundation.name)).toEqual(["z"]);
    expect(
      deriveFoundations({ ...data, graph: undefined }, ["a", "b"])
    ).toEqual([]);
  });
  it("unions observed alias imports without inheriting another package's usage", () => {
    const data = inventory(
      [
        workspace("a"),
        workspace("b"),
        workspace("c"),
        external("z1", "zod"),
        external("z2", "zod", "2.0.0"),
      ],
      [
        {
          ...edge("a", "z1"),
          usage: {
            importingFiles: ["mixed.ts", "types.ts"],
            runtimeFiles: [],
            typeOnlyFiles: ["mixed.ts", "types.ts"],
          },
        },
        {
          ...edge("a", "z2"),
          usage: {
            importingFiles: ["mixed.ts", "value.ts"],
            runtimeFiles: ["mixed.ts", "value.ts"],
            typeOnlyFiles: [],
          },
        },
        {
          ...edge("b", "z1"),
          usage: { importingFiles: [], runtimeFiles: [], typeOnlyFiles: [] },
        },
        {
          ...edge("c", "a"),
          usage: {
            importingFiles: ["consumer.ts"],
            runtimeFiles: ["consumer.ts"],
            typeOnlyFiles: [],
          },
        },
      ]
    );
    const [field] = deriveFoundations(data, ["a", "b", "c"]);
    expect(field?.members[0]?.usage).toEqual({
      importingFiles: ["mixed.ts", "types.ts", "value.ts"],
      runtimeFiles: ["mixed.ts", "value.ts"],
      typeOnlyFiles: ["types.ts"],
    });
    expect(field?.members[0]?.weight).toBeGreaterThan(1);
    expect(field?.members[0]?.weight).toBeLessThanOrEqual(1.25);
    expect(field?.members[1]).toMatchObject({
      usage: { importingFiles: [], runtimeFiles: [], typeOnlyFiles: [] },
      weight: 1,
    });
    expect(field?.members[2]).toMatchObject({ distance: 2, weight: 0.45 });
    expect(field?.members[2]?.usage).toBeUndefined();
  });
  it("caps observed usage refinement and gives type-only evidence less influence", () => {
    const many = Array.from({ length: 1000 }, (_, index) => `${index}.ts`);
    const data = inventory(
      [workspace("a"), workspace("b"), external("z")],
      [
        {
          ...edge("a", "z"),
          usage: {
            importingFiles: many,
            runtimeFiles: many,
            typeOnlyFiles: [],
          },
        },
        {
          ...edge("b", "z"),
          usage: {
            importingFiles: many,
            runtimeFiles: [],
            typeOnlyFiles: many,
          },
        },
      ]
    );
    const members = deriveFoundations(data, ["a", "b"])[0]?.members;
    expect(members?.[0]?.weight).toBeLessThanOrEqual(1.25);
    expect(members?.[1]?.weight).toBeLessThan(1.1);
    expect(members?.[0]?.weight).toBeGreaterThan(members?.[1]?.weight ?? 0);
  });
});

describe("internal workspace foundations", () => {
  it("keeps a package relied upon by many apart from shared third-party code", () => {
    const data = inventory(
      [
        workspace("lib"),
        workspace("core"),
        workspace("a"),
        workspace("b"),
        workspace("c"),
        external("zod"),
      ],
      [
        edge("lib", "core"),
        edge("a", "lib"),
        edge("b", "lib"),
        edge("c", "b"),
        edge("a", "zod"),
        edge("b", "zod"),
        edge("c", "lib", "devDependencies"),
        edge("a", "c", "peerDependencies"),
      ]
    );
    const internal = deriveInternalFoundations(data, [
      "a",
      "b",
      "c",
      "core",
      "lib",
    ]);
    expect(internal.map(({ id }) => id)).toEqual([
      "workspace:b",
      "workspace:core",
      "workspace:lib",
    ]);
    const lib = internal.find(({ supplierId }) => supplierId === "lib");
    expect(lib?.members).toEqual([
      { direct: true, distance: 1, territoryId: "a", weight: 1 },
      { direct: true, distance: 1, territoryId: "b", weight: 1 },
      { direct: false, distance: 2, territoryId: "c", weight: 0.45 },
    ]);
    expect(lib?.prominence).toBe(3);
    const core = internal.find(({ supplierId }) => supplierId === "core");
    expect(core?.members.map(({ territoryId }) => territoryId)).toEqual([
      "a",
      "b",
      "c",
      "lib",
    ]);
    expect(
      deriveFoundations(data, ["a", "b", "c", "core", "lib"]).map(
        ({ name }) => name
      )
    ).toEqual(["zod"]);
    expect(internal.every(({ id }) => !id.includes("zod"))).toBe(true);
  });
  it("follows unresolved workspace declarations by name and ignores packages off the map", () => {
    const data = inventory(
      [workspace("lib"), workspace("a"), workspace("hidden")],
      [
        {
          kind: "dependencies",
          name: "lib",
          range: "workspace:*",
          resolution: "unresolved",
          source: "a",
        },
        edge("hidden", "lib"),
        edge("lib", "lib"),
      ]
    );
    expect(deriveInternalFoundations(data, ["lib", "a"])).toEqual([
      {
        id: "workspace:lib",
        members: [{ direct: true, distance: 1, territoryId: "a", weight: 1 }],
        prominence: 1,
        supplierId: "lib",
      },
    ]);
    expect(
      deriveInternalFoundations({ ...data, graph: undefined }, ["lib", "a"])
    ).toEqual([]);
  });
  it("is deterministic regardless of graph order", () => {
    const nodes = [workspace("lib"), workspace("a"), workspace("b")];
    const edges = [edge("a", "lib"), edge("b", "lib"), edge("b", "a")];
    expect(
      deriveInternalFoundations(inventory(nodes, edges), ["a", "b", "lib"])
    ).toEqual(
      deriveInternalFoundations(
        inventory([...nodes].reverse(), [...edges].reverse()),
        ["lib", "b", "a"]
      )
    );
  });
});

describe("package bindings", () => {
  it("grows the footprint with the square root of size", () => {
    expect(footprint(0)).toBe(28);
    expect(footprint(100)).toBeCloseTo(86);
    expect(footprint(400)).toBeCloseTo(144);
  });

  it("places higher layers further north, the foundation at 0", () => {
    expect(latitude(0)).toBe(-0);
    expect(latitude(1)).toBe(-220);
    expect(latitude(7)).toBe(-1540);
  });

  it("bounds territory labels between 13 and 22", () => {
    expect(territoryLabelSize(40)).toBe(13);
    expect(territoryLabelSize(100)).toBeCloseTo(15);
    expect(territoryLabelSize(200)).toBe(22);
  });
});

describe("module bindings", () => {
  it("ranks labels by imports in both directions", () => {
    expect(labelPriority(0, 0)).toBe(0);
    expect(labelPriority(3, 4)).toBe(7);
  });
});
