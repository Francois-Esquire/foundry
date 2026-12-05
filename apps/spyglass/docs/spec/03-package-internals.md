# Category 3 — Package Internals (6-Stage Pure Pipeline)

> **Rust target:** `crates/spyglass-core/src/internals/` (100% pure Rust, zero I/O, zero compiler calls)
> **TS source:** `internal-analysis.ts`, `internal-topology.ts`, `symbol-locality.ts`, `internal-responsibility.ts`, `primitive-convention.ts`, `internal-rewiring.ts`, `rewiring/*`, `architecture-review.ts`
> **Inputs:** ONLY `PackageLocalReport` + Policy Catalog.
> **Critical portability fix:** Remove the 2 `node:crypto` imports (`internal-responsibility.ts:1` and `rewiring/common.ts:1`) so all 6 stages run natively and in Browser WASM with full parity.
> **Triage:** Stages 1–4 + Stage 5's `compositionRoot` = **Core** (directly consumed by `file-roles`, `nesting`, `placement`, `proximity`, `responsibility-groups` lenses and the Viewer). Stage 5's rewiring scenario simulator + Stage 6 (`architecture-review`) = **Speculative / Phase 2b-extended**.

---

## Stage 1 — Internal Topology (`internal-topology.ts`, schema `v2`)

**Defaults (`config.internalTopology`):** `technicalRoots = ["src", "source", "lib"]`, `highFan = { percentile: 0.9, minimum: 3 }`.

### 1.1 Universe, Primary Filter & Path Regions
- Normalize paths relative to package root (`prefix = root in ["", "."] ? "" : "{root}/"`).
- **Primary module:** `fileKind == "source"`. **Primary edge:** both endpoints primary.
- **Path region of directory `dir`:**
  ```rust
  let parts: Vec<&str> = if dir == "." { vec![] } else { dir.split('/').collect() };
  let start = usize::from(parts.first().is_some_and(|p| technical_roots.iter().any(|r| r == p)));
  let region = parts.get(start).copied().unwrap_or(".");
  ```

### 1.2 Mediated Re-Export `SymbolResolver`
- Indexes declared `(module, name) -> { declarationModule, symbolId }`, default exports `(module, "default")`, named forwarding (`re-export | named | type`), and `star-re-export` lists.
- DFS `walk(module, name)` with cycle guard + memoization resolves `(1) declared → (2) named forwarding → (3) star re-exports`.
- **`consumedSurface`:** Over primary edges, keeps resolved symbols where `declarationModule != edge.source` and not pure forwarding (`reExportSites < importSites + namespaceSites`). Records `via = Some(edge.target)` iff mediated. Sorted `(consumerModules DESC, symbolId ASC)`.

### 1.3 Graph Properties & `highFanCutoff`
- **SCC Cycles:** Kosaraju SCCs with `len > 1`, sorted `(len DESC, members[0] ASC)`, IDs `"cycle-1"`, `"cycle-2"`, ... Scope: `"directory"` (1 dir), `"region"` (1 region), or `"cross-region"`.
- **Layers:** Bottom-up longest path on condensed DAG (`layer 0` = dependency sinks).
- **Articulation points (`bridge`):** Iterative Tarjan DFS over undirected primary graph.
- **Seams:** Primary edges crossing path regions `(fromRegion != toRegion)`, sorted `(moduleEdges DESC, from ASC, to ASC)`.
- **`highFanCutoff`** (computed separately for `fanIn` and `fanOut` over primary modules with `v > 0`):
  - If no connected module: internal cutoff = `+∞` (serialized as `0`).
  - Else: `max(3, nearest_rank(connected, 0.9))`.

### 1.4 All 9 `InternalModuleRole` Predicates
1. `"isolated"`: `fanIn == 0 && fanOut == 0`
2. `"dependency-source"`: `fanIn == 0 && fanOut > 0`
3. `"dependency-sink"`: `fanIn > 0 && fanOut == 0`
4. `"high-fan-in"`: `fanIn >= highFanCutoff.fanIn`
5. `"high-fan-out"`: `fanOut >= highFanCutoff.fanOut`
6. `"aggregator"`: `syntacticRole.kind == "aggregator"`
7. `"bridge"`: undirected articulation point
8. `"satellite"`: `undirectedDegree == 1 && syntacticRole.kind != "aggregator"`
9. `"cycle-member"`: `cycle.is_some()`

---

## Stage 2 — Symbol Locality (`symbol-locality.ts`, schema `v1`)

**Defaults (`config.internalLocality`):** `dominantShareThreshold = 0.6`, `significantShareThreshold = 0.1`, `minimumConsumers = 2`.

- Per symbol in `topology.consumedSurface`:
  - Tally consumers by region, directory, and module.
  - `significant = (share >= 0.1)`. `dominantRegion = topRegion` iff `topRegion.share >= 0.6`.
  - `split = dominantRegion.is_none() && significantRegions == 2 && (r[0].share + r[1].share >= 0.6)`.
- **5 `SymbolDistributionShape`s (strict order):**
  1. `consumers == 1` → `"module-localized"`
  2. `consumerDirectories == 1` → `"directory-localized"`
  3. `regions == 1` → `"region-localized"`
  4. `dominantRegion.is_some() || split` → `"multi-region"`
  5. else → `"package-distributed"`
- **8 `DeclarationPlacement`s (strict order):**
  1. `consumers < 2` → `"unclear"`
  2. `distribution == "package-distributed"` → `"distributed"`
  3. `split || dominantRegion.is_none()` → `"split"`
  4. Same region as `dominantRegion`: dir relation `same` → `"aligned"`, `ancestor` → `"broader-than-consumers"`, `descendant` → `significantRegions >= 2 ? "narrower-than-consumers" : "aligned"`, `disjoint` → `"cross-directory"`.
  5. Different region: dir relation `ancestor` → `"broader-than-consumers"`, else `"cross-region"`.
- **`DeclarationShape`:** has owned function → `"behavior"`; `interface | type` → `"contract"`; else `"value"`.
- **`SymbolUsage`:** all type-only → `"type"`; zero type-only → `"value"`; else `"both"`.
- **`SymbolLocalityEvidence`:** `consumers == 1` → `"limited"`; any limitation (`single-consumer`, `namespace-member-derived`, `namespace-bare-use`) → `"partial"`; else `"complete"`.

---

## Stage 3 — Internal Responsibilities (`internal-responsibility.ts`, schema `v1`)

### 3.1 Units, Connectors & Localized Cutoff
- **Units:** Each SCC cycle (`cycle:{id}`) + each non-cycle primary module (`module:{m}`).
- **Connector roles:** `["aggregator", "high-fan-in", "high-fan-out"]` — excluded from initial union-find grouping.
- **Localized symbol filter:** `distribution != "package-distributed" && placement != "split" && consumers.modules < topology.summary.highFanCutoff.fanIn`.

### 3.2 Exact Union-Find Clustering Rules
1. **Primary joins:** Over primary edges between non-connector modules across distinct units sharing a localized symbol (resolving mediated `declarationModule`):
   - `finding.conceptSeed` → join reason `"concept-flow"`.
   - Same directory below technical root → join reason `"directory-dependency"`.
2. **Unclaimed single modules:**
   - If `"bridge"` reaching `>= 2` groups via localized-symbol edges → mark `unresolved` (`reason: "bridge"`).
   - Otherwise, group remaining unclaimed modules in the same non-root directory (`>= 2` modules) via `"directory-fallback"`.
3. **Connector attachment:** Find neighbor groups via localized-symbol edges (falling back to all edges if none):
   - `1` candidate group → attach (`status: "attached"`).
   - `0` candidates → singleton region.
   - `>= 2` candidates → `unresolved` with reason precedence: `"aggregator"` > `"distributed-primitive"` (`high-fan-in`) > `"wide-dependent"` (`high-fan-out`).

### 3.3 Identity, Labeling & Import-Only Relationships
- **ID:** `"responsibility:" + sha256(sortedModules.join("\n"))[0..12]` (pure SHA-256).
- **Label precedence:** (1) single non-root directory (`"directory"`) > (2) top declared concept with `>= 1` other participating module in region (`"concept"`) > (3) highest `fanIn` module (`"module"`).
- **Path agreement:** `pathRegions > 1` → `"spans-path-regions"`; covers all primary modules of its path region → `"matches-path-region"`; else `"within-path-region"`.
- **`ResponsibilityRelationship`:** **Strictly import-only** (primary edges between distinct placed regions). Co-change is NEVER read here; it is merged downstream only in `lenses/proximity.ts`.

---

## Stage 4 — Primitive Conventions (`primitive-convention.ts`, schema `v1`)

**Defaults (`config.primitiveConventions`):** `schemaLibraries` (9 libs: `zod`, `valibot`, `yup`, `arktype`, `superstruct`, `@sinclair/typebox`, `@effect/schema`, `effect/Schema`, `drizzle-orm`), `packageWide = { minimumResponsibilities: 3, responsibilityShare: 0.1 }`, `dedicatedRoleShare = 0.8`, `hub = { minimumSymbols: 4, minimumResponsibilities: 2 }`, `utility = { maximumStatements: 15, minimumConsumers: 2 }`, `conventions.minimumSupport = 3`, `roleBasenames` (9 names).

### 4.1 14 `ArchitecturalRole`s & Precedence
Precedence (highest wins `primaryRole`):
`identifier > schema > configuration > constant > contract > adapter > factory > implementation > representation > utility > behavior > type > value > unknown`

- **Fixed-point `schemaSymbols`:** Variables initialized by calling a `schemaLibraries` import or another `schemaSymbol`.
- **Pass 1 (runtime):**
  - `enum` → `constant`.
  - `class`: `abstract` → `contract`; `implements`/`extends` → `implementation` (plus `adapter` if holds another contract seed in a property); fallback `behavior` (callable/fn) or `value`.
  - Function / function-var: constructs & returns class seed (or `FACTORY_NAME` `/^(create|make|build)[A-Z]/` + constructs/returns seed) → `factory`; else if no concepts, non-JSX, `consumers >= 2`, `statements <= 15` → `utility`; else `behavior`.
  - Other var: in `schemaSymbols` → `schema`; object annotated with contract seed → `implementation`; literal/array/object → `constant` (plus `configuration` if non-literal and name/annotation matches `/(_CONFIG|Config|Options|Settings|Policy)$|^DEFAULT_/`); else `value`.
- **Pass 2 (`configurationTypes`):** Collect annotations of `"configuration"` runtime vars.
- **Pass 3 (types):**
  - Type alias: `brand` → `identifier`; `scalar` + `/(Id|ID)$/` → `identifier`; `typeQuery` hitting `schemaSymbols` → `representation`.
  - Remaining `interface`/`type`: has callable members → `contract`; interface with implementers → `contract`; in `configurationTypes` or matches `CONFIGURATION_NAME` → `configuration`; extends/aliases concept seed → `representation`; fallback → `type`.
- **Naming hints (`NAMING_HINTS`, 7 regexes — move into Policy Catalog):** Checked post-classification; mismatches emit `unresolved` with `reason: "naming-disagrees"` without overriding structural roles.

### 4.2 6 Scope Classes, 5 Module Shapes & Conventions
- `packageWideThreshold = max(3, ceil(0.1 * regions.len()))`.
- **Scopes:** `!exported` → `"module-local"`; no internal consumers → `"unclear"`; 0 consumer regions → `"unclear"` (placed) / `"unplaced"`; `>= packageWideThreshold` → `"package-wide"`; `>= 2` → `"cross-responsibility"`; `1` → `"responsibility-local"`.
- **Module shapes:** `"aggregator"` (exclusive); otherwise any of `"primitive-hub"` (`>= 4` primitive symbols serving `>= 2` responsibilities), `"contract-hub"`, `"configuration-hub"`, `"implementation-module"` (`>= 80%` executable roles).
- **Conventions:** Over `(role, scope)` and `(role, "any")` across `module | directory | colocation`; values with `>= 3` symbols qualify (`0` → `insufficient-evidence`, `1` → `convention`, `>= 2` → `competing`).

---

## Stage 5 & 6 — Rewiring Simulator & Architecture Review (`internal-rewiring.ts`, `rewiring/*`, `architecture-review.ts`)

### Core Part (Required by `file-roles` lens): `compositionRoot` (`rewiring/facts.ts`)
- Aggregates `local.imports[*].uses` per primary edge.
- **7 `CompositionRoleKind`s:** `"aggregation"` (exclusive for aggregators); else if reaching `>= 2` other responsibilities: `"composition"` (`constructed ∪ rendered >= 2` regions), `"registration"` (`collected >= 2`), `"orchestration"` (`called >= 2 && exportedSymbols <= 6`), `"provision"` (`argument >= 2`); fallback `"unclear"` (if `wide-dependent`) or `"ordinary-dependency"`.
- **`compositionRoot == true`** iff ALL 5 hold:
  1. Has at least one wiring role (`composition | registration | orchestration | provision`)
  2. Reaches `>= 3` other responsibilities
  3. `exportedSymbols <= 3`
  4. Total `wiringSites >= 2`
  5. Union of wired responsibilities `>= 2`.

### Speculative / Extended Part (Phase 2b-extended)
- **Movement closure (`rewiring/movement.ts`):** BFS over intra-module declaration dependencies (`annotation`, `typeQueries`, `callee`, 8 `ConceptRelationshipKind`s); detects `shared-module-local-dependency` and `reverse-dependency` blockers; sizes: `unresolved | independent | large (>= 0.5 share) | small`.
- **14 `InternalRewiringScenarioKind`s (`rewiring/common.ts`):** ID = `"{kind}:" + sha256(JSON.stringify([kind, sortedSubjects, target]))[0..12]` (replace `node:crypto` with pure SHA-256).
- **Architecture Review (`architecture-review.ts`):** Evaluates 10 `ReviewDimension`s (`7` comparison, `2` blocking [`preservation`, `uncertainty`], `1` supporting [`convention-alignment`]) with `EffectCertainty` (`measured | conditional | unresolved`), pairwise Pareto dominance (unresolved blocks dominance both ways), and `complexSubject` (`>= 2` nondominated alternatives & `>= 3` changing dimensions).
