# Category 6 — Operators, Planning, Readiness & Mutators

> **Rust target:** Read-only planning & unified `OperatorRegistry` in `crates/spyglass-core/src/operators/`; **AST mutations stay isolated behind the `Mutator` seam on `ts-morph`** (Node/Bun native edge only).
> **TS source:** `operator-catalog.ts`, `operators.ts`, `operator-summaries.ts`, `plan.ts`, `fold-plan.ts`, `validate.ts`, `mutation-capabilities.ts`, `architectural-operator.ts`, `operator-decomposition.ts`, `operator-composition.ts`, `operator-plan*.ts`, `operator-readiness.ts`, `apply*.ts`, `internalize-*.ts`, `import-specifier.ts`, `working-tree.ts`, `codemod*.ts`, `dataset-current.ts`
> **Triage:** `plan.ts` (`internalize-symbol`), `fold-plan.ts`, `validate.ts`, `apply*`, `codemod*`, `dataset-current.ts` = **Core**. The ~12k LOC multi-operator `decomposition`/`composition`/`operator-plan` scaffolding for non-executable operators = **Speculative / Defer** (do not port to Rust until operators become executable).

---

## 1. Reconciling the 4 Overlapping Registries

Today, identical operations carry different names across 4 files. `crates/spyglass-core` MUST unify them into **one `OperatorRegistry`** keyed by canonical operator ID:

| Canonical ID (`OperatorRegistry`) | `opportunities.ts` | `operators.ts` (mutator) | `operator-catalog.ts` | `rule-declaration.ts` | Executable? |
|---|---|---|---|---|---|
| `"internalize"` | `"internalize-symbol"` | `"internalize-export"` | `"internalize"` | `"internalize"` | **Yes** (`ts-morph`) |
| `"fold-package"` | `"fold-package"` | `"fold-package"` | *(missing)* | *(future)* | Plan-only |
| `"preserve-boundary"` | `"preserve-shared-boundary"` | *(missing)* | `"preserve-boundary"` | *(future)* | Verify-only |
| `"move"` | *(missing)* | *(missing)* | `"move"` | *(future)* | No |
| `"rehome-concept"` | *(missing)* | *(missing)* | `"rehome-concept"` | *(future)* | No |
| `"rehome-behavior"` | *(missing)* | *(missing)* | `"rehome-behavior"` | *(future)* | No |
| `"redirect-dependency"` | *(missing)* | *(missing)* | `"redirect-dependency"` | *(future)* | No |

---

## 2. Read-Only Planning & Blocker Specifications

### 2.1 `internalize-symbol` Plan (`plan.ts`, `validate.ts`)
- **Opportunity gate:** `packagePublic && externalReferences + externalImportSites == 0`.
- **Route resolution (`resolveRoute`, `MAX_CHAIN_DEPTH = 16`):**
  1. Named `ExportDeclaration` in entrypoint → `"type-export"` / `"named-export"` / `"named-reexport"`; traces re-export chain up to 16 hops (stopping on cycles or reaching `declarationFile`).
  2. Declared directly in entrypoint (`declarationFile == entrypointFile && exportedName == name`) → `"named-export"` (root) or `"subpath-export"`.
  3. Star `ExportDeclaration` whose target exports symbol → `"star-export"`.
  4. Fallback → `"other"`.
- **All 9 Blockers (exact `reason` & status impact):**
  1. `"wildcard-exports"` (`unsupported`): any `exportSubpaths` contains `"*"`.
  2. `"unresolved-entrypoint"` (`unsupported`): declared entrypoint missing from program.
  3. `"no-public-route"` (`unsupported`): enumerable package, yet 0 resolved routes.
  4. `"star-export"` (`unsupported`): route uses `export *`.
  5. `"unrecognized-route"` (`unsupported`): route kind is `"other"`.
  6. `"namespace-import"` (`unsupported`): an internal module uses `import * as ns` on the entrypoint.
  7. `"internal-entrypoint-import"` (`unsupported`): internal star re-exporter of entrypoint; OR direct entrypoint imported internally by name; OR non-direct internal importer that is `default`, `reexport`, self-import, lacks named export in `declarationFile`, or `declarationFile` itself drops the export.
  8. `"internal-entrypoint-test-import"` (`unsupported`): internal importer of a non-direct route has `FileKind == "test"`.
  9. `"publishable"` (`blocked`): `package.json` has `"private": false`.
- **Status precedence:** `unsupported` > `blocked` > `ready`.
- **Predicted delta:** `{ exportedSymbols: -1, externallyUsedSymbols: 0, totalSymbols: 0, unusedExternalExports: -1 }` (zeroed if `unsupported`).
- **Validation (`validate.ts`):** Re-checks 6 preconditions + 16-char SHA-256 `planFingerprint`; mismatch → `status: "stale"`, blocker `"stale-plan"`.

### 2.2 `fold-package` Plan (`fold-plan.ts`)
- **Opportunity gate:** `consumerPackages == 1`.
- **All 4 Blockers:**
  1. `"destination-unresolved"` (`unsupported`): target consumer boundary fails to resolve.
  2. `"destination-mismatch"` (`blocked`): `dependencies.incoming[0].package != destination`.
  3. `"anchored-boundary"` (`blocked`): anchor targets package (prune candidate if `anchors` removed).
  4. `"unresolved-package-ownership"` (`unsupported`): not a named `"package"` boundary.
- **Metadata impacts:** Lists `source-manifest`, `source-tsconfig`, `consumer-dependency`, `project-reference`, and `workspace-entry` touches.

---

## 3. Authorization & 6-Part Fingerprint (`operator-readiness.ts`, `codemod.ts`)

Cheapest-first 3-step authorization (`authorizeMutationPlan`):
1. **Policy (`permits(rules, operators)`):** Every rule-nameable operator must be covered by a `permit` or `require` rule → else `refused-by-rule`.
2. **Executability:** Single operator, has `legacyOperatorId == "internalize-export"`, `ruleCanName`, saved plan `status == "ready"`, compiled `mutation` present, and every non-`verify-only` transformation is in `{"remove-export", "rewrite-reexport", "rewrite-import"}` → else `not-executable`.
3. **Readiness & Baseline (`assessOperatorPlanReadiness`):**
   - Verifies SHA-256 of all read/target files and absence of created files; checks plan consistency & DAG acyclicity; runs 12 constraint checks + capability matrix (`MUTATION_CAPABILITY_VERSION = 3`: `remove-export`, `rewrite-reexport`, `rewrite-import`, `verify-only`).
   - If zero blockers, executes baseline commands (`bun run test`, `bun run typecheck` or fallback `getPreEmitDiagnostics`, `CI=1`, `timeout = 600_000 ms`, `maxBuffer = 64 MiB`).
   - Status priority: `stale` > `unsupported` > `blocked` > `not-authorized` > `authorized`.
- **6-Part Authorization Fingerprint (`"auth:" + hash16([...])`):**
  Hashes `[planFingerprint, sourceFingerprint, capabilityFingerprint, verificationFingerprint, rollbackFingerprint, ruleFingerprint, schemaVersion(2), policyVersion(1)]`.
- Saved atomically at `<stateDir>/plans/<hash16(planId)>.json`.

---

## 4. Mutator Seam, Dataset Currency & Atomic Journaling (`apply*.ts`, `codemod-apply.ts`)

### 4.1 Dataset Currency (`dataset-current.ts`)
- Must be `"current"` before `plan` or `apply`: fresh `workspaceInputsHash` (SHA-1 of `[analysisFp, startOfUtcDay, configFp, evolutionFp, sourcesFp]`) equals `manifest.generation.inputs.hash`.

### 4.2 Apply Journal State Machine (`apply-journal.ts`, `schemaVersion = 1`)
- File: `<stateDir>/apply/journal.json` (`0o600`, atomic write + `fsync` + parent dir sync).
- Stores `{ schemaVersion, phase: "writing" | "verified", planId, site, startedAt, files: [{ file, mode, original (base64), originalHash, writtenHash }] }`.
- **Transitions:**
  1. Write `phase: "writing"` before touching any source file.
  2. Crash during `"writing"` → `check`, `plan`, and `scan` refuse; next `apply` verifies `sha256(original) == originalHash`, restores all written files, deletes journal, and returns `refused (pending-write)`.
  3. After writes + TS diagnostics (`0` new errors) + staged rescan + post-write baseline checks pass → atomically flip to `phase: "verified"`.
  4. Atomically swap staged dataset → delete saved plan record (if byte-identical) and delete journal. On swap failure, keep `phase: "verified"` journal so the next `scan` can finish publication.

### 4.3 Write & Rollback Safety (`apply.ts`, `working-tree.ts`, `import-specifier.ts`)
- Holds workspace state lock (`lockState`) for the entire operation.
- Refuses dirty target files (`git status --porcelain -z --untracked-files=all`), missing git on `--write`, symlinks, non-UTF-8/unfaithful round-trips (preserves UTF-8 BOM), and TOCTOU disk hash drift (`staleBeforeWrite`).
- `import-specifier.ts` preserves existing relative specifier style (`extensionless | js | ts`) when repointing internal imports.
- **Any** error or failed post-write check restores every written file byte-for-byte with original POSIX mode (`restoreWritten`) and discards the staged dataset.
