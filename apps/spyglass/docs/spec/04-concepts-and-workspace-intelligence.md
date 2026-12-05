# Category 4 — Concepts, Recentering, Workspace Intelligence & Projections

> **Rust target:** `crates/spyglass-core/src/{concepts,workspace}/` (full parity for concepts, recentering, workspace graph, workspace concepts/patterns, and all 9 projections).
> **TS source:** `concepts.ts`, `concept-distribution.ts`, `concept-overlap.ts`, `concept-ownership.ts`, `concept-locality.ts`, `concept-recentering.ts`, `concept-miscentering.ts`, `concept-scenarios.ts`, `concept-scenario-impact.ts`, `concept-scenario-review.ts`, `workspace-ingest.ts`, `workspace-intelligence.ts`, `workspace-graph.ts`, `workspace-concepts.ts`, `workspace-patterns.ts`, `workspace-projection*.ts` (22 files, 23,306 LOC)
> **Static reader note (for reference only — all outputs remain in scope):**
> - **Read by `src/web/` or `src/cli/` today:** `workspace-ingest`, `workspace-graph`, `projections/dependency-graph.json`, plus `concept-inventory`/`distribution`/`overlap`/`ownership`/`locality` summaries in `spyglass report --density expanded`.
> - **Emitted to disk / library exports (no current `src/web/` or `src/cli/` caller):** `concept-recentering` + `miscentering` + `scenarios` + `impact` + `review` (~7,011 LOC), `workspace-concepts` (1,477L), `workspace-patterns` (2,102L), `concepts/index.json`, `packages/<pkg>.projection.json`, and 8 of 9 `projections/*.json`.

---

## 1. Core Workspace Graph & Ingestion (Required by Viewer, Lenses & Visualization)

### 1.1 Workspace Ingestion (`workspace-ingest.ts`, `WORKSPACE_SCHEMA_VERSION = 7`)
- Accepts package reports with `schemaVersion ∈ [32, 33, 34, 35]`.
- Deduplicates by `packageId = target.name ?? target.path` via 16-char SHA-256 `reportFingerprint`; differing fingerprints for the same package reject all copies (`ambiguous-target`).
- Reconciles 15 canonical entity tables (`package`, `module`, `moduleEdge`, `dependencyEdge`, `boundary`, `concept`, `overlap`, `churn`, `hotspot`, `coupling`, `packageCoupling`, `finding`, `scenario`, `impact`, `review`):
  - **Boundaries (`from→to`):** Destination (incoming) perspective leads canonical metrics (`surfaceCoverage`, `packagePublic`, `references`).
  - **Overlaps & Couplings:** Canonically oriented `left <= right` (flipping directional metrics).
  - **Churn:** Owner package report leads.
- **Architectural note (Deepening Candidate 2):** `workspace-ingest` exists solely because per-package `SurfaceReport`s serialize redundant copies of workspace-wide data and must be re-merged. In `crates/spyglass-core`, a single **Canonical Fact Graph** eliminates this re-ingestion layer entirely.

### 1.2 Workspace Graph (`workspace-graph.ts`, `WORKSPACE_INTELLIGENCE_POLICY_VERSION = 2`)
- **Edge filter:** `importEdges = dependencyEdges.filter(e => e.moduleEdges > 0)` (zero-edge `usageOnlyEdges` are recorded separately and excluded from the graph).
- **Graph metrics (package & module levels):**
  - Weakly connected components (undirected BFS, `id = min(nodes)`).
  - SCCs (`size > 1` → `cycle = true`), condensation DAG `layer = upstream` (longest path to a sink; `0` for sinks/isolated).
  - `fanIn`, `fanOut`, `transitive.{dependents, dependencies}`, `reach = count / (n - 1)`, `density = E / (n * (n - 1))`.
  - **4 Package Graph Roles:** `isolated` (`fanIn==0 && fanOut==0`), `source` (`fanIn==0`), `sink` (`fanOut==0`), `intermediate`.
- **Brandes unweighted directed betweenness** (package graph):
  - Node normalized by `(n - 1) * (n - 2)` (when `n > 2`), edge by `n * (n - 1)` (when `n > 1`).
- **Articulation packages:** Removal increases weak component count.
- **Seams:** Per edge `(from, to)`, compute `severedPairs`, `alternativeRoutes`, `weakBridge`; gate: `severedPairs >= 1` OR (`weakBridge && min(separates.from, separates.to) >= 2`).
- **Corridors:** Shortest paths (`distance >= 2`, `sigma <= 32`), contiguous subpaths of length `>= 2` with `support >= 2`, maximally pruned.
- **Longest chains:** Top `5` maximal-depth paths from zero-in-degree condensation nodes.

### 1.3 Materialized Projections (`workspace-projection.ts`, `workspace-projection-views.ts`, schema `v1`)
- **Core (ONLY projection read at runtime):** `projections/dependency-graph.json` (`projectWorkspaceGraph(ctx, "dependency-topology")`) — provides `nodes.{id, label, layer, analyzed}` and `edges.{from, to, kind, dependency.moduleEdges, concepts.total}` to the Viewer, `visualization/write.ts`, and `lenses/package-sizes`.
- **Unused projections (8 + per-package, zero consumers):** `manifest`, `overview`, `package-roles`, `directions`, `boundaries`, `implementation-flow`, `behavior-flow`, `patterns`, `packages/<pkg>.projection.json`, `concepts/index.json`.

---

## 2. Concept Inventory, Distribution, Overlap, Ownership & Locality (Expanded CLI Only)

### 2.1 Concept Inventory & Distribution (`concepts.ts`, `concept-distribution.ts`)
- **Seeds (`config.concepts.seedKinds`):** `["interface", "class", "type", "enum"]`.
- **Evidence sweep (`8` `ConceptRelationshipKind`s → `6` `ConceptRepresentationRelationship`s):**
  - `implements` → `implementation`; `extends` → `extension`; `alias` → `alias`; `return-type` → `factory`; `parameter-type | property-type | type-reference` → `type-user`; `constructs` → `other`.
  - Suppresses self-references (where enclosing top-level declaration IS the seed).
- **Distribution shapes:**
  - `cross-package` (`packageCount > 1`) vs `local` (mutually exclusive).
  - `implementation-split` (`implementationPackages >= 2`, hardcoded).
  - `reference-distributed` (`references.packageCount >= 3 && primaryShare <= 0.5`).
  - `representation-concentrated` (`references.packageCount >= 2` [hardcoded] `&& representations.total >= 3 && primaryShare >= 0.75`).

### 2.2 Concept Overlap (`concept-overlap.ts`)
- **Tokenization:** Split camelCase / snake_case / kebab-case to lowercase; strip **20 `genericTokens`** (`record, data, info, options, config, input, output, result, model, dto, entity, type, props, state, params, context, error, event, item, view`).
- **Property index:** Strips **16 `commonNames`** (`id, name, type, value, status, kind, key, label, title, description, className, children, disabled, style, onChange, onClick`).
- **4 Candidate generators** (`maxIndexFanout = 40`): shared keyToken, `>= 3` shared non-common syntax properties, conversion partners (unwrapping `["Promise", "Array", "ReadonlyArray", "Readonly", "Partial"]` up to depth 4, both sides data-like), and temporal co-change file pairs. Excludes existing family/sibling pairs (`implementation | extension | alias`).
- **6 Evidence dimensions:** `name` (`jaccard >= 0.5`), `structure` (`meaningfulShared >= 3 && jaccard >= 0.5` excluding 4 `errorBaseNames` `["name", "message", "stack", "cause"]` when both derive from `Error` within depth 8; OR assignable without error-base-only overlap), `usage` (shared non-converter consumers/modules), `conversion` (both data-like), `distribution` (`sharedPackages >= 2`, hardcoded), `temporal`.
- **Hard gate:** `dimensions >= 2` AND `(propertyGate || assignable || hasConversion)`.
- **4 Overlap shapes:**
  1. `near-equivalent`: `meaningfulShared >= 3 && (assignability == "both" || (jaccard >= 0.8 && all shared compatible))`
  2. `projection-like`: `!nearEquivalent && (one-way assignable || (meaningfulShared >= 3 && compatibleShared / min(L, R) >= 0.8))`
  3. `conversion-pair`: `conversions.len() > 0`
  4. `structurally-overlapping`: `(propertyGate || assignable) && !nearEquivalent && !projectionLike`.

### 2.3 Concept Ownership & Behavioral Locality (`concept-ownership.ts`, `concept-locality.ts`)
- **Support gate:** `insufficient-evidence` if `referenceTotal < 3 && behavior.total < 2`.
- **6 Centers:** `semantic` (seed), `implementations` (`implements > 0`), `representation` (`source` files, `>= 3` & share `>= 0.5`), `usage` (`>= 5` refs & share `>= 0.4`), `behavior` (`source` contract behaviors, `>= 3` & share `>= 0.5`), `evolution` (`source-source` couplings + changed/hotspot files, `support >= 3`).
- **Tensions:** `seed-vs-representation` (`>= 5`, `>= 0.75`), `seed-vs-behavior` (`>= 5`, `>= 0.75`), `seed-vs-evolution`, `usage-vs-semantic-center`, `anchor-vs-observed-center` (`>= 2` converging `seed-vs-*` tensions; prune candidate).
- **Alignment:** `insufficient-evidence | divergent | aligned | distributed`.
- **Behavioral locality shapes (`source` behaviors):** `behavior-light` (`!class`, `halo.modules >= 5`, `source <= 2`), `insufficient-evidence` (`source < 1`), `local`, `single-package-distributed` (`>= 3` modules), `cross-package-localized`, `cross-package-distributed` (`>= 6` modules AND (`>= 3` packages OR `maxModuleDistance >= 2` OR disconnected)). Modifier: `parallel-implementations` (`>= 2` source impl packages).

---

## 3. Recentering, Scenarios, Workspace Concepts & Workspace Patterns

Part of full `SurfaceReport` (`recenteringCandidates`) and `WorkspaceReport` (`intelligence.{concepts,patterns}`) parity:

1. **Concept Recentering & Miscentering (`concept-recentering.ts`, `concept-miscentering.ts`, ~2,596 LOC):**
   - Strong behaviors (`implementation | conversion | return`, `minStrongBehaviors = 3`), `genuinelySpread` (`maxTopTwoModuleShare = 0.8`, `maxWeakShare = 0.5`), 9 tensions, 6 shapes.
   - Weighted gravity across 3 families (`behavioral-locality: 0.60`, `symbol-distribution: 0.25`, `consumer-gravity: 0.15`, re-normalized over non-empty families); 3 signals (`external-gravity`: `top >= 0.5 && mismatch >= 0.25 && supporters >= 2`, `boundary-drift`: `foreignBehaviors >= 3 && foreignShare >= 0.5`, `split-gravity`: `all < 0.5 && >= 2 pkgs >= 0.2`).
   - Confidence: `(supporting / familiesWithData) * (0.5 + 0.5 * magnitude)`.
2. **Recentering Scenarios, Impact & 9-Dimension Pareto Review (`concept-scenarios*.ts`, ~4,415 LOC):**
   - Up to `6` scenarios (`preserve-current`, `rehome-semantic-center`, `rehome-behavior`, `consolidate-behavior`, `formalize-representation-boundary`, `split-responsibility`; `allowWeakRehome = false`, `minObservedCenterShare = 0.2`, `minSupportingFamilies = 2`).
   - Simulates relocations, exclusive boundary elimination (`requireExclusiveConceptContributionForElimination = true`), and pairwise Pareto dominance across 9 graded dimensions (`requireCertainEvidence = true`).
3. **Workspace Concepts & Workspace Patterns (`workspace-concepts.ts`, `workspace-patterns.ts`, ~3,579 LOC):**
   - Cross-workspace concept propagation (`cross-layer` via `minLayerSpan = 2`), 7 workspace pattern families (`minConcepts = 3`, `minSourcePackages = 2`, `strongMultiplier = 2`, consumption `minConcepts = 10 / minSourcePackages = 3`, boundary `minImportSites = 100 / minConcepts = 20 / minRoleShare = 0.5`), and 7 architecture statements.
