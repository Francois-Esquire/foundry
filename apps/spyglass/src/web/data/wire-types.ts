export const DATASET_SCHEMA_VERSION = 5;

export const SEMANTICS_DECLARED_DEPENDENCY_KINDS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
] as const;

export type SemanticsDeclaredDependencyKind =
  (typeof SEMANTICS_DECLARED_DEPENDENCY_KINDS)[number];

export type SemanticsDeclaredDependencies = Partial<
  Record<SemanticsDeclaredDependencyKind, Record<string, string>>
>;

type SemanticsDeclarationSource =
  | "pnpm-workspace.yaml"
  | "package.json#workspaces"
  | "package.json";

type SemanticsSkipReason =
  | "no package manifest"
  | "excluded"
  | "analysis unsupported"
  | "generated output"
  | "gitignored";

interface SemanticsSkippedDirectory {
  name?: string;
  path: string;
  reason: SemanticsSkipReason;
}

type FileKind = "source" | "test" | "story" | "config" | "other";
type ChurnFileKind = FileKind;

type StaticPathRelation = "direct" | "reverse" | "indirect" | "none";

interface DomainDeclaration {
  domains?: DomainDeclaration[];
  facets?: string[];
  name: string;
  reason?: string;
  weight?: number;
}

interface Rule {
  effect: "permit" | "require";
  operator: "internalize";
  subject: string;
}

export interface SpyglassConfig {
  domains?: DomainDeclaration[];
  exclude?: string[];
  rules?: Rule[];
}

export interface DependencyNode {
  id: string;
  kind: "workspace" | "external";
  locator?: string;
  name: string;
  version?: string;
}

export interface DependencyEdge {
  kind: SemanticsDeclaredDependencyKind;
  name: string;
  optional?: boolean;
  range: string;
  resolution: "resolved" | "unresolved";
  source: string;
  target?: string;
  usage?: {
    importingFiles: string[];
    runtimeFiles: string[];
    typeOnlyFiles: string[];
  };
}

interface ResolvedDependencyGraph {
  edges: DependencyEdge[];
  nodes: DependencyNode[];
  resolution: {
    issues: string[];
    source?: "bun.lock";
    status: "complete" | "partial" | "unavailable";
  };
  schemaVersion: 1;
}

interface DependencyInventoryPackage {
  analysis: "available" | "unsupported";
  declaredDependencies: SemanticsDeclaredDependencies;
  id: string;
  name: string;
  optionalPeers?: string[];
  path: string;
  role: "workspace" | "root";
  version?: string;
}

export interface DependencyInventory {
  graph?: ResolvedDependencyGraph;
  packages: DependencyInventoryPackage[];
  schemaVersion: 1;
  skipped: SemanticsSkippedDirectory[];
  usage?: {
    analyzedPackages: string[];
    method: "static-imports";
    unavailablePackages: string[];
  };
}

export type PlacementLabel = "fits" | "spread" | "departs";
export type PlacementLevel = "symbol" | "file" | "folder" | "package";

interface PlacementAway {
  modules: string[];
  package: string;
}

interface PlacementEvidence {
  away: PlacementAway[];
  home: { modules: string[] };
  level: PlacementLevel;
  package: string;
  place: string;
  unindexed: number;
}

type Placement = PlacementEvidence &
  ({ label: "fits" | "spread" } | { label: "departs"; toward: string });

type PlacementCounts = Record<PlacementLabel | "unconsumed", number>;

export interface PlacementPackage {
  counts: Record<PlacementLevel, PlacementCounts>;
  id: string;
  path: string;
  primaryConsumer?: {
    importSites: number;
    moduleEdges: number;
    package: string;
    share: number;
  };
  shapeSignals: string[];
  unindexed: number;
}

export interface Placements {
  missing: string[];
  packages: PlacementPackage[];
  places: Placement[];
  policy: { dominantShare: number };
}

type DomainPlaceKind = "package" | "folder" | "file" | "symbol";
type DomainLabel = PlacementLabel | "shares-domain";

export interface DomainMatch {
  name: string;
  parents: string[];
  places: { kind: DomainPlaceKind; place: string }[];
  reason?: string;
  unmatched: string[];
  weight?: number;
}

export interface DomainPlacement {
  away: { shared: number; total: number; unindexed: number };
  domainLabel: DomainLabel;
  domains: string[];
  level: PlacementLevel;
  package: string;
  place: string;
  placementLabel: PlacementLabel;
  sharedDomains: string[];
}

export interface Domains {
  domains: DomainMatch[];
  placements: DomainPlacement[];
}

export type FileRole = "junction" | "mixed" | "commons" | "unknown";

interface FileRoleModule {
  fanIn: number;
  highFanIn: boolean;
  module: string;
  role?: FileRole;
}

export interface FileRolesPackage {
  highFanInCutoff: number;
  id: string;
  modules: FileRoleModule[];
}

interface FileRoles {
  missing: string[];
  packages: FileRolesPackage[];
}

interface FrequentChange {
  gate: {
    eligibleKinds: ChurnFileKind[];
    minCommitPercentile: number;
  };
  missing: string[];
  packages: {
    files: {
      commitPercentile: number;
      commits: number;
      file: string;
      linesChanged: number;
    }[];
    history: {
      analyzedAt: string;
      historyComplete: boolean;
      since?: string;
    };
    id: string;
  }[];
}

interface ImportTrafficPair {
  consumerFiles: string[];
  from: string;
  supplierFiles: string[];
  to: string;
}

export interface ImportTraffic {
  pairs: ImportTrafficPair[];
}

interface NestingFolder {
  fileCounts: { descendant: number; direct: number };
  id: string;
  package?: string;
  packageRoot: boolean;
  parent?: string;
  pathRegion?: string;
}

interface NestingPathRegion {
  files: number;
  id: string;
  package: string;
  primaryFiles: number;
}

interface NestingSeam {
  from: string;
  importSites: number;
  moduleEdges: number;
  package: string;
  symbolFlow: number;
  to: string;
}

export interface Nesting {
  folders: NestingFolder[];
  missing: string[];
  pathRegions: NestingPathRegion[];
  seams: NestingSeam[];
}

type PackageSizeKind = FileKind | "unknown";

export interface PackageSize {
  analyzed: boolean;
  id: string;
  layer: number | null;
  modules: { byKind: Record<PackageSizeKind, number>; total: number };
}

interface PackageSizes {
  packages: PackageSize[];
}

interface ProximityFolder {
  folder: string;
  groups: {
    apart: string[];
    files: string[];
    responsibilities: string[];
  }[];
  package: string;
  unresolved: number;
}

interface ProximityFile {
  distance: number;
  file: string;
  folder: string;
  package: string;
  responsibility: string;
  responsibilityFolder: string;
}

interface ProximityCoChange {
  coChangeCommits: number;
  distance: number;
  id: string;
  jaccard: number;
  left: string;
  right: string;
  scope: "same-package" | "cross-package";
  staticPath: StaticPathRelation;
}

export interface Proximity {
  apart: { coChanges: ProximityCoChange[]; files: ProximityFile[] };
  close: ProximityFolder[];
  missing: string[];
  packages: { id: string; unresolved: number }[];
}

interface ResponsibilityGroup {
  anchor: string;
  anchorModule?: string;
  anchorWeight: number;
  id: string;
  label: string;
  modules: string[];
  responsibilities: string[];
}

export interface ResponsibilityGroupsPackage {
  groups: ResponsibilityGroup[];
  id: string;
  independent: string[];
}

export type PackageResponsibilityGroups = Pick<
  ResponsibilityGroupsPackage,
  "groups" | "independent"
>;

interface ResponsibilityGroups {
  missing: string[];
  packages: ResponsibilityGroupsPackage[];
}

interface RuleViolation {
  opportunity: string;
  package: string;
  place: string;
  plan?: {
    blockers: string[];
    id: string;
    status: string;
  };
  rule: number;
}

interface RuleMissing {
  package: string;
  rule: number;
}

export interface Rules {
  missing: RuleMissing[];
  rules: Rule[];
  unmatched: number[];
  violations: RuleViolation[];
}

export interface LensOutputs {
  domains: Domains;
  "file-roles": FileRoles;
  "frequent-change": FrequentChange;
  "import-traffic": ImportTraffic;
  nesting: Nesting;
  "package-sizes": PackageSizes;
  placement: Placements;
  proximity: Proximity;
  "responsibility-groups": ResponsibilityGroups;
  rules: Rules;
}

export type LensId = keyof LensOutputs;

export const LENS_SCHEMA_VERSIONS: Record<LensId, number> = {
  domains: 1,
  "file-roles": 1,
  "frequent-change": 1,
  "import-traffic": 1,
  nesting: 1,
  "package-sizes": 1,
  placement: 1,
  proximity: 1,
  "responsibility-groups": 2,
  rules: 1,
};

export const LENS_IDS: readonly LensId[] = (
  Object.keys(LENS_SCHEMA_VERSIONS) as LensId[]
).sort();

type DatasetManifestLenses = {
  [I in LensId]?: { file: string; schemaVersion: number };
};

export interface SemanticsManifestPackage {
  declaredDependencies: SemanticsDeclaredDependencies;
  error?: string;
  id: string;
  internals?: string;
  modules: { count: number; shard?: string };
  path: string;
  projection?: string;
  report?: string;
  status: "complete" | "failed";
}

export interface DatasetManifest {
  counts: {
    boundaries: number;
    concepts: number;
    modules: number;
    packages: number;
    patterns: number;
  };
  coverage: "complete" | "partial";
  discovery: {
    declarationSource: SemanticsDeclarationSource;
    excludeUnmatched: string[];
    packagePatterns: string[];
    packagePatternsUnmatched: string[];
    packagesFound: number;
    unitsAnalyzed: number;
    unitsDiscovered: number;
    unitsSkipped: SemanticsSkippedDirectory[];
  };
  files: {
    conceptIndex: string;
    dependencyInventory?: string;
    moduleIndex: string;
    projections: {
      behaviorFlow: string;
      boundaries: string;
      dependencyGraph: string;
      directions: string;
      implementationFlow: string;
      manifest: string;
      overview: string;
      packageRoles: string;
      patterns: string;
    };
    visualization?: string;
    workspace: string;
  };
  generatedAt: string;
  generation: {
    artifactsGenerated: number;
    artifactsReused: number;
    command: string;
    concurrency: number;
    derived: boolean;
    finishedAt: string;
    inputs?: { config: string; hash: string };
    mode: "full" | "incremental";
    packageFailures: number;
    packagesAnalyzed: number;
    packagesReused: number;
    partial: boolean;
    phases: { durationMs: number; name: string }[];
    startedAt: string;
    totalDurationMs: number;
  };
  lenses: DatasetManifestLenses;
  packages: SemanticsManifestPackage[];
  schemaVersion: number;
  versions: {
    packagePolicy: number;
    packageSchema: number;
    projectionSchema: number;
    workspaceIntelligencePolicy: number;
    workspaceSchema: number;
  };
  workspace: { name?: string; root: string };
}

export interface SemanticsModuleIndexEntry {
  fanIn: number;
  fanOut: number;
  fileKind?: FileKind;
  id: string;
  mapPosition?: { x: number; y: number };
  package: string;
  path: string;
  role?: string;
  shard: string;
}

interface SemanticsModuleEdge {
  id: string;
  relation: "dependency";
  scope: "intra-package" | "cross-package";
  source: string;
  target: string;
  typeOnly?: boolean;
}

export interface SemanticsModuleEdgeShard {
  edges: SemanticsModuleEdge[];
  package: string;
}

export interface SemanticsModuleShard {
  modules: Record<string, unknown>[];
  package: string;
}

export interface SemanticsModuleIndex {
  coverage: {
    moduleEdges: "sharded";
    note: string;
  };
  edgeShards: {
    crossPackage: number;
    file: string;
    intraPackage: number;
    package: string;
  }[];
  modules: SemanticsModuleIndexEntry[];
  schemaVersion: number;
  shards: { count: number; file: string; package: string }[];
}

export interface WorkspaceDependencyEdgeProjection {
  concepts: {
    behavior: number;
    conversion: number;
    implementation: number;
    representation: number;
    semanticUse: number;
    total: number;
  };
  dependency: {
    importSites: number | null;
    moduleEdges: number;
    references: number | null;
  };
  from: string;
  id: string;
  kind: "dependency";
  patterns: string[];
  structure: {
    alternativeRoutes: number;
    seam: boolean;
    severedPairs: number;
    weakBridge: boolean;
  };
  to: string;
}

type WorkspaceGraphProjectionEdge =
  | WorkspaceDependencyEdgeProjection
  | { from: string; id: string; kind: "direction" | "review"; to: string };

export interface WorkspaceGraphProjection {
  edges: WorkspaceGraphProjectionEdge[];
  groups: { id: string; kind: "layer" | "component"; members: string[] }[];
  metadata: Record<string, unknown>;
  nodes: Record<string, unknown>[];
}

interface SurfaceTarget {
  boundaryType: string;
  name?: string;
  path: string;
}

interface SurfaceSummary {
  declaredSurfaceRatio: number;
  exportUtilization: number;
  externallyUsedSymbols: number;
  externalSurfaceRatio: number;
  moduleExportedSymbols: number;
  moduleOnlyExports: number;
  packagePublicSymbols: number;
  totalSymbols: number;
  unusedExternalExports: number;
}

interface SurfaceSymbol {
  declarationFile: string;
  exported: boolean;
  externalFiles: string[];
  externalImportSites: number;
  externalPackages: string[];
  externalReferences: number;
  id: string;
  kind: string;
  name: string;
  packagePublic: boolean;
}

interface ReductionOpportunity {
  id: string;
  operation: string;
  summary: string;
  symbol?: string;
  target: string;
}

interface ReductionPlan {
  blockers?: string[];
  files?: string[];
  id: string;
  opportunityId: string;
  status: "blocked" | "ready" | "unsupported";
}

export interface PackageReport {
  anchor?: { reason?: string; target: string };
  architecturalProfile: Record<string, unknown>;
  boundaryInteractions: Record<string, unknown>;
  changeCoupling: Record<string, unknown>;
  changeRadius: Record<string, unknown>;
  churn: Record<string, unknown>;
  conceptBehavioralLocality: Record<string, unknown>;
  conceptInventory: Record<string, unknown>;
  conceptOverlap: Record<string, unknown>;
  conceptOwnership: Record<string, unknown>;
  dependencies: Record<string, unknown>;
  dependencyGravity: Record<string, unknown>;
  evolutionaryPressure: Record<string, unknown>;
  hotspots: Record<string, unknown>;
  ineligibleOperations: Record<string, unknown>[];
  localComplexity: Record<string, unknown>;
  operators: Record<string, unknown>[];
  opportunities: ReductionOpportunity[];
  plans: ReductionPlan[];
  policyVersion: number;
  recenteringCandidates: Record<string, unknown>;
  schemaVersion: number;
  structuralPressure: Record<string, unknown>;
  summary: SurfaceSummary;
  symbols: SurfaceSymbol[];
  target: SurfaceTarget;
}

interface WorkspaceReportSource {
  anchored: boolean;
  package: string;
  policyVersion?: number;
  reportId: string;
  schemaVersion: number;
  target: string;
}

export interface WorkspaceReport {
  architecture: Record<string, unknown>;
  boundaries: Record<string, unknown>;
  concepts: Record<string, unknown>;
  evolution: Record<string, unknown>;
  graph: Record<string, unknown>;
  ingestion: Record<string, unknown>;
  intelligence?: Record<string, unknown>;
  packages: { packages: Record<string, unknown>[] };
  sources: WorkspaceReportSource[];
  workspace: {
    packageCount: number;
    reportCount: number;
    root?: string;
  };
  workspaceSchemaVersion: number;
}

export interface PackageInternals {
  locality: Record<string, unknown>;
  primitives: Record<string, unknown>;
  responsibilities: Record<string, unknown>;
  review: Record<string, unknown>;
  rewiring: Record<string, unknown>;
  topology: {
    edges: Record<string, unknown>[];
    entrypoints: Record<string, unknown>[];
    modules: Record<string, unknown>[];
    package: {
      id: string;
      name?: string;
      path: string;
    };
  };
}
