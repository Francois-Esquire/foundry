import {
  maximumFoundationInfluence,
  type PreparedVisualization,
  visualizationPolicyVersion,
} from "../layout/islands-layout/types";
import type {
  DatasetManifest,
  DependencyInventory,
  HistoryManifest,
  LensId,
  LensOutputs,
  PackageInternals,
  PackageReport,
  SemanticsHistoryEntities,
  SemanticsManifestPackage,
  SemanticsModuleEdgeShard,
  SemanticsModuleIndex,
  SemanticsModuleShard,
  WorkspaceGraphProjection,
  WorkspaceReport,
} from "./wire-types";
import {
  DATASET_SCHEMA_VERSION,
  HISTORY_SCHEMA_VERSION,
  LENS_SCHEMA_VERSIONS,
} from "./wire-types";

const DATASET_FILES = {
  dependencyInventory: "dependencies/inventory.json",
  manifest: "manifest.json",
  moduleIndex: "modules/index.json",
  workspace: "workspace.json",
} as const;

export const COLLECTION_MANIFEST = "collection.json";

const HISTORY_DIRECTORY = "history";
const HISTORY_MANIFEST = `${HISTORY_DIRECTORY}/manifest.json`;

export type DatasetTransport = (path: string) => Promise<unknown>;

export interface DatasetReaderOptions {
  pin?: string;
}

interface DatasetHistory {
  entities: SemanticsHistoryEntities;
  manifest: HistoryManifest;
}

export interface DatasetReader {
  dependencyGraph(): Promise<WorkspaceGraphProjection>;
  dependencyInventory(): Promise<DependencyInventory | undefined>;
  history(): Promise<DatasetHistory | undefined>;
  internals(name: string): Promise<PackageInternals>;
  lens<I extends LensId>(id: I): Promise<LensOutputs[I]>;
  manifest(): Promise<DatasetManifest>;
  moduleEdgeShards(): Promise<SemanticsModuleEdgeShard[]>;
  moduleIndex(): Promise<SemanticsModuleIndex>;
  moduleShards(): Promise<SemanticsModuleShard[]>;
  packageReport(name: string): Promise<PackageReport>;
  visualization(): Promise<PreparedVisualization | undefined>;
  workspaceReport(): Promise<WorkspaceReport>;
}

export class DatasetNotFoundError extends Error {
  constructor(
    message = "No dataset found. Run spyglass scan to save one.",
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "DatasetNotFoundError";
  }
}

export class DatasetReplacedError extends Error {
  constructor() {
    super(
      "A later scan replaced this dataset. Scan again to read the new one."
    );
    this.name = "DatasetReplacedError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length;
}

function membershipKey(values: readonly string[]): string {
  return JSON.stringify([...values].sort());
}

function verifyInternals(value: unknown, name: string): PackageInternals {
  const saved: Partial<PackageInternals> = isObject(value) ? value : {};
  const { topology, locality, responsibilities, primitives, rewiring, review } =
    saved;
  if (
    topology?.package?.id !== name ||
    !locality ||
    !responsibilities ||
    !primitives ||
    !rewiring ||
    !review
  ) {
    throw new Error(
      `The dataset's internals for ${name} are incomplete. Run spyglass scan again.`
    );
  }
  return { locality, primitives, responsibilities, review, rewiring, topology };
}

function verifyDependencyInventory(value: unknown): DependencyInventory {
  if (
    !isObject(value) ||
    value.schemaVersion !== 1 ||
    !Array.isArray(value.packages) ||
    !Array.isArray(value.skipped)
  ) {
    throw new Error(
      "The dependency inventory is unreadable or uses an unsupported schema version. Run spyglass scan again."
    );
  }
  const inventory = value as unknown as DependencyInventory;
  if (inventory.graph !== undefined) {
    const nodes = new Set(inventory.graph.nodes.map((node) => node.id));
    const invalidEdge = inventory.graph.edges.some(
      (edge) =>
        !nodes.has(edge.source) ||
        (edge.resolution === "resolved" &&
          (edge.target === undefined || !nodes.has(edge.target))) ||
        (edge.resolution === "unresolved" && edge.target !== undefined)
    );
    if (nodes.size !== inventory.graph.nodes.length || invalidEdge) {
      throw new Error(
        "The dependency inventory has invalid graph references. Run spyglass scan again."
      );
    }
  }
  return inventory;
}

function validGroups(prepared: PreparedVisualization): boolean {
  const memberships = new Map(
    prepared.foundations.map((foundation) => [
      foundation.id,
      membershipKey(foundation.members.map((member) => member.territoryId)),
    ])
  );
  const grouped = new Set<string>();
  const groupMemberships = new Set<string>();
  for (const group of prepared.groups) {
    const key = membershipKey(group.memberIds);
    if (
      group.memberIds.length < 2 ||
      group.dependencyIds.length === 0 ||
      !unique(group.memberIds) ||
      groupMemberships.has(key)
    ) {
      return false;
    }
    groupMemberships.add(key);
    for (const id of group.dependencyIds) {
      if (grouped.has(id) || memberships.get(id) !== key) {
        return false;
      }
      grouped.add(id);
    }
  }
  return grouped.size === memberships.size;
}

function validInternalFoundations(
  prepared: PreparedVisualization,
  islands: ReadonlySet<string>
): boolean {
  return prepared.internalFoundations.every((foundation) => {
    const members = foundation.members.map((member) => member.territoryId);
    return (
      foundation.id === `workspace:${foundation.supplierId}` &&
      islands.has(foundation.supplierId) &&
      foundation.prominence === members.length &&
      unique(members) &&
      members.every((id) => islands.has(id) && id !== foundation.supplierId)
    );
  });
}

function readPreparedVisualization(
  value: unknown
): PreparedVisualization | undefined {
  if (!isObject(value)) {
    throw new Error(
      "The prepared visualization is malformed. Run spyglass scan again."
    );
  }
  const { schemaVersion, policyVersion } = value;
  if (
    (typeof schemaVersion === "number" &&
      Number.isInteger(schemaVersion) &&
      schemaVersion > 1) ||
    (typeof policyVersion === "number" &&
      Number.isInteger(policyVersion) &&
      policyVersion > 0 &&
      policyVersion !== visualizationPolicyVersion)
  ) {
    return;
  }
  const settings = isObject(value.settings) ? value.settings : undefined;
  const influence = settings?.foundationInfluence;
  const clearance = settings?.islandClearance;
  if (
    schemaVersion !== 1 ||
    policyVersion !== visualizationPolicyVersion ||
    typeof value.inputKey !== "string" ||
    value.inputKey.length === 0 ||
    typeof value.width !== "number" ||
    !(value.width > 0) ||
    typeof value.height !== "number" ||
    !(value.height > 0) ||
    typeof influence !== "number" ||
    influence < 0 ||
    influence > maximumFoundationInfluence ||
    typeof clearance !== "number" ||
    clearance < 0 ||
    !Array.isArray(value.islands) ||
    !Array.isArray(value.foundations) ||
    !Array.isArray(value.groups) ||
    !Array.isArray(value.internalFoundations)
  ) {
    throw new Error(
      "The prepared visualization is malformed. Run spyglass scan again."
    );
  }
  const prepared = value as unknown as PreparedVisualization;
  const islands = new Set(prepared.islands.map((island) => island.id));
  const foundations = new Set(
    prepared.foundations.map((foundation) => foundation.id)
  );
  const invalidReferences =
    prepared.foundations.some((foundation) => {
      const members = foundation.members.map((member) => member.territoryId);
      const lobes = foundation.lobes.map((lobe) => lobe.territoryId);
      return (
        members.length < 2 ||
        foundation.prominence !== members.length ||
        !(unique(members) && unique(lobes)) ||
        members.some((id) => !islands.has(id)) ||
        membershipKey(lobes) !== membershipKey(members)
      );
    }) ||
    !validGroups(prepared) ||
    !validInternalFoundations(prepared, islands);
  if (
    islands.size !== prepared.islands.length ||
    foundations.size !== prepared.foundations.length ||
    !unique(prepared.groups.map((group) => group.id)) ||
    !unique(prepared.internalFoundations.map((foundation) => foundation.id)) ||
    invalidReferences
  ) {
    throw new Error(
      "The prepared visualization has invalid or duplicate references. Run spyglass scan again."
    );
  }
  return prepared;
}

export function datasetReader(
  read: DatasetTransport,
  options: DatasetReaderOptions = {}
): DatasetReader {
  let manifest: Promise<DatasetManifest> | undefined;
  let index: Promise<SemanticsModuleIndex> | undefined;
  let history: Promise<DatasetHistory | undefined> | undefined;
  const readManifest = (): Promise<DatasetManifest> => {
    manifest ??= checkedManifest(read, options.pin);
    return manifest;
  };
  const fromManifest = async <T>(
    pick: (saved: DatasetManifest) => string
  ): Promise<T> => required<T>(read, pick(await readManifest()));
  const readIndex = (): Promise<SemanticsModuleIndex> => {
    index ??= fromManifest((saved) => saved.files.moduleIndex);
    return index;
  };
  const shards = async <T>(
    pick: (saved: SemanticsModuleIndex) => { file: string }[]
  ): Promise<T[]> =>
    Promise.all(
      pick(await readIndex()).map(({ file }) => required<T>(read, file))
    );
  return {
    dependencyGraph: () =>
      fromManifest((saved) => saved.files.projections.dependencyGraph),
    dependencyInventory: async () => {
      const path = (await readManifest()).files.dependencyInventory;
      return path === undefined
        ? undefined
        : verifyDependencyInventory(await required<unknown>(read, path));
    },
    history: () => {
      history ??= readManifest().then(() => readHistory(read));
      return history;
    },
    internals: async (name) =>
      verifyInternals(
        await fromManifest((saved) => internalsPath(packageEntry(saved, name))),
        name
      ),
    lens: (id) => fromManifest((saved) => lensPath(saved, id)),
    manifest: readManifest,
    moduleEdgeShards: () => shards((saved) => saved.edgeShards),
    moduleIndex: readIndex,
    moduleShards: () => shards((saved) => saved.shards),
    packageReport: (name) =>
      fromManifest((saved) => reportPath(packageEntry(saved, name))),
    visualization: async () => {
      const path = (await readManifest()).files.visualization;
      return path === undefined
        ? undefined
        : readPreparedVisualization(await required<unknown>(read, path));
    },
    workspaceReport: () => fromManifest((saved) => saved.files.workspace),
  };
}

async function required<T>(read: DatasetTransport, path: string): Promise<T> {
  const value = await read(path);
  if (value === undefined) {
    throw new Error(`The dataset is missing ${path}. Run spyglass scan again.`);
  }
  return value as T;
}

async function checkedManifest(
  read: DatasetTransport,
  pin: string | undefined
): Promise<DatasetManifest> {
  const manifest = await read(DATASET_FILES.manifest);
  if (manifest === undefined) {
    throw new DatasetNotFoundError();
  }
  if (!isObject(manifest)) {
    throw new Error(
      "The dataset's manifest is unreadable. Run spyglass scan again."
    );
  }
  const { generatedAt, schemaVersion } = manifest as unknown as DatasetManifest;
  if (schemaVersion !== DATASET_SCHEMA_VERSION) {
    throw new Error(
      `Spyglass reads dataset schema version ${DATASET_SCHEMA_VERSION}; this dataset has version ${schemaVersion}. Run spyglass scan to save it again.`
    );
  }
  if (pin !== undefined && generatedAt !== pin) {
    throw new DatasetReplacedError();
  }
  return manifest as unknown as DatasetManifest;
}

async function readHistory(
  read: DatasetTransport
): Promise<DatasetHistory | undefined> {
  const manifest = (await read(HISTORY_MANIFEST)) as
    | HistoryManifest
    | undefined;
  if (manifest === undefined) {
    return;
  }
  if (manifest.schemaVersion !== HISTORY_SCHEMA_VERSION) {
    throw new Error(
      `Spyglass reads history schema version ${HISTORY_SCHEMA_VERSION}; this dataset's history has version ${manifest.schemaVersion}.`
    );
  }
  const entities = await required<SemanticsHistoryEntities>(
    read,
    `${HISTORY_DIRECTORY}/${manifest.files.entities}`
  );
  return { entities, manifest };
}

function packageEntry(
  manifest: DatasetManifest,
  name: string
): SemanticsManifestPackage {
  const found = manifest.packages.find((pkg) => pkg.id === name);
  if (found === undefined) {
    const names = manifest.packages.map((pkg) => pkg.id);
    throw new Error(
      `The dataset has no package named ${name}. ${
        names.length === 0
          ? "It has no packages."
          : `Its packages: ${names.join(", ")}.`
      }`
    );
  }
  return found;
}

function reportPath(pkg: SemanticsManifestPackage): string {
  if (pkg.status === "failed") {
    throw new Error(
      `Spyglass could not analyze ${pkg.id}, so it has no package report.`
    );
  }
  if (pkg.report === undefined) {
    throw new Error(
      `The dataset has no package report for ${pkg.id}. Run spyglass scan again.`
    );
  }
  return pkg.report;
}

function lensPath(manifest: DatasetManifest, id: LensId): string {
  const entry = manifest.lenses[id];
  if (entry === undefined) {
    throw new Error(`The dataset has no ${id} lens. Run spyglass scan again.`);
  }
  const expected = LENS_SCHEMA_VERSIONS[id];
  if (entry.schemaVersion !== expected) {
    throw new Error(
      `Spyglass reads ${id} lens schema version ${expected}; this dataset's ${id} lens has version ${entry.schemaVersion}. Run spyglass scan to save it again.`
    );
  }
  return entry.file;
}

function internalsPath(pkg: SemanticsManifestPackage): string {
  if (pkg.status === "failed") {
    throw new Error(
      `Spyglass could not analyze ${pkg.id}, so it has no internals.`
    );
  }
  if (pkg.internals === undefined) {
    throw new Error(
      `The dataset was saved without internals for ${pkg.id}. Run spyglass scan to include them.`
    );
  }
  return pkg.internals;
}
