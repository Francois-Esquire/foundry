# Category 2 — Surface, Dependency Graph, Pressure, Opportunities, Evolution, History & Collections

> **Rust target:** `crates/spyglass-core/src/{surface,evolution,history,collections}/`
> **TS source:** `dependencies.ts`, `gravity.ts`, `reachability.ts`, `boundary-interactions.ts`, `architectural-profile.ts`, `structural-pressure.ts`, `opportunities.ts`, `intelligence.ts`, `anchors.ts`, `git-history.ts`, `history-commits.ts`, `churn.ts`, `hotspots.ts`, `change-coupling.ts`, `change-radius.ts`, `evolutionary-pressure.ts`, `semantics-history-timeline.ts`, `collection-manifest.ts`
> **Policy versions:** `ANALYSIS_POLICY_VERSION = 27`, Package Report `schemaVersion = 35`, History `v1`, Collection `v1`.
> **Triage:** **Core** (except `anchors.ts` — unreachable from `.foundry/spyglass/`, **Prune candidate**).

---

## 1. Dependencies & Package Shape Signals (`dependencies.ts`)

### 1.1 Edge Normalization (`normalizeEdges`)
- **Edge source:** Compiler-derived `CruisedModule[]` from `crates/spyglass-ts` (replaces `dependency-cruiser`).
- Filter out `coreModule`, `couldNotResolve`, files outside `root`, files in `node_modules`, gitignored files, and self-edges (`from == to`).
- Deduplicate edges by `(fromFile, toFile)`; **`typeOnly` merges by logical AND** (an edge is type-only iff *every* import sighting along it is type-only).
- Cross-boundary edges split into `incoming[owner]` (external → target) and `outgoing[owner]` (target → external).
- Sort all edge arrays by `(fromFile, toFile)`.

### 1.2 Surface Dependencies (`buildDependencies`)
- **`used` symbols:** `exported && (externalReferences + externalImportSites > 0)` (includes deep-imported module exports).
- **`consumerNames`:** union of reference-accumulated consumers and static `edges.incoming.keys()`.
- Formulas per `PackageConsumer`:
  - `referenceShare = totalReferences == 0 ? 0 : references / totalReferences`
  - `surfaceShare = used.len() == 0 ? 0 : symbolsUsed / used.len()`
  - `averageSymbolDistribution = used.len() == 0 ? 0 : sum(s.consumerPackages.len()) / used.len()`
  - `usageNamespace`: merge across symbols (`none` neutral; `type` + `value` → `both`); fallback from static edge `typeOnly`.
- **Sort:** `incoming` by `(references DESC, symbolsUsed DESC, package ASC)`; `outgoing` by `(moduleEdges DESC, package ASC)`; `primaryConsumer = incoming[0]`.

### 1.3 All 7 `PackageShapeSignal` Predicates (Sane Defaults)
Defaults (`config.dependency`): `highShare = 0.8`, `distributedMaxShare = 0.5`, `distributedMinConsumers = 3`, `highFanIn = 4`, `highFanOut = 6`.

| # | Signal | Exact Predicate |
|---|---|---|
| 1 | `"single-consumer"` | `incoming.len() == 1` |
| 2 | `"concentrated-consumption"` | `primary != None && (primary.referenceShare >= 0.8 \|\| primary.surfaceShare >= 0.8)` |
| 3 | `"distributed-consumption"` | `primary != None && incoming.len() >= 3 && primary.references > 0 && primary.referenceShare < 0.5` |
| 4 | `"high-fan-in"` | `incoming.len() >= 4` |
| 5 | `"high-fan-out"` | `outgoing.len() >= 6` |
| 6 | `"one-way-satellite"` | `incoming.len() == 1 && (refs + importSites + moduleEdges > 0) && !outgoing.contains(primary)` |
| 7 | `"shared-hub"` | `distributed && incoming.len() >= 4 && incoming.len() > outgoing.len()` |

---

## 2. Dependency Gravity (`gravity.ts`, `reachability.ts`)

- **Kosaraju SCC Condensation:** Iterative post-order DFS on `out`, then BFS on transpose `into` in reverse finish order → SCCs + condensed DAG.
- **Depths (longest path in condensed DAG):**
  - `downstream = longestPath(condensation.into)` (longest chain of dependents).
  - `upstream = longestPath(condensation.out)` (longest chain of dependencies).
- **Cycles:** `cycle.member = (sccSize > 1)`, `cycle.size = sccSize > 1 ? sccSize : 0`.
- **Reach:** `transitive.dependents = bfsCount(into) - 1`, `transitive.dependencies = bfsCount(out) - 1`; divide by `population - 1` (`0` if `<= 1`).
- **Universe:** Modules owned by `"<root>"` outside target boundary are excluded from both module graph and package graph. Output `modules` lists target-boundary modules only; `target` gives package-graph gravity.
- **Concentration:** Incoming/outgoing cross-boundary module edge shares grouped by `toFile` / `fromFile`, sorted `(edges DESC, module ASC)`.

---

## 3. Boundary Interactions (`boundary-interactions.ts`)

- **Incoming (`measured = true`):** Preserves `dependencies.incoming` order. Aggregates `importSites`, `references`, `moduleEdges`, `distinct` symbols, `referencesPerSymbol`, `surfaceCoverage = packagePublic / summary.packagePublicSymbols`, source & destination module shares.
- **Outgoing (`measured = false`):** Unions `dependencies.outgoing` and `outgoingImports`. `packagePublic`, `references`, `referencesPerSymbol`, `surfaceCoverage` are `null`. Sorted `(importSites DESC, moduleEdges DESC, to ASC)`.
- **`breadth`:** Count of source/destination modules with `importSites > 0`. **`concentration`:** Top module's `share`.
- **`throughPaths`:** Count of pairs `(c ∈ incoming, d ∈ outgoing)` with `c.from != d.to`.

---

## 4. Architectural Profile (`architectural-profile.ts`)

Projects `gravity`, `surface`, `complexity`, and `intent` (`anchored`, `publishable`, `designedExports` collected from opportunity cautions, fold-plan cautions, and all plan blockers).

| Signal (order) | Exact Predicate | Defaults |
|---|---|---|
| `"foundation-like"` | `fanIn >= 2 && fanOut <= 1 && dependentReach > dependencyReach` | `minFanIn: 2, maxFanOut: 1` |
| `"integration-like"` | `fanIn <= 2 && fanOut >= 3 && dependencyReach > dependentReach` | `maxFanIn: 2, minFanOut: 3` |
| `"shared-hub-like"` | `fanIn >= 3 && consumerPackages >= 3 && avgSymbolDist >= 1.5` | `minFanIn: 3, minConsumers: 3, minAvgDist: 1.5` |
| `"leaf-like"` | `fanIn <= 1 && fanOut >= 1 && fanOut <= 2` | `maxFanIn: 1, minFanOut: 1, maxFanOut: 2` |
| `"surface-heavy"` | `packagePublicSymbols >= 20 && exportUtilization <= 0.25` | `minPub: 20, maxUtil: 0.25` |
| `"narrowly-consumed"` | `consumerPackages >= 1 && primaryShare >= 0.8` | `minShare: 0.8` |
| `"broadly-consumed"` | `consumerPackages >= 3 && primaryShare < 0.8` | `minConsumers: 3, maxShare: 0.8` |

---

## 5. Structural Pressure (`structural-pressure.ts`)

Invariant: Every package pressure signal MUST cite evidence spanning **>= 2 distinct dimensions**.

| Package Pressure Signal | Dimensions | Exact Predicate (Defaults) |
|---|---|---|
| `"surface-pressure"` | `surface`, `consumption` | `packagePublic >= 50 && exportUtilization <= 0.25 && primaryShare >= 0.8` |
| `"integration-pressure"` | `gravity`, `boundary` | `fanOut >= 3 && dependencyReach >= 0.1 && outgoing.importSites >= 50` |
| `"centralization-pressure"` | `gravity`, `boundary` | `fanIn >= 3 && incoming.references >= 100 && topIncomingDestShare >= 0.2` |
| `"internal-structure-pressure"` | `gravity`, `complexity` | `(maxModuleDepth - max(up, down)) >= 10 && topNonAggSourceModuleFanIn >= 20 && branchHeavyFns(cf >= 6) >= 3` |

- **Boundary pressure** (over `[...incoming, ...outgoing]`):
  - `broad = (importSites >= 50 || references >= 100) && symbols.distinct >= 25`
  - `concentrated = importSites >= 20 && destinationModuleShare >= 0.5`
  - Emit iff `broad || concentrated` with `shape = broad && concentrated ? "mixed" : broad ? "broad" : "concentrated"`.

---

## 6. Opportunities (`opportunities.ts`, `intelligence.ts`)

Hard gates ALWAYS dominate weighted evidence (`ineligibleOperations` records failed gates).

1. **`"internalize-symbol"`:**
   - Gate: `packagePublic && externalReferences + externalImportSites == 0` (`confidence = 1.0`, never ineligible).
2. **Package detectors (evaluated ONLY when `consumerPackages > 0`):**
   - **`"fold-package"`:**
     - **Hard gate:** `consumerPackages == 1`.
     - **Weighted confidence:** `0.30 + 0.20*refShare + 0.20*surfShare + 0.15*clamp01(2 - avgDist) + (oneWay ? 0.15 : 0)`.
     - **Cautions:** `!oneWay` (`"dependency-cycle"`), `explicitlyPublishable` (`"publishable"`), `exportSubpaths.len() > 1` (`"designed-exports"`).
   - **`"preserve-shared-boundary"`:**
     - **Hard gates:** `consumerPackages >= 3` AND `primary.referenceShare < 0.8`.
     - **Weighted confidence:** `0.40*clamp01((n - 1) / 3) + 0.35*(1 - primary.referenceShare) + 0.25*clamp01(avgDist - 1)`.
- **Sort order:** Severity (`fold-package: 0`, `internalize-symbol: 1`, `preserve-shared-boundary: 2`), then `evidenceConfidence DESC`, then `subject.name ASC`.
- **Prune note (`anchors.ts`):** `config.anchors` is unreachable from `.foundry/spyglass/` (always `[]` in CLI scans) and only blocks `fold-package`. Prune unless promoted to first-class workspace config.

---

## 7. Evolution & Git Pipeline (`git-history.ts`, `history-commits.ts`, `churn.ts`, `hotspots.ts`, `change-coupling.ts`, `change-radius.ts`, `evolutionary-pressure.ts`)

### 7.1 Git Ingestion & Rename Aliasing
- Host adapter (`HostPorts::git_history`): `git log -z --numstat -M --relative --format=%x01%H%x00%cI%x00%aN -- .` + `git ls-files -z` + `git rev-parse --is-shallow-repository`.
- **Rename resolution** (newest-to-oldest single pass): `if let Some(prev) = change.previousPath { aliases[prev] = aliases.get(change.path).unwrap_or(change.path) }`.

### 7.2 Eligible Commits, Composition & Oversized Filtering (`history-commits.ts`)
- Window: `windowDays = 365` (`since = analyzedAt - 365 * 86_400_000 ms`).
- Keep tracked files not in `EXCLUDED_DIRS` whose `FileKind ∈ ["source", "test", "story", "config"]` (excludes `"other"`).
- **Composition** (`configShare = configFiles / totalFiles`):
  - `>= 0.5` → `"config-dominant"`, `<= 0.25` → `"source-dominant"`, else `"mixed"`.
- **Oversized:** `codeFiles (source + test + story) > 40` OR `(composition == "config-dominant" && packages.len() >= 5)`.

### 7.3 Churn (`churn.ts`)
- `firstChangedAt` / `lastChangedAt` span **all** history; `commits`, `additions`, `deletions`, `authors` span `windowDays`.
- **Strict-`<` percentile formula** (repo-wide, stratified by `FileKind`!):
  ```rust
  fn strict_less_percentile(sorted: &[u64], value: u64) -> f64 {
      if sorted.is_empty() { return 0.0; }
      sorted.partition_point(|&x| x < value) as f64 / sorted.len() as f64
  }
  ```

### 7.4 Hotspots (`hotspots.ts`)
- Eligible: `FileKind ∈ ["source"]`.
- **Hard gates:** `commitPercentile >= 0.9` AND `(maxCF >= 6 || maxNesting >= 4 || (totalCF >= 15 && functions >= 5))`.
- **Signals:** `"frequent-change"` (always), `"branch-heavy"` (`maxCF >= 6`), `"deep-control-flow"` (`maxNesting >= 4`), `"complexity-dense"` (`totalCF >= 15 && fns >= 5`), `"architecturally-central"` (`fanIn >= 20 || fanOut >= 10`).
- **`complexityPercentile`:** strict-`<` rank of `maxCF` within the target package's eligible files.
- **Sort:** `(commitPercentile DESC, commits DESC, maxCF DESC, file ASC)`.

### 7.5 Change Coupling (`change-coupling.ts`)
- Excludes commits where `oversized || files.len() > 200` (`MAX_PAIRED_FILES_PER_COMMIT = 200`, unify into Policy Catalog).
- **Gates:** `coChangeCommits >= 3` AND `(leftCond >= 0.5 || rightCond >= 0.5 || jaccard >= 0.3)` where `jaccard = co / (left + right - co)`.
- **`staticRelation`:** `unmeasured | bidirectional | left-to-right | right-to-left | none`; **`staticPath`:** `unmeasured | direct | indirect (directed reach either way) | none`.
- **Contexts:** either `"story"` → `"story-related"`; else sorted pair in `{"config-config", "source-source", "source-test", "test-test"}`, else `"mixed"`.
- **Sort:** `(coChangeCommits DESC, jaccard DESC, maxCond DESC, left ASC, right ASC)`.

### 7.6 Change Radius (`change-radius.ts`)
- Commits touching target package (excluding `oversized`, no 200-file cap).
- `packageBoundariesCrossed` = count of directed static package edges with both endpoints in commit's touched packages.
- Top `5` multi-package combinations sorted `(commits DESC, packages.len() ASC, joined ASC)`.

### 7.7 Evolutionary Pressure (`evolutionary-pressure.ts`)
- **Support gate:** `adequate = (changeRadius.commitsEligible >= 10)`.
- **`hotStructuralHubs`** (always computed): `source` files with `commitPercentile >= 0.95 && fanIn >= 20`.
- **4 Reinforcement verdicts** (reinforced iff `adequate && verdict`):
  1. `integration-pressure`: `boundaryCrossingRate >= 0.5 || recurringDirectPkgPairs(>= 10) > 0`.
  2. `surface-pressure`: primary consumer co-change or 2-pkg combo `>= 10` commits.
  3. `centralization-pressure`: any of top `3` incoming seam modules has `commitPercentile >= 0.9`, is a hotspot, or has cross-package coupling.
  4. `internal-structure-pressure`: hotspot with `fanIn >= 20`, non-aggregator hot structural hub, or same-package `source-source` coupling touching a non-aggregator module with `fanIn >= 20`.
- **3 Tensions** (only when `adequate`):
  1. `"static-leaf-temporal-coupling"`: `"leaf-like"` profile + recurring pkg pair or 2-pkg combo `>= 10` commits.
  2. `"static-pressure-low-evolution"`: static pressure present + `crossPackageRate <= 0.25 && hotspots == 0 && recurringPkgPairs == 0`.
  3. `"temporal-coupling-without-static-path"`: `staticPath == "none" && context == "source-source" && coChangeCommits >= 5`.

---

## 8. History Checkpoints & Collections

### 8.1 Checkpoints & Lineage (`semantics-history-timeline.ts`, `semantics-history.ts`)
- Git log `--first-parent --diff-merges=first-parent -z -M50%`, reversed to oldest-to-newest.
- **3 strategies** (defaults: `checkpoints = 12`, `every = 100`, `range = "1y"`, `strategy = "monthly"`):
  - `"monthly"`: last commit per UTC `YYYY-MM` + `HEAD`, tail `checkpoints`.
  - `"evenly-spaced"`: `round(i * last / (n - 1))` for `i in 0..min(count, len)`.
  - `"every-n-commits"`: step backwards from `HEAD` by `every`, up to `checkpoints`, reversed.
- **`"temporal"` profile:** Identical to `"full"` except skips `indexWorkspaceReferences()` (empty external usage) and skips `collectGitHistory()` (`available: false, reason: "not-collected"`).
- **Lineage:** Tracks added/renamed/removed `.ts/.tsx` paths across commits; final lineage ID = newest path; re-keys snapshot modules & `file#symbol` concepts to stable lineage IDs.

### 8.2 Collections (`collection-manifest.ts`)
- Pure derivation over multiple saved `DatasetManifest`s sorted by `root` (`byCodeUnit`).
- `qualifiedId(wsId, pkgId) = "{wsId}:{pkgId}"`.
- **Dependency name resolution:** Unwraps `npm:` alias (`npm:@scope/pkg@^1` → `@scope/pkg`).
- **Crossing rules:** Skip if `range.startsWith("workspace:")` or the declaring workspace itself holds that package name (analyzed OR skipped). If exactly **1** other workspace holds it AND analyzed it → emit `Crossing`; if `>= 2` other workspaces hold it → emit `AmbiguousDependency` (listing analyzed `candidates` and `skippedIn`).
- **Workspace label disambiguation:** `manifest.workspace.name ?? basename(root)` → on collision, `"{parent}/{base}"` → on remaining collision, `"{label} ({wsId[0..6]})"`.
