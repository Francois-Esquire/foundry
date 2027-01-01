# Repository standards

Create new worktrees only under `<repository root>/.worktrees/`. Use `wt`
with `worktree-path = "{{ repo_path }}/.worktrees/{{ branch | sanitize }}"`.

Use Bun and Turborepo. Keep dependency versions explicit in each package.json;
do not introduce dependency catalogs. Internal packages use `workspace:*`.
Use Varlock for application environment loading and validation.
Keep shared dependency ranges consistent. Install repository tools locally and
commit bun.lock; do not use floating bunx downloads in scripts or CI.

## Commands and ownership

- `bun run validate`: combined lint/format, dependency consistency, typecheck, dead-code, boundary-test (`test:boundaries`), and plugin-sync (`plugins:check`) checks.
- `bun run lint` / `lint:fix`: repository-wide Biome lint using Ultracite rules.
- `bun run format` / `format:fix`: repository-wide Biome formatting.
- `bun run check` / `fix`: combined Ultracite checks or fixes, including import organization.
- `bun run typecheck`: Turbo runs each package's `typecheck`. Use this spelling in new packages.
- `bun run lint:deps`: Sherif checks workspace manifests and dependency versions.
- `bun run dead-code`: Knip analyzes the workspace graph. Add real entry points for dynamic loading; justify narrow exceptions rather than disabling whole rules.
- `bun run plugins:sync`: sync packaged plugin skills under `plugins/chronicles` from `skills/` (checked by `plugins:check` in `validate`).
- `bun run rust`: run `rust:check` (`cargo fmt` + Clippy) and `rust:test` across the Cargo workspace under `crates/`.
- `bun run build`, `test`, `test:coverage`, and `clean`: delegate to package scripts through Turbo.
- `bun run test:watch` and `dev`: persistent, uncached tasks for local development.

Build, test, and clean implementations belong in each package. Add only scripts
that perform real work. Source-only packages do not need a placeholder build.
Declare generated build outputs in turbo.json or a package-level turbo.json.
Typechecking waits for dependency builds; tests wait for their package build.
Keep integration tests requiring credentials or external services separate from
the default test command. Declare task-specific environment inputs in Turbo.

Clean scripts remove only named generated directories, never source, env files,
or node_modules. Dependency removal is a separate manual maintenance action.
Do not run clean concurrently with builds, tests, or typechecking.

## Package architecture and runtime seams

See [ADR-0001](./docs/adr/0001-package-architecture-and-runtime-boundaries.md), [ADR-0002](./docs/adr/0002-unified-authorization-control-plane.md), [ADR-0003](./docs/adr/0003-domain-crud-and-store-conventions.md), [ADR-0004](./docs/adr/0004-host-owned-telemetry-and-execution-evidence.md), and [CONTEXT-MAP.md](./docs/CONTEXT-MAP.md) for the full architecture, authorization control plane, domain CRUD/store conventions, host-owned telemetry and execution evidence, and domain map.

- **Three tiers (`packages/*`)**: **Primitives** (`core`, `lib`), **Tools / Engines** (`assets`, `prompts`, `usage`, `models`), and **Domains** (`authorization`, `workspaces`, `artifacts`, `tasks`, `modules`, `agents`, `sandbox`, `workflows`, `queue`, `scheduling`). Dependencies are strictly acyclic across tiers (`Primitives` ← `Tools / Engines` ← `Domains`); tools never depend on domains, and shared contracts move down to `@foundry/core`.
- **Naming**: Primary Domain entry points use plural domain nouns (`Workspaces`, `Artifacts`, `Tasks`, `Modules`, `Sessions`, and `Containers` alongside the portable `Sandbox` interface in `@foundry/sandbox`); documented exemptions are collective/Effect/DSL nouns (`Authorization`, `Queue`, `Scheduler`, `Workflow`, `Step`). Never use `*Manager` or `*System` in `packages/*` (`*Manager` is reserved for host facades in `apps/*/src/lib/managers/`). Name in-memory store adapters `Memory<Domain>Store` (not `InMemory*Store`). In `@foundry/artifacts`, the port interface is `ArtifactSubstrate` so `Artifacts` names the concrete class.
- **No unsolicited renames**: Prevent renaming existing exported types, interfaces, functions, classes, options, or files unless explicitly instructed to do so. If a new symbol would collide with an existing export, name the new symbol differently instead of renaming the existing one.
- **Web-standard `.` and `./store/memory`**: Both entry points must be 100% Web-standard JS/TS — zero direct or transitive `node:*` imports, zero unguarded Node/Bun globals (`process`, `Buffer`, `Bun`, `__dirname`, `__filename`, `setImmediate`), zero import-time I/O, and no Node-dependent defaults.
- **Explicit canonical subpaths**: Declare explicit `exports` in `package.json` with no `./*` wildcards. `./testing` is the one entry point for test helpers: it targets `src/test/helpers/index.ts`, a barrel of every helper in that folder. Domain packages use `.`, `./store`, `./store/{memory,sqlite,tables}`, `./testing`, and `./node` (for OS/fs/git/watch/child-process adapters and Node convenience factories). Provider-specific adapters and outputs in any package live at the opt-in `./providers/*`, never under `./node`; `.` never imports them.
- **`AsyncScope` discipline**: Runtime-conditional `"node"`/`"bun"` vs. `"default"` exports (`@foundry/lib/async-scope`) are permitted only for best-effort diagnostics and guards (such as `Turns` reentrancy errors), never for load-bearing control flow.

## Vendor and harness compliance

- **Unmodified official clients only:** Install and invoke each vendor's official CLI or SDK from its own release. Never strip, disable, or restrict built-in authentication methods.
- **No private vendor endpoints or client spoofing:** Never call undocumented vendor APIs directly or spoof vendor CLI headers/user-agents. Only use documented public APIs or the vendor's own binary/SDK.
- **No unauthorized credential extraction or OAuth proxying:** Never extract Claude tokens from the macOS Keychain or `.credentials.json`, never stage raw host GCP application-default credentials into sandboxes, and never intercept/proxy vendor OAuth flows. Use only vendor-documented auth mechanisms or isolated directories that only the vendor's unmodified binary reads and writes.
- **Local and single-user:** Never forward a user's plan login to a third-party hosted backend, and never implement automatic same-vendor plan account rotation.

## Code style

Ultracite (Biome) enforces code style and lint rules; run `bun run fix` on the
paths you changed. The `ultracite` skill holds the full code standards.

## Testing

- Vitest is the only test runner; never `bun test`. A package's `test` script is
  one `vitest run`. Packages whose code needs Bun (OpenTUI, `Bun.serve`) run it
  on Bun with `bun --bun vitest run`.
- Keep at most one `vitest.config.ts` per workspace; never add secondary
  `vitest.*.config.ts` files. Put specialized suites (`integration`, `browser`,
  `package`, `electron`, etc.) in `test.projects` and select them with
  `--project <name>` (with `test` running the base project(s)).
- Packages keep tests in `src/test/`; apps keep tests in root `test/`. That
  folder is the `<tests>/` the skill refers to.
- The `test-discipline` skill ([skills/test-discipline](./skills/test-discipline/SKILL.md))
  holds what to test, how to lay out a test folder, and how to write helpers.
  Load it before writing, moving, or reviewing tests.
- `test:package` runs in `.github/workflows/publish.yml` on a fresh, unbuilt
  checkout (`bun install --frozen-lockfile --ignore-scripts`, with no prior
  `build` or codegen). Never statically import modules that depend on
  gitignored/generated files inside a Vitest `globalSetup` before that setup
  generates them; dynamically `import()` them after generation or split
  generation into an earlier `globalSetup` file.
