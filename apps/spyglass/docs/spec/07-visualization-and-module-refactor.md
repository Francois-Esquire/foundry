# Category 7 — Visualization Geometry, Host Storage & Flat `src/lib/` Refactoring Blueprint

> **Rust target:** `crates/spyglass-core/src/{visualization,dataset}/` + `crates/spyglass-cli` (using `crates/foundry-paths`)
> **TS source:** `file-placement.ts`, `visualization/*`, `dataset*.ts`, `directory-publication.ts`, `state.ts`, `semantics*.ts`, `scan.ts`, `serve.ts`, `export.ts`
> **Static reader note (all outputs remain in scope unless explicitly deprecated):** Active layout pipeline (`file-placement`, `island-geometry`, `foundations`, `groups`, `geography`, `affinity`, `coast-collision`, `prepare`) + dataset storage/publication/cache are read by `src/web/` and `src/cli/`; CPU terrain helpers (`terrain.ts`, `geology.ts`, `distance-field.ts`, `scanline-fill.ts`, `sea-stacks.ts` — 1,453 LOC) currently have callers only in library exports/tests.

---

## 1. Visualization Geometry Pipeline (`visualizationPolicyVersion = 6`, `schemaVersion = 1`)

### 1.1 Settings & Execution Order
- **Defaults:** `foundationInfluence = 1` (clamped `[0, 4]`), `islandClearance = 45` (clamped `>= 0`).
- **Stage A (per-package local file coordinates, stored in `modules/index.json`):**
  - `fileFootprint(size) = 28 + 5.8 * sqrt(size)`
  - `placementUnit(id)` = FNV-1a 32-bit (`seed = 2_166_136_261`, `mul = 16_777_619`) divided by `2^32`.
  - Directory anchor: `angle = unit(dir) * 2π`, `dist = sqrt(unit("{dir}:distance")) * radius * 0.62`.
  - Initial file pos: `anchor + (cos, sin) * sqrt(unit("{id}:distance")) * radius * 0.24`.
  - **100 iterations:** edge spring attraction (`* 0.012`), anchor pull (`* 0.025`), spatial-hash separation (`cell = 6`, 3×3 neighborhood, min dist `5`, push `((5 - d)/d) * 0.5`).
- **Stage B (`prepareVisualization` → `visualization/map.json`):**
  1. **Cache key (`visualizationInputKey`):** Dual 32-bit FNV-1a hash (`2_166_136_261 / 16_777_619` and `2_246_822_507 / 3_266_489_909`) over canonically sorted JSON. Reuse previous `map.json` if `schemaVersion == 1 && policyVersion == 6 && inputKey` & settings match.
  2. **Land Contours (`island-geometry.ts`):**
     - `sigma = clamp(4, 10, (radius / sqrt(fileCount)) * 0.65)`.
     - 112×112 Gaussian KDE grid (`span = radius * 2.5`, `cell = span / 112`, splat radius `ceil(3 * sigma / cell)`, `exp(-d² / (2 * sigma²))`).
     - Marching squares (`d3-contour` convention: `+0.5` pixel-center offset, linear edge interpolation) at thresholds `[0.18, 0.5, 1.8]` → `[shallows, coast, hills]`, rescaled to `x * cell - span / 2`.
  3. **Foundations & Groups (`foundations.ts`, `groups.ts`):**
     - Runtime edges only (`dependencies | optionalDependencies`), attenuation `0.45^(distance - 1)`.
     - External foundations (`>= 2` territories): weight multiplied by `usageStrength = 1 + min(0.25, 0.25*rt/(rt+4) + 0.1*ty/(ty+4))` at distance 1; `id = "dependency:" + name`.
     - Internal foundations (workspace-to-workspace): `id = "workspace:" + supplierId`.
     - Foundation groups: partition foundations sharing exact sorted member set (`len >= 2`), `id = "foundation-group:" + JSON(memberIds)`.
  4. **Island Settling (`geography.ts`, `affinity.ts`, `coast-collision.ts`):**
     - Constants: `shorePadding = 32`, `chartMargin = 120`, `footSea = 160`, `latitude(layer) = -220 * layer`.
     - Initial position: `x = (unit(idAfterLastColon) - 0.5) * 1400`, `y = latitude(layer ?? 0)`.
     - **Phase 1 (connected islands, 450 steps):** latitude damping `0.018`, `x *= 0.999`, route spring `0.003 * log2(2 + weight)` (rest length `rA + rB + 75`), pairwise repulsion `0.48` (min dist `rA + rB + clearance + 10`).
     - **Phase 2 (offshore disconnected islands):** golden-angle search (`turn = π(3 - sqrt(5))`) + ray-circle push-out + `18 + unit * 42`.
     - **Phase 3 (foundation refinement, if connected foundations exist):** 450 steps of origin tether (`0.008`) + exponential shared-foundation attraction (`affinity = 1 - exp(-shared * strength / 4)`, `target = baseline * (1 - 0.5 * affinity)`, `scale = 0.025 / max(1, weight/2)`, cap `3 * max(1, strength)`) + SAT convex-hull coast separation (`gap = 8`, Andrew's monotone chain, 24-gon fallback). Followed by up to **250 finishing separation steps** until `maxShift <= 0.001`.
  5. **Centering & Sizing:** Recenter bounding box (including `footSea = 160` on south) to `(0, 0)`; `width = 2 * (max(|x| + radius) + 120)`, `height = 2 * (max(|y| + radius) + 120)`.

### 1.2 JS-vs-Rust Floating-Point Parity Rules
- `sin`, `cos`, `exp`, `log2`, `hypot`, `atan2` differ by up to 1 ULP across V8/JSC/libm, which compounds across 450–1150 layout iterations.
- **Test contract:** Parity tests for `map.json` MUST assert geometric tolerances (center distance, contour Hausdorff epsilon, zero coast overlap) rather than byte-identical floats. Pin pure-Rust `libm` if cross-platform Rust determinism (native vs WASM) is required.
- **Legacy CPU terrain modules (`terrain.ts`, `geology.ts`, `distance-field.ts`, `scanline-fill.ts`, `sea-stacks.ts`):** Zero runtime callers (superseded by WebGPU `islands`); **do not port to Rust**.

---

## 2. Dataset Storage, Atomic Publication, State & Cache

### 2.1 State Directory & `crates/foundry-paths`
- Root: `crates/foundry-paths` (`$FOUNDRY_ROOT/spyglass` or `~/.foundry/spyglass`), with optional read-only fallback to `~/.foundry/atlas/<id>`.
- Workspace ID: `sha256(realpath(root))[0..12]`.
- Layout under `<state-root>/<id>/`: `workspace.json` (v1), `lock` (PID lock with stale break), `apply/journal.json`, `plans/<hash16>.json`, `cache/` (v4), `.output.generations/<uuid>/`, and atomic relative symlink `output -> .output.generations/<uuid>`.

### 2.2 Dataset Output Tree (`DATASET_SCHEMA_VERSION = 5`) & Static Reader Inventory

| Output Path | Current Callers in `src/web/` & `src/cli/` | Full Parity Target? |
|---|---|---|
| `manifest.json` | Viewer, CLI, `check`, `export`, `serve` | **Yes** |
| `dependencies/inventory.json` | Visualization, Viewer | **Yes** |
| `modules/index.json`, `modules/<pkg>.json`, `modules/edges/<pkg>.json` | Viewer (Islands GPU), Lenses (`import-traffic`, `nesting`, `package-sizes`, `placement`, `domains`, `rules`) | **Yes** |
| `packages/<pkg>.json` (`SurfaceReport`) | CLI `report`, `plan`/`apply`, Lenses (`frequent-change`, `placement`, `rules`) | **Yes (all 25 fields)** |
| `internals/<pkg>.json` | Lenses (`file-roles`, `nesting`, `placement`, `proximity`, `responsibility-groups`) | **Yes (all 6 stages)** |
| `projections/dependency-graph.json` | Viewer, Visualization, `package-sizes` lens | **Yes** |
| `lenses/*.json` (all 10 lenses) | CLI `lens`, `check`, Viewer | **Yes** |
| `visualization/map.json` | Viewer (Islands GPU) | **Yes** |
| `workspace.json` | `proximity` lens (`evolution.couplings`), `plan`/`apply` | **Yes (full `WorkspaceReport`)** |
| `projections/{manifest,overview,package-roles,directions,boundaries,implementation-flow,behavior-flow,patterns}.json` | Emitted on disk (no current `src/web/` or `src/cli/` caller) | **Yes** |
| `packages/<pkg>.projection.json`, `concepts/index.json` | Emitted on disk (no current `src/web/` or `src/cli/` caller) | **Yes** |
| `history/{manifest,entities,timeline,snapshots/*,deltas/*}` | Optional `--history` | **Yes** |

### 2.3 Atomic Generation Swap & Cache v4
- **Publication (`directory-publication.ts`):** Stage into `output.tmp-<pid>` (hard-linking byte-identical files from previous generation) → move to `.output.generations/<uuid>` → create relative pointer symlink → atomic `rename` over `output` → retain **current + 1 previous** generation for in-flight readers; sweep dead-PID staging dirs before each scan.
- **Cache v4 (`semantics-cache.ts`):** Inline payload in `cache/packages/<encoded>[.local].meta.json`. Keyed by 16-char SHA-1 over stage closure versions + sources + (for workspace reports) UTC day + config + git evolution. Content-equivalence short-circuit refreshes metadata without rewriting unchanged reports.

### 2.4 `HostPorts` Seam (Two Real Adapters: Native CLI & Browser WASM)
- `FileSystemPort`: read/write atomic, walk/glob, symlink/rename/hardlink (native) vs in-memory VFS (WASM).
- `GitPort`: `rev-parse`, `log --numstat -M`, `ls-files`, `status --porcelain` (native) vs unavailable/no-op (WASM).
- `PathsPort`: delegates to `crates/foundry-paths` (native) vs virtual paths (WASM).
- `LockPort` + `ClockPort`: PID lock & UTC clock (native) vs no-op & injected clock (WASM/tests).

---

## 3. Clean-Code & Deep-Module Refactoring Blueprint (145 Flat Files → 9 Cohesive Modules)

Currently `apps/spyglass/src/lib/` puts **145 flat `.ts` files** in one directory alongside 4 subdirectories (`lenses/`, `render/`, `rewiring/`, `visualization/`), including ~19 shallow pass-through wrappers and 36 mechanical `*-types.ts` splits.

This target layout applies `$codebase-design` (deep modules, explicit seams) and `$clean-code` (single responsibility, clear domain grouping) and mirrors `crates/spyglass-core/src/` **1-to-1** so every TS module maps directly to its Rust replacement:

```text
apps/spyglass/src/lib/                 crates/spyglass-core/src/ (1-to-1 mirror)
├── index.ts                           ├── lib.rs
├── commands/                          ├── (crates/spyglass-cli/src/commands/)
│   ├── scan.ts, serve.ts, export.ts, check.ts
├── config/                            ├── config/
│   ├── policy.ts       (config.ts + PLACEMENT_POLICY + hardcoded cutoffs; prune anchors)
│   ├── workspace.ts    (spyglass-config.ts + config-worker.ts)
│   ├── facets.ts       (merge facet.ts + facet-cover.ts)
│   ├── domains.ts      (domain-declaration.ts)
│   └── rules.ts        (merge rule-declaration.ts + rules.ts)
├── discovery/                         ├── discovery/
│   ├── boundary.ts     (single EXCLUDED_DIRS, workspace decl, entrypoints)
│   ├── ignore.ts
│   ├── file-kind.ts
│   └── dependencies.ts (merge dependency-inventory* + dependency-graph* + usage)
├── extract/                           ├── (crates/spyglass-ts/src/ — FactExtractor seam)
│   ├── contract.ts, schema.ts         │   policy-free raw compiler facts ONLY
│   └── ... (deleted once spyglass-ts is default)
├── surface/                           ├── surface/
│   ├── dependencies.ts, gravity.ts (+ merge reachability.ts)
│   ├── boundary-interactions.ts, profile.ts, structural-pressure.ts
│   ├── opportunities.ts (+ intelligence.ts)
│   └── assemble.ts (+ merge fact-scope.ts, analyze.ts, workspace-surface.ts)
├── evolution/                         ├── evolution/
│   ├── git-history.ts, commits.ts, churn.ts, hotspots.ts
│   └── change-coupling.ts, change-radius.ts, evolutionary-pressure.ts
├── internals/                         ├── internals/
│   ├── index.ts (+ merge internal-analysis-types.ts)
│   ├── topology.ts, locality.ts, responsibilities.ts (pure sha256!)
│   ├── primitives.ts, composition.ts (split out of rewiring/facts.ts!)
│   └── rewiring/       (deferred/extended simulator + architecture-review)
├── workspace/                         ├── workspace/
│   ├── ingest.ts, graph.ts, dependency-graph-projection.ts
│   └── (deferred: concepts.ts, patterns.ts, unused projections)
├── concepts/                          ├── (deferred / feature-gated)
│   └── inventory, distribution, overlap, ownership, locality, recentering*
├── lenses/                            ├── lenses/
│   ├── mod.ts (in-memory over FactGraph/Dataset — drop disk re-read!)
│   └── file-roles, frequent-change, import-traffic, nesting,
│       package-sizes, placement, proximity, responsibility-groups,
│       domains, rules  (colocate tiny <40L *-types.ts into each lens file!)
├── operators/                         ├── operators/ (read-only) + TS Mutator edge
│   ├── registry.ts     (unify opportunities, operators, operator-catalog, rules)
│   ├── internalize-plan.ts, fold-plan.ts, validate.ts
│   ├── readiness.ts, codemod.ts (+ merge execution-plan.ts, codemod-types.ts)
│   └── apply/          (ts-morph mutator edge: apply, journal, edits, imports)
├── visualization/                     ├── visualization/
│   ├── file-placement.ts, contours.ts, foundations.ts, groups.ts
│   ├── geography.ts, affinity.ts, coast-collision.ts, prepare.ts
│   └── (archive/delete unused terrain, geology, distance-field, scanline-fill, sea-stacks)
├── dataset/                           ├── dataset/
│   ├── layout.ts, manifest.ts, reader.ts, state.ts (foundry-paths!)
│   ├── publication.ts, cache.ts, fingerprint.ts (+ merge dataset-current.ts)
│   ├── collection.ts (+ merge collection-types.ts)
│   └── history.ts, history-timeline.ts
└── render/                            └── (CLI formatting in crates/spyglass-cli)
```

### Concrete Shallow-File Deletions & Consolidations (Clean-Code Pass)
1. **Merge 19 shallow pass-through / micro-type files:** `analyze.ts` (21L), `workspace-surface.ts` (59L), `workspace-intelligence.ts` (27L), `execution-plan.ts` (32L), `facet-cover.ts` (7L), `short-hash.ts` (8L), `worker-runtime.ts` (12L), `anchors.ts` (24L), `dataset-current.ts` (37L), `scope.ts` (38L), `reachability.ts` (46L), `fact-scope.ts` (67L), plus mechanical 12–38L `*-types.ts` files (`import-traffic-types.ts`, `package-sizes-types.ts`, `file-roles-types.ts`, `collection-types.ts`, `internal-analysis-types.ts`, `dependency-inventory-types.ts`, `dependency-graph-types.ts`).
2. **Split 2 god files:** `types.ts` (2,835L → per-module domain types) and `rewiring/facts.ts` (extract `compositionRoot` out of the 5.1kL rewiring simulator so `file-roles` doesn't drag in rewiring!).
3. **Eliminate 2 `node:crypto` leaks:** Replace `createHash("sha256")` in `internal-responsibility.ts:1` and `rewiring/common.ts:1` with pure SHA-256 (`sha256.ts`).
4. **Consolidate 11 `file-map-*` / `browser-analysis*` adapters** (on `integrate-rust-wasm-engine`) into one deep `HostPorts` seam with two adapters (Native vs Browser Worker).
5. **Enforce dependency direction:** Update `apps/spyglass/.dependency-cruiser.cjs` to enforce acyclic module layers (`config` ← `discovery` ← `extract` ← `surface`/`evolution`/`internals` ← `workspace`/`lenses`/`visualization` ← `operators`/`dataset` ← `commands`).
