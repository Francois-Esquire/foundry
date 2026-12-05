# Category 1 — Discovery, Compiler Fact Extraction & `FactExtractor` Seam

> **Rust target:** `crates/spyglass-ts` (rebased from `integrate-rust-wasm-engine` `f9096f6e1`) + `crates/spyglass-core/src/discovery/`
> **TS source:** `boundary.ts`, `ignore.ts`, `file-kind.ts`, `semantics-discover.ts`, `package-local.ts`, `project.ts`, `symbols.ts`, `scope.ts`, `module-roles.ts`, `local-complexity.ts`, `usage.ts`, `reference-index.ts`, `references.ts`, `outgoing-imports.ts`, `fact-scope.ts`, `semantics-stages.ts`, `semantics-fingerprint.ts`, `dependency-inventory.ts`, `dependency-graph.ts`, `dependency-usage.ts`
> **Triage:** **Core** (foundation of every scan across CLI and Browser WASM).

---

## 1. Workspace Discovery & Boundary Rules

### 1.1 Built-in Directory & File Exclusions
- **`EXCLUDED_DIRS`** (`boundary.ts`):
  `["node_modules", "dist", "build", "out", "coverage", ".next", ".turbo", ".cache", "storybook-static"]`
  *(Refactor note: consolidate `fold-plan.ts`'s `SKIP_DIRS` [which omits `storybook-static`] and `dependencies.ts`'s regex copy into this single constant.)*
- **`GENERATED_DIRS`** (`semantics-discover.ts`): `EXCLUDED_DIRS ∪ {".foundry"}`.
- **`FIXTURE_DIR`**: `"test/fixtures"`.
- **TS source predicate**: matches `/\.tsx?$/` AND `!endsWith(".d.ts")`.
- **Glob excludes** (`project.ts`): `**/<EXCLUDED_DIRS>/**`, `**/test/fixtures/**`, `**/*.d.ts`, `**/*.config.{ts,tsx,mts,cts}`, plus `.gitignore` filtering.

### 1.2 Workspace Declaration Resolution (`boundary.ts`)
Resolution order at workspace `root`:
1. **`pnpm-workspace.yaml`** (if present): parse YAML; if object contains `"packages"`, require `string[]` (throw on invalid YAML or non-string list); if `"packages"` key absent, fall through to step 2.
2. **`package.json#workspaces`** (if present): accept `string[]` or `{ packages: string[] }`.
3. **Standalone fallback** (`semantics-discover.ts`): if neither exists, treat `root` itself (`rel = ""`) as a single candidate unit (`declarationSource: "package.json"` if analyzable or skipped as `"analysis unsupported"`).

- **Pattern normalization:** Drop negation patterns starting with `"!"`; normalize remaining entries by stripping leading `(./)+` and trailing `/+` (reject empty, leading `/`, `\`, or `""`/`"."`/`".."` segments).
- **Pattern expansion (`expandPattern`):** If no `*`, exact path; if `*` present, take prefix before first `*` and list immediate child directories.

### 1.3 Gitignore Evaluation (`ignore.ts`)
- Hierarchical `.gitignore` rooted at `root`, memoized per path and per directory.
- `ignores("") == ignores("/") == false`.
- Short-circuit: if parent dir is ignored (`ignores(parent + "/")`), child is ignored (cannot unignore inside an ignored dir).
- Otherwise walk upward from `parent` to `""`; first `.gitignore` matching ignored or unignored decides.

### 1.4 Unit Inspection Order & Skip Reasons (`semantics-discover.ts`)
For each discovered relative path `rel`:
1. Record `excludedSeen` if `config.exclude.contains(rel)`.
2. `basename(rel)` in `GENERATED_DIRS` or starts with `.` → skip `"generated output"`.
3. `ignorer.ignores("{rel}/")` → skip `"gitignored"`.
4. `config.exclude.contains(rel)` → skip `"excluded"`.
5. Missing `<rel>/package.json` or empty/missing `name` → skip `"no package manifest"`.
6. Recursive DFS finds no non-`.d.ts` `.ts/.tsx` file (skipping `GENERATED_DIRS`, dotfiles, and nested `package.json` dirs in standalone mode) → skip `"analysis unsupported"`.
7. Otherwise emit analyzable `SemanticsWorkspaceUnit`.
- Sort: `units` by `(id, path)`; `skipped` by `path`.

### 1.5 Entrypoints, `exportSubpaths`, & Specifier Classification (`boundary.ts`)
- **`pickTsTarget(value)`**: string matching `isTsSource` → return; object → recurse condition keys in priority `["import", "default", ...remainingKeys]`, first match wins.
- **`packageEntryTargets(pkg, dir)`**:
  1. If `pkg.exports` is string or object: resolve subpaths (`"." -> ""`, `"./foo" -> "foo"`) or root condition map (`""`). **Does NOT fall back** to `module`/`main` if `pkg.exports` is declared without TS targets.
  2. Else fallback order: `[pkg.module, pkg.main, "src/index.ts"]` — first `isTsSource` that exists on disk (`pkg.types` is not checked).
- **`boundaryEntrypoints`**: skips wildcard entries containing `*`; emits `{ entrypoint: subpath == "" ? name : "{name}/{subpath}", file }` sorted by `entrypoint`.
- **`classifySpecifier(boundary, specifier)`**:
  - Exact `packageName` → `"public"`.
  - `"{packageName}/{subpath}"`: `"public"` iff `exportSubpaths` contains `subpath` OR matches a single-`*` wildcard `prefix*suffix`; else `"deep"`.
  - Anything else → `"deep"`.
- **`explicitlyPublishable`**: `pkg.private === false` strictly (omitted `private` is `false`).
- **`ownerBoundary(root, filePath)`**: walk `dirname` upward inside `root`; first dir with `package.json` belonging to workspace members returns `pkg.name ?? relDir`; fallback `"<root>"`.

---

## 2. File Kind Classification (`file-kind.ts`)

> **Seam rule:** Moves to `crates/spyglass-core` (MUST NOT be duplicated in `crates/spyglass-ts`).

Evaluated top-to-bottom against POSIX relative path:

| Priority | `FileKind` | Exact Regex |
|---|---|---|
| 1 | `"config"` | `/(^\|\/)(package\.json\|tsconfig[^/]*\.json\|turbo\.json\|knip\.json\|bunfig\.toml\|[^/]*\.config\.[cm]?[jt]sx?\|\.[^/]+)$/` |
| 2 | `"test"` | `/(^\|\/)(test\|tests\|__tests__\|__mocks__\|e2e)\/\|\.(test\|spec)\.[cm]?[jt]sx?$/` |
| 3 | `"story"` | `/(^\|\/)stories\/\|\.stories\.[cm]?[jt]sx?$/` |
| 4 | `"source"` | `/\.[cm]?[jt]sx?$/` |
| 5 | `"other"` | fallback |

---

## 3. Package-Local Compiler Facts

### 3.1 Top-Level Symbols (`symbols.ts`)
- Eligible files: inside boundary, `!isDeclarationFile()`.
- Tracked top-level statements: `FunctionDeclaration -> "function"`, `ClassDeclaration -> "class"`, `InterfaceDeclaration -> "interface"`, `TypeAliasDeclaration -> "type"`, `EnumDeclaration -> "enum"`, `ModuleDeclaration -> "namespace"`, `VariableStatement` (identifier declarators only; destructuring skipped) `-> "variable"`. Anonymous default exports are skipped.
- **ID:** `"{relFile}#{name}"`.
- **Dedup key:** `"{relFile}#{kind}#{name}"` (first wins: function overloads merge to first declaration; cross-kind merged declarations like `interface Foo` + `const Foo` emit both records with the same `id`).
- **`exported`:** in `file.getExportedDeclarations()` OR has `export` modifier.
- **Sort:** `(declarationFile, startLine, name)`.

### 3.2 `packagePublic` Reachability (`scope.ts`)
- Wildcard / fallback to `null` (all `exported` symbols become `packagePublic = true`) if ANY of:
  1. `boundary.type != "package"`
  2. Any declared `exportSubpaths` contains `"*"`
  3. `boundaryEntrypoints` is empty
  4. Any resolved entrypoint file is missing from the program.
- Otherwise `publicNodes` = union of `entrypointFile.getExportedDeclarations()` across all entrypoints; `packagePublic = symbol.exported && publicNodes.contains(symbol.node)`.

### 3.3 Module Role (`module-roles.ts`)
> **Seam rule:** Raw counts (`ownDeclarations`, `reExports`, `entrypoint`) come from `spyglass-ts`; classification (`aggregator` vs `internal`) belongs in `spyglass-core`.

- Count top-level statements:
  - `ExportDeclaration` with module specifier, OR `export { a, b }` where every local name was imported in the same file → `reExports += 1`.
  - Declaration statements (`function`, `class`, `var/let/const` statement = 1, `interface`, `type`, `enum`, `namespace`, `export default expr`) → `ownDeclarations += 1`.
- **Formula:** `kind = (reExports > 0 && reExports >= ownDeclarations) ? "aggregator" : "internal"`.

### 3.4 Local Complexity (`local-complexity.ts`)
- **Tracked bodied functions:** `function`, `function-expression`, `arrow`, `method`, `constructor`, `getter`, `setter` (bodyless signatures/overloads skipped completely).
- **ID:** `"{relFile}#L{line}C{column}#{name}"` (1-based post-trivia start; name fallback: parent var/prop name, else `"<anonymous>"`).
- **Owner & directness:** Nearest enclosing collected symbol; `direct` iff outermost function (`stack.is_empty()`) and node is symbol, symbol's initializer, or class member.
- **Callback nesting:** Every enclosing frame gets `nestedFunctions += 1` and `maxDepth = max(maxDepth, stack.len() - frameIdx)`.
- **Parameters:** `total`, `optional` (`?`), `defaulted` (`=`), `rest` (`...`), and **`boolean`** (TypeChecker rule: parameter MUST have a type annotation; `BooleanKeyword` → true; `UnionType` or `TypeReference` → resolve type, true iff `type.isBoolean()` OR union where every member `isBooleanLiteral()`).
- **Decisions & Control Flow:**
  - `IfStatement`: `else if` (parent is `IfStatement` whose `elseStatement == node`) → `elseIfs++`, else `ifs++`; both add `controlFlow++`, `total++`.
  - `ConditionalExpression` → `ternaries++`, `expression++`, `total++`.
  - `SwitchStatement` → `switches++` (not a decision); `CaseClause` → `cases++`, `controlFlow++`, `total++`; `DefaultClause` → `defaults++`.
  - `BinaryExpression`: `&&`/`||` iff `countLogicalOperators` (default `true`), `??` iff `countNullishCoalescing` (default `false`) → `logical++`, `expression++`, `total++`.
  - Loops (`for`, `for..of`, `for..in`, `while`, `do..while`) → `loops[k]++`, `loops.total++`, `decisions.loops++`, `controlFlow++`, `total++`.
  - `TryStatement` → `tries++` (and `finals++` if `finally`); `CatchClause` → `catches++`, `decisions.catches++`, `controlFlow++`, `total++`.
  - Exits: `return`, `throw`, `break`, `continue`. Async: `async`, `generator`, `await`, `yield`.
- **Nesting (`nesting.max`):** Deepened by non-`else-if` `IfStatement`, all 5 loops, `SwitchStatement`, `TryStatement` (not `catch`/`finally`).
- **Statements (exact 18 AST kinds):** `VariableStatement`, `ExpressionStatement`, `IfStatement`, `DoStatement`, `WhileStatement`, `ForStatement`, `ForInStatement`, `ForOfStatement`, `ContinueStatement`, `BreakStatement`, `ReturnStatement`, `SwitchStatement`, `LabeledStatement`, `ThrowStatement`, `TryStatement`, `DebuggerStatement`, `ClassDeclaration`, `EnumDeclaration`.
- **Distribution quantiles (nearest-rank, no interpolation):**
  ```rust
  fn nearest_rank(sorted: &[f64], q: f64) -> f64 {
      if sorted.is_empty() { return 0.0; }
      let idx = ((q * sorted.len() as f64).ceil() as isize - 1).max(0) as usize;
      sorted[idx.min(sorted.len() - 1)]
  }
  // p50 = q(0.5), p90 = q(0.9), p95 = q(0.95), max = sorted.last()
  ```

### 3.5 Declaration AST Facts, Imports & Default Exports (`package-local.ts`)
- **Declaration facts:**
  - `jsx`: contains `JsxElement | JsxSelfClosingElement | JsxFragment`.
  - `VariableDeclaration`: unwraps parens, `as` (`as const` sets `asConst: true`), `satisfies`, `<T>`, `!`, `await` → `initializer ∈ {none, function, class, object, array, literal, call, new, reference, other}`; for `call`, extracts `callee { name, symbolId?, specifier? }` (`specifier` only if external); extracts `TypeReference` `annotation` symbol ID.
  - `TypeAliasDeclaration`: `aliasShape ∈ {scalar, brand (intersection of scalar + object/ref), literal-union, object, reference, other}`; `typeQueries` (`typeof X` local symbol IDs, deduped & sorted).
  - `members { methods, properties }`: methods = method/call/construct signatures + function-typed/arrow properties; properties = remaining properties & get/set accessors. `ClassDeclaration`: `abstract?: true`.
- **Imports & binding uses:** Single AST walk skipping import/export subtrees records lexical `bindingOccurrences`, namespace member counts (`ns.foo`, `Ns.Foo`), and syntactic `uses` for internal non-type imports: `constructed` (`new X`), `called` (`X()`), `argument` (call/new arg), `collected` (array element / object property value / shorthand), `rendered` (JSX tag).
- **Default exports:** `{ module, symbolId? }` sorted by `module`.

---

## 4. Workspace-Wide Compiler Facts

### 4.1 Reference Index (`reference-index.ts`)
- Scans all program files outside `/node_modules/` (including JSDoc identifier trees!).
- **Alias resolution:** Up to **32 hops** following `SymbolFlags.Alias` via `getAliasedSymbol`.
- Handles `ShorthandPropertyAssignment` (`getShorthandAssignmentValueSymbol`) and destructuring `BindingElement` (`getTypeAtLocation(pattern).getProperty(name)`).
- Deduplicates per file by UTF-16 start offset.

### 4.2 Usage Context & External Usage (`usage.ts`, `references.ts`)
- **`classifyReference` precedence:**
  1. `HeritageClause`: `implements` → `(implements, type)`; `extends` on class → `(extends, value)`, on interface → `(extends, type)`.
  2. `isPartOfTypeNode`: `space = "type"`, outermost type node parent → `parameter-type | property-type | return-type | type-reference`.
  3. Value expression: callee of `CallExpression` → `(call, value)`; callee of `NewExpression` → `(construct, value)`; other expression → `(value-reference, value)`.
  4. Fallback: `(unknown, unknown)`.
- **External usage aggregation:** Filters refs outside target boundary and outside `node_modules`. Import/export specifiers and default imports increment `importSites` (recording `access` via `classifySpecifier`, `"type"` space if `typeOnly`, `"re-export"` context if export specifier); all other refs increment `references` + `classifyReference`. Fallback scans consumer file imports if `accessSet` is empty (defaulting to `"public"` if still empty).
- **`consumers` sort:** `references DESC, importSites DESC, boundary ASC`.

### 4.3 Outgoing Imports (`outgoing-imports.ts`)
- Scans target boundary files for imports/re-exports resolving to workspace files outside target boundary and outside `node_modules` (default & named imports/re-exports; excludes namespace, side-effect, and star re-exports).
- Resolves target symbol via `getAliasedSymbol()` → `symbolKey = "{declarationModule}#{symbolName}"`, `package = ownerBoundary(importedFile)`, `typeDeclaration = all decls are Interface | TypeAlias`.

---

## 5. Policy-Free `FactExtractor` Seam (`crates/spyglass-ts` ← `crates/spyglass-core`)

To eliminate dual maintenance (`extract.rs` 4.5kL vs `backends/typescript/` 3.8kL) and prevent silent drift:

| Stays in `crates/spyglass-ts` (`ts-rust` FactExtractor) | Moves OUT of `extract.rs` into `crates/spyglass-core` |
| --- | --- |
| Program construction + bundled `lib.*.d.ts` + VFS | `FileKind` regexes (`config \| test \| story \| source \| other`) |
| Top-level symbols, overloads, `packagePublic` reachability | `EXCLUDED_DIRS` / fixture / config exclusion filtering |
| Raw `ownDeclarations` & `reExports` statement counts | `ModuleRole` classification (`reExports > 0 && reExports >= ownDeclarations`) |
| Declaration AST facts, imports, binding uses, `FunctionComplexity` | Overlap `errorLike` / `dataLike` policy rules (emit raw heritage/property shapes instead) |
| Workspace reference index, `UsageContext`, outgoing imports, export-graph facts, compiler-derived `CruisedModule[]` edges, type assignability/property queries | All scoring, percentiles, gates, gravity, profiles, pressures, concepts, internals, lenses, rules, layout |

### Fingerprinting & Dependency Inventory Notes
- **Stage DAG (`semantics-stages.ts`):** 24 stages; `stageFingerprint = sha1(JSON.stringify(closureVersions))[0..16]`.
- **Workspace inputs hash (`semantics-fingerprint.ts`):** SHA-1 over `[analysisStageFp, startOfUtcDayIso, configFp, evolutionFp, sourcesFp]` (excludes `.foundry/`).
- **Lockfile graph (`dependency-graph.ts`):** Parses JSONC `bun.lock` v1 (`packages` + `workspaces`); resolves `workspace:` and scoped `@scope/pkg` parent locators; merges static external import usage (`dependency-usage.ts`) into `runtimeFiles` vs `typeOnlyFiles`.
