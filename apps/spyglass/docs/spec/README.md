# Spyglass — Complete Categorical Specification & Rust Core Blueprint

> **Purpose:** Single, printable source of truth capturing everything Spyglass (`apps/spyglass/src/lib/`, 226 files / 86,948 LOC) computes, with sane defaults, clean-code seams, and a direct 1-to-1 blueprint for `crates/spyglass-core` + `crates/spyglass-ts`.
> **Baseline:** `main` (`90dac74ac`) cross-checked against `integrate-rust-wasm-engine` (`f9096f6e1`) and [CONTEXT.md](../../CONTEXT.md).

---

## 1. Domain Vocabulary (4-Term Split)

To eliminate overloading of the word "rule", Spyglass separates four concepts (now reflected in [CONTEXT.md](../../CONTEXT.md)):

| Term | Meaning | Where it lives in the Rust architecture |
|---|---|---|
| **Fact** | Policy-free raw observation extracted from source files, the TypeScript type checker, manifests, or Git log. | Emitted across the `FactExtractor` seam by `crates/spyglass-ts` (`ts-rust`) and `HostPorts::git`. |
| **Policy** | Built-in analytical thresholds, gates, weights, and classification criteria (versioned; never declared by a workspace). | Unified in `crates/spyglass-core/src/config/policy.rs` (replaces `config.ts` v27 + ~20 scattered hardcoded cutoffs + `PLACEMENT_POLICY`). |
| **Lens** | Pure read-only derivation over the dataset (and optionally declared `domains` or `rules`) producing views, labels, and measures. | Evaluated in memory in `crates/spyglass-core/src/lenses/` (zero disk re-reads). |
| **Rule** | Workspace-declared `{ operator, subject, effect }` constraint in `.foundry/spyglass/` (`permit` or `require`). | Evaluated in `crates/spyglass-core/src/lenses/rules.rs` and `operators/readiness.rs` against the unified `OperatorRegistry`. |

---

## 2. Printable Spec Chapters (7 Categories)

| Chapter | Scope | Target Rust Crate / Module | Status |
|---|---|---|---|
| [01 — Discovery, Extraction & `FactExtractor` Seam](./01-extraction-and-facts.md) | Workspace discovery, `.gitignore`, `file-kind`, package-local & workspace compiler facts, `local-complexity`, references, `bun.lock` graph, policy-free `FactExtractor` seam | `crates/spyglass-ts` + `crates/spyglass-core/src/discovery/` | **In Scope** |
| [02 — Surface, Graph, Pressure, Evolution & Collections](./02-surface-graph-and-evolution.md) | Dependencies, 7 shape signals, Kosaraju gravity, boundary interactions, 7 profile signals, structural pressure, opportunities, git churn/hotspots/coupling/radius, evolutionary pressure, history checkpoints, collections | `crates/spyglass-core/src/{surface,evolution,history,collections}/` | **In Scope** |
| [03 — Package Internals (6-Stage Pure Pipeline)](./03-package-internals.md) | Internal topology (9 roles, high-fan cutoff), symbol locality, union-find responsibilities, primitive conventions (14 roles), `compositionRoot`, rewiring simulator, architecture review | `crates/spyglass-core/src/internals/` | **In Scope (all 6 stages)** |
| [04 — Concepts, Recentering & Workspace Intelligence](./04-concepts-and-workspace-intelligence.md) | Workspace ingestion, workspace graph (Brandes betweenness, seams, corridors), all 9 projections, concept inventory/overlap/ownership/locality, recentering/scenarios/review, workspace concepts & patterns | `crates/spyglass-core/src/{concepts,workspace}/` | **In Scope** |
| [05 — Lenses, Domains, Rules & `check`](./05-lenses-domains-and-rules.md) | `.foundry/spyglass/` config schema, `facet` & `covers()`, all 10 lenses with exact formulas & tie-breakers, `check` exit codes (`0`/`1`/`3`) | `crates/spyglass-core/src/{config,lenses}/` | **In Scope** |
| [06 — Operators, Planning, Readiness & Mutators](./06-operators-planning-and-mutators.md) | Unified `OperatorRegistry` (reconciling 4 registries), `internalize-symbol` (9 blockers) & `fold-package` (4 blockers) plans, composition/decomposition, 3-step authorization + 6-part fingerprint, dataset currency, atomic apply journal & `ts-morph` Mutator seam | `crates/spyglass-core/src/operators/` + TS `ts-morph` Mutator edge | **In Scope** |
| [07 — Visualization Geometry, Storage & Refactor Blueprint](./07-visualization-and-module-refactor.md) | Viewer/CLI reader inventory, active layout/KDE/foundation/SAT pipeline, atomic symlink publication, cache v4, `foundry-paths`, `HostPorts` seam, and 145-file flat `src/lib/` refactoring map | `crates/spyglass-core/src/{visualization,dataset}/` + `crates/spyglass-cli` | **In Scope** |

> **Print all chapters in order:**
> `cat apps/spyglass/docs/spec/README.md apps/spyglass/docs/spec/0*.md`

---

## 3. Target Rust Architecture & Seams

```text
  Host Adapters: crates/spyglass-cli (native)  |  crates/spyglass-wasm (browser worker)
                                   │  Seam 1: HostPorts (fs · git · paths · lock · clock)
                                   ▼
 ┌───────────────────────────────────────────────────────────────────────────────┐
 │  crates/spyglass-core  (100% pure Rust, zero I/O, unsafe_code = "deny")       │
 │  • Single Canonical Fact Graph (eliminates 4 chained JSON world models)       │
 │  • Single Versioned Policy Catalog (all ~150 thresholds & regexes in 1 place) │
 │  • Core Reducers: surface, evolution, internals (1–4 + compRoot),             │
 │                   workspace graph, all 10 lenses, visualization layout        │
 └─────────────────────────────────┬─────────────────────────────────────────────┘
                                   │  Seam 2: FactExtractor (raw compiler facts ONLY)
                                   ▼
 ┌───────────────────────────────────────────────────────────────────────────────┐
 │  crates/spyglass-ts  (ts-rust / goport_core, rebased from f9096f6e1)          │
 │  • Syntax + binding + TypeChecker facts ONLY (zero Spyglass heuristics)       │
 │  • Future non-TS languages (e.g., Tree-sitter) plug into this same seam       │
 └───────────────────────────────────────────────────────────────────────────────┘
  Edge only: ts-morph stays isolated behind the Mutator seam for `apply --write`.
```

---

## 4. Sane Defaults Summary (Unified Policy Catalog)

Consolidates `config.ts` (`v27`), `lenses/placement-types.ts`, and ~20 inline constants into one spec:

| Area | Key Defaults | Previously Scattered? |
|---|---|---|
| **Workspace Discovery** | `EXCLUDED_DIRS` (9 dirs incl. `storybook-static`), `FIXTURE_DIR = "test/fixtures"`, `technicalRoots = ["src", "source", "lib"]` | Yes (`fold-plan.ts` omitted `storybook-static`; duplicated in `extract.rs`) |
| **Dependencies & Profile** | `highShare = 0.8`, `distributedMaxShare = 0.5`, `distributedMinConsumers = 3`, `highFanIn = 4`, `highFanOut = 6`; `surfaceHeavy`: `>= 20` pub & `<= 0.25` util | In `config.ts` |
| **Structural Pressure** | `surface`: `>= 50` pub, `<= 0.25` util, `>= 0.8` primary; `integration`: `fanOut >= 3`, `reach >= 0.1`, `outSites >= 50`; `centralization`: `fanIn >= 3`, `inRefs >= 100`, `destConc >= 0.2`; `internal`: `depthDelta >= 10`, `topFanIn >= 20`, `>= 3` fns w/ `cf >= 6` | In `config.ts` |
| **Evolution & Hotspots** | `windowDays = 365`, `maxCodeFilesPerCommit = 40`, `configSweepMinPackages = 5`, `MAX_PAIRED_FILES_PER_COMMIT = 200`; hotspots: `source`, `commitP >= 0.9`, `(maxCF >= 6 \|\| maxNest >= 4 \|\| (totalCF >= 15 && fns >= 5))`; coupling: `>= 3` commits & `(cond >= 0.5 \|\| jaccard >= 0.3)`; evo support: `>= 10` commits | `MAX_PAIRED_FILES_PER_COMMIT = 200` was hardcoded in `change-coupling.ts` |
| **Internals** | `highFan = max(3, p90)`, `dominantShare = 0.6`, `significantShare = 0.1`, `minConsumers = 2`, `dedicatedRoleShare = 0.8`, `hub = {4 syms, 2 resps}`, `utility = {<= 15 stmts, >= 2 consumers}`, `compositionRoot = {>= 3 resps, <= 3 exports, >= 2 wiringSites, >= 2 wiredResps}` | 7 `NAMING_HINTS` regexes hardcoded in `primitive-convention.ts`; `node:crypto` in 2 files |
| **Lenses** | `placement.dominantShare = 0.6`, `frequent-change`: `source` & `p >= 0.9`, `responsibility-groups`: `log1p(edges) + log1p(flow)`, `gain > 1e-12`, `proximity.close`: `>= 2` components | `PLACEMENT_POLICY` in `placement-types.ts`; modularity constants inline |
| **Visualization** | `policyVersion = 6`, `islandClearance = 45`, `foundationInfluence = 1` (max `4`), `relianceAttenuation = 0.45`, KDE grid `112×112` thresholds `[0.18, 0.5, 1.8]`, `450` settle + `450` foundation + `250` SAT (`gap = 8`) steps | Scattered across 8 files in `visualization/` |
| **Config & Rules** | `history = { checkpoints: 12, every: 100, range: "1y", strategy: "monthly" }`, `MAX_NESTING = 64`, `MAX_CHAIN_DEPTH = 16`, `aliasMaxHops = 32`, `CONFIG_TIMEOUT_MS = 30_000`, `COMMAND_TIMEOUT_MS = 600_000` | Scattered across 6 files |

---

## 5. Static Reader Audit Summary (`src/web/` & `src/cli/`)

The static audit inspected only callers inside `apps/spyglass/src/web/` and `apps/spyglass/src/cli/`. It does **not** remove any output — every output below remains part of Spyglass's full parity target unless explicitly deprecated:

- **Directly read by `src/web/` or `src/cli/` today:**
  - `manifest.json`, `dependencies/inventory.json`, `modules/{index,<pkg>,edges/<pkg>}.json`, `packages/<pkg>.json` (SurfaceReport, incl. `--density expanded`), `internals/<pkg>.json`, `projections/dependency-graph.json`, all 10 `lenses/*.json`, `visualization/map.json`, `workspace.json` (`evolution.couplings` + `plan`/`apply`).
- **Emitted to disk / exported via `src/lib/` (no current caller in `src/web/` or `src/cli/` — still part of full parity):**
  - `concept-recentering` + `miscentering` + `scenarios` + `impact` + `review` (~7,011 LOC inside `SurfaceReport`)
  - `workspace-concepts` + `workspace-patterns` + 8 additional `projections/*.json` + `packages/<pkg>.projection.json` + `concepts/index.json` (~7,600 LOC)
  - `architecture-review` + full `rewiring/*` scenario simulator (~6,500 LOC inside `PackageInternals`)
  - Multi-operator `operator-decomposition` / `operator-composition` / `operator-plan` (~11,500 LOC)
  - `history/{timeline,snapshots,deltas}` (optional `--history`)
  - CPU terrain/geology/sea-stacks visualization helpers (`1,453 LOC`)

---

## 6. Direct Rust Build Order

1. **Land & modularize `crates/spyglass-ts`** (`ts-rust` / `goport_core @ 91f3d021`) under `unsafe_code = "deny"` as the semantic extraction adapter.
2. **Port `crates/spyglass-core` with full parity** (Discovery → Surface + Evolution + Concepts + Recentering → Package Internals Stages 1–6 → Workspace Graph + Concepts/Patterns + Projections → All 10 Lenses → Operators → Visualization Layout → Dataset pipeline), verifying parity against untouched TS `apps/spyglass/src/lib/`.
3. **Wire native CLI (`crates/spyglass-cli`) and WASM (`crates/spyglass-wasm`) host adapters** over `HostPorts` and `crates/foundry-paths`.
