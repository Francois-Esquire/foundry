# Category 5 — Lenses, Domains, Rules, Configuration & `check`

> **Rust target:** `crates/spyglass-core/src/lenses/` + `crates/spyglass-core/src/rules/` (pure Rust, zero disk I/O)
> **TS source:** `apps/spyglass/src/lib/lenses/*`, `spyglass-config.ts`, `domain-declaration.ts`, `rule-declaration.ts`, `rules.ts`, `facet.ts`, `facet-cover.ts`, `check.ts`
> **Triage:** **Core** (all 10 lenses + `check` actively power the CLI, Viewer, and CI rule gates).

---

## 1. Configuration Loading & Schema

### 1.1 Discovery & Symlink Guards (`spyglass-config.ts`, `config-worker.ts`)
1. **Directory precedence:** `.foundry/spyglass/` first, fallback `.foundry/atlas/`.
2. **Symlink refusal:** Reject if `.foundry` or the selected config dir is a symlink (`lstat.isSymbolicLink()`).
3. **Legacy conflict guard:** If a config directory exists AND root `foundry.config.json` contains a `"semantics"` key, fail with a migration error.
4. **File walk:** Recursive over config directory; skip entries starting with `_`, `.`, or named `node_modules`; keep files with extensions `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs` excluding `/\.d\.(?:ts|mts|cts)$/`. Sort lexicographically by UTF-16 code unit.
5. **Evaluation (HostPort):** Executed in an isolated Bun worker (`CONFIG_TIMEOUT_MS = 30_000`, `SIGKILL`, `maxBuffer = 16 MiB`). Each file must default-export a plain object.
6. **Single-owner merge:** Every top-level key (`domains`, `exclude`, `history`, `rules`) may be declared in **at most one** config file; duplicate keys fail.
7. **Legacy JSON fallback:** If no config directory exists and `foundry.config.json#semantics` exists, reject removed keys (`output`, `roots`) and allow only `exclude` and `history`.

### 1.2 Defaults & Settings (`DEFAULT_CONFIGURATION`)

```json
{
  "domains": [],
  "exclude": [],
  "history": {
    "checkpoints": 12,
    "every": 100,
    "range": "1y",
    "strategy": "monthly"
  },
  "rules": []
}
```

- `exclude`: workspace-relative directories normalized by stripping leading `(?:./)+` and trailing `/+`; reject empty, leading `/`, `\`, or segments `""`, `"."`, `".."`.
- `history`: `checkpoints >= 1` (int), `every >= 1` (int), `range` = `"all"` or `/^(\d+)([ymd])$/`, `strategy` ∈ `"monthly" | "evenly-spaced" | "every-n-commits"`.
- Unknown keys are rejected (`z.strictObject`).

### 1.3 Facet Grammar & `covers()` (`facet.ts`, `facet-cover.ts`)

Validation order for a **Facet** (`path` or `path#symbol`):
1. Non-empty, trimmed (`facet.trim() === facet`), no `\`.
2. Relative: no leading `/`, no Windows drive prefix (`/^[A-Za-z]:/`).
3. No glob/negation characters: `!/[*?]|^!/`.
4. Split on `#` → at most one `#`; if `#` present, `path` must be non-empty.
5. Every `/`-split path segment must satisfy `seg !== "" && seg !== "." && seg !== ".."`.
6. If `symbol` present: must match `/^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*$/u`.

Exact segment-based coverage:
```rust
pub fn covers(facet: &str, place: &str) -> bool {
    if facet.contains('#') {
        facet == place
    } else {
        let path = place.split('#').next().unwrap_or(place);
        path == facet || path.starts_with(&format!("{facet}/"))
    }
}
```

### 1.4 Domain Declarations (`domain-declaration.ts`)
- `name`: `/^[a-z][a-z0-9-]*$/`, **globally unique** across the entire nested tree.
- `facets?`: array of unique `Facet` strings within the domain.
- `domains?`: recursive nested child domains; max nesting depth **`MAX_NESTING = 64`**; reject cycles and duplicate object references.
- Every domain must declare at least one `facet` or one nested `domain`.
- `reason?`: non-empty, trimmed string.
- `weight?`: number in `[0, 1]` — **unused in all derivations** (prune candidate; currently echoed in `domains` lens only).

### 1.5 Workspace Rules & Permissions (`rule-declaration.ts`, `rules.ts`)
- Schema: `{ operator: "internalize", subject: Facet, effect: "permit" | "require" }` (strict object).
- **Duplicate/redundancy rejection:** Keyed by `"{operator}\n{subject}"`. Identical `(operator, subject)` pairs fail (same effect → duplicate; mixed `permit`/`require` → redundant because `require` implies `permit`). Overlapping hierarchical paths are allowed.
- **`permits(rules, operators)`:**
  - `placeOf(op)`: `"symbol"` → `subject.symbolId`; `"concept" | "behavior"` → `subject.conceptId`; else `None`.
  - Skips operators not named by `RULE_OPERATORS`.
  - Matches every rule index where `rule.operator == op.kind && covers(rule.subject, place)` (both `permit` and `require` permit).
  - Returns `{ permitted: [{ operatorId, place, rules: indices }], refused: [{ operator, operatorId, place? }] }`.
- **Fingerprint:** `sha256(JSON.stringify(canonicalRules(rules)))[0..16]` where canonical keys are `{ effect, operator, subject }`.

---

## 2. Lens Engine & Shared Primitives (`lenses/`)

### 2.1 Execution Order & Seam Refactor
Execution DAG order:
1. `file-roles` → 2. `frequent-change` → 3. `import-traffic` → 4. `nesting` → 5. `package-sizes` → 6. `placement` → 7. `proximity` → 8. `responsibility-groups` → 9. `domains` (`consumes: ["placement"]`) → 10. `rules`.

**Seam improvement for `crates/spyglass-core`:** Current TS `lenses/run.ts` re-reads JSON files from disk via `DatasetTransport`. In Rust, lenses evaluate **directly over the in-memory `FactGraph` / `Dataset`** with zero disk I/O and no separate `read()` / `derive()` transport split.

### 2.2 Shared Path & Place Helpers
- `WORKSPACE_ROOT = "."`
- `folderOf(path)`: prefix before last `/`, or `"."`.
- `directoryDistance(a, b)`: `segs(a).len() + segs(b).len() - 2 * common_prefix_len`, with `segs(".") = []`.
- `rootRelative(root, module)`: `module` if `root` is `""` or `"."`, else `"{root}/{module}"`.
- `rootRelativeFolder(root, dir)`: if `dir == "."`, return `"."` (if `root == ""`) else `root`; otherwise `rootRelative(root, dir)`.
- `kindOf(facet, places)`:
  - Contains `#` → `"symbol"` if in `places.symbols`, else `None`.
  - Else strict priority: `packages` → `"package"`, `files` → `"file"`, `folders` (all non-`.` ancestor folders of files) → `"folder"`, else `None`.
- `byId(a, b)`: **UTF-16 / ASCII code-unit ordering** (`a < b ? -1 : a > b ? 1 : 0`), NOT locale collation (exception noted in Lens 8).

---

## 3. All 10 Lenses — Exact Specifications

### Lens 1: `file-roles` (schema `v1`, settings `[]`)
- **Inputs:** Package internals (`primitives.modules`, `rewiring.composition`, `topology.{modules, roles, summary.highFanCutoff.fanIn}`).
- **Classification priority (first match wins):**
  1. `compositionRoot == true` → `"junction"`
  2. No primitive evidence → omitted (`None`)
  3. `evidence.composition.scopes == "mixed-scope"` → `"mixed"`
  4. `localGroups == 0 && (crossResponsibility + packageWide) > 0` → `"commons"`
  5. `symbols > 0 && unresolvedSymbols == symbols` → `"unknown"`
  6. Otherwise → omitted (`None`)
- Also emits per module: `fanIn`, `highFanIn` (`roles.contains("high-fan-in")`), `module` (`rootRelative`), and per package: `highFanInCutoff`.
- **Sort:** `packages` by `byId(id)`; `modules` by `byId(module)`; `missing` by code-unit order.

### Lens 2: `frequent-change` (schema `v1`, settings `[]`)
- **Inputs:** Complete packages' `churn` reports + built-in policy gate (`ANALYSIS_CONFIG.hotspots`):
  - `eligibleKinds = ["source"]`
  - `minCommitPercentile = 0.9`
- **Derivation:** Unavailable churn → `missing`. Otherwise filter `eligibleKinds.contains(file.kind) && file.rank.commitPercentile >= 0.9`.
- **Sort:** `missing`, `packages`, `files` all by `byId`.

### Lens 3: `import-traffic` (schema `v1`, settings `[]`)
- **Inputs:** `moduleIndex` (`id -> package`) + `moduleEdgeShards` (`source -> target`).
- **Derivation:** Ignore unresolved endpoints and same-package edges (`from == to`). Group by `(from, to)` collecting unique `consumerFiles` (`source`) and `supplierFiles` (`target`).
- **Sort:** `pairs` by `(from, to)` code-unit; file arrays by code-unit.

### Lens 4: `nesting` (schema `v1`, settings `[]`)
- **Inputs:** `moduleIndex`, complete packages (`id, path`), package internals `topology.{directories, regions, seams}`.
- **Derivation:**
  - Build folder ancestor chains up to `.` (include `.` iff workspace root itself is a package).
  - Increment `fileCounts.direct` on each file's immediate folder and `fileCounts.descendant` on its folder and all ancestors; materialize empty package roots too.
  - Attach `package` (nearest ancestor package root), `packageRoot: bool`, `parent`, and `pathRegion` (from `topology.directories`).
  - Flatten `pathRegions` and `seams`.
- **Sort:** `folders` by `byId(id)`; `pathRegions` by `(package, id)`; `seams` by `(package, from, to)`.

### Lens 5: `package-sizes` (schema `v1`, settings `[]`)
- **Inputs:** `dependencyGraph.nodes` (`id, analyzed, layer`) + `moduleIndex` (`package, fileKind`).
- **Derivation:** Tally each module into `{ config, other, source, story, test, unknown }` (`fileKind ?? "unknown"`) plus `total`, emitting one row per graph node.
- **Sort:** `packages` by `byId(id)`.

### Lens 6: `placement` (schema `v1`, settings `[]`)
- **Policy constant (currently outside `config.ts` — unify into Policy Catalog):** `PLACEMENT_POLICY.dominantShare = 0.6`.
- **Inputs:** `moduleIndex`, internals `topology.{consumedSurface, directories, modules, policy.technicalRoots}`, package reports `dependencies.{primaryConsumer, shapeSignals}` and `symbols`.
- **Consumer attribution:**
  - Eligible symbols: `exported == true` and `declarationFile` is a `"source"` module in `topology.modules`.
  - From `symbol.consumerModuleUsage` (`references > 0`): unindexed → `unindexed`; non-`"source"` → ignored; same package → `home`; other package → `away[pkg]`.
  - From `topology.consumedSurface`: add `rootRelative(pkg.root, consumer.module)` to `home`.
- **Aggregation across 4 levels:** `symbol` (`isInside = false`), `file` (`m == file`), `folder` (directories excluding `.` and `technicalRoots`, `m.startsWith(folder + "/")`), `package` (`isInside = true`, so `home` is always empty).
- **Labeling formula:**
  - Remove `isInside(m)` from `home`. Sort `away` by `modules.len() DESC, byId(package) ASC`.
  - `total = home.len() + sum(away[i].modules.len())` (`unindexed` excluded from denominator).
  - `total == 0` → `"unconsumed"` (counted, not emitted).
  - `away[0].len() / total >= 0.6` → `{ label: "departs", toward: away[0].package }`.
  - `home.len() / total >= 0.6` → `{ label: "fits" }`.
  - Else → `{ label: "spread" }`.
  - **Emission filter:** Emit into `places` **only if `away.len() > 0`** (purely internal items increment `counts[level].fits` only).
- **Sort:** `packages` by `byId(id)`; `places` by `(place, level, package)`.

### Lens 7: `proximity` (schema `v1`, settings `[]`)
- **Inputs:** `workspaceReport.evolution.couplings` + internals `responsibilities.{modules, regions, relationships}`.
- **Filter:** Only `context == "source-source"` co-change pairs.
- **Derivations:**
  1. **`apart.files`:** Modules where `pathAgreesWithRegion == false` and `region` has `dominantDirectory`; emit `distance = directoryDistance(folder, responsibilityFolder)`.
  2. **`apart.coChanges`:** Source-source pairs with `directoryDistance(folderOf(left), folderOf(right)) > 0`.
  3. **`close`:** Undirected `related` region pairs = `responsibilities.relationships` ∪ same-package `source-source` co-changes across distinct regions. Group modules by folder; compute connected components of the folder's regions under `related`. Emit folder iff `components.len() >= 2`.
  4. **`packages`:** Count of `region == None` (`unresolved`) per package.
- **Sort:** `apart.files` by `byId(file)`; `apart.coChanges` by `byId(id)`; `close` by `byId(folder)`; `packages` by `byId(id)`.

### Lens 8: `responsibility-groups` (schema `v2`, settings `[]`)
- **Inputs:** Internals `responsibilities.{regions, relationships}` + `topology.modules` (`id, fanIn`).
- **Algorithm:**
  1. Sort regions by `localeCompare(id)` *(parity note: normalize to `byId` in Rust or keep explicit compatibility check — `responsibility:<hex>` IDs are lowercase ASCII so both orders match!)*.
  2. Undirected edge weight (`from != to`):
     $$w = \ln(1 + \text{moduleEdges}) + \ln(1 + \text{symbolFlow})$$
     Symmetrize into `weights[i][j]`, accumulate node `strength[i]` and `total` (sum of undirected edge weights). Keep `originalWeights`.
  3. **Greedy modularity merge:** While `total > 0`, pick pair `(a, b)` with `b > a` and `weights[a][b] > 0` maximizing:
     $$\Delta Q = \frac{w_{ab}}{\text{total}} - \frac{\text{strength}_a \cdot \text{strength}_b}{2 \cdot \text{total}^2}$$
     Stop if max $\Delta Q \le 10^{-12}$ (strict `>`). Merge `b` into `a`, summing row/col weights.
  4. Singletons → `independent`. Multi-member groups:
     - `id = "responsibility-group:" + sha256(sortedIds.join("\n"))[0..12]` (pure SHA-256 — remove `node:crypto`).
     - `anchor` = member maximizing $\sum_{j \in G} \text{originalWeights}[i][j]$ (tie-break by `id`).
     - `anchorModule` = highest `fanIn` module in `anchor` (tie-break `byId`), `rootRelative`.
     - `modules` = deduplicated `rootRelative` modules across all member regions, sorted `byId`.
- **Sort:** `packages` by `byId(id)`.

### Lens 9: `domains` (schema `v1`, consumes `["placement"]`, settings `["domains"]`)
- **Short-circuit:** If `domains.is_empty()`, return `{ domains: [], placements: [] }`.
- **Flatten:** DFS preorder yielding `{ declaration, facets, parents: [root, ..., parent] }`.
- **Domain matching:** Classify each facet via `kindOf` into `places` (matched) or `unmatched`.
- **Membership:** `domainsOf(place)` = deduplicated sorted union of `[...parents, name]` for every domain having any facet covering `place`.
- **Relabeling:** For each entry in `placement.places` whose `domainsOf(place)` is non-empty:
  - Count `sharing` = away modules whose `domainsOf(module)` intersects `own`; collect `sharedDomains`.
  - `domainLabel`: `"fits"` if `placementLabel == "fits"`; else `"shares-domain"` iff `away.total > 0 && away.shared == away.total && away.unindexed == 0`; else keep `placementLabel`.
- **Sort:** `domains` by `byId(name)`; `placements` by `(place, level, package)`.

### Lens 10: `rules` (schema `v1`, settings `["rules"]`)
- **Short-circuit:** If `rules.is_empty()`, return empty `{ missing, rules, unmatched, violations }`.
- **`meets(subject, pkgRoot)`:** `true` if `pkgRoot` is `""` or `"."`; else `covers(subject, pkgRoot) || covers(pkgRoot, subject.split('#')[0])`.
- **Derivation:** For each `[index, rule]`:
  - `kindOf(rule.subject, places) == None` → record `index` in `unmatched`.
  - If `rule.effect != "require"`, continue.
  - For each package meeting `rule.subject`: if `status == "failed"` → add `{ package, rule: index }` to `missing`; else for every `internalize-symbol` opportunity where `covers(rule.subject, opp.place)`, emit `{ opportunity, package, place, plan?, rule: index }` to `violations`.
- **Sort:** `missing` by `(rule, byId(package))`; `violations` by `(rule, byId(place), byId(package))`.

---

## 4. `check` Command & Exit Codes (`check.ts`, `cli/spyglass.ts`)
1. Load saved dataset; refuse if `apply/journal.json` exists (`refuseUnfinishedApply`).
2. Read `manifest` and `lenses/rules.json`.
3. Outcome & CLI exit code precedence:
   - `lens.missing.len() > 0` → `"incomplete"` → exit **`1`**
   - `lens.violations.len() > 0` → `"violations"` → exit **`3`**
   - Otherwise → `"clean"` → exit **`0`**
   - Bad CLI args → exit **`2`**; `SIGINT` → **`130`**; `SIGTERM` → **`143`**.
