# `spyglass-ts`

In-memory TypeScript semantic extraction engine for Spyglass, powered by `goport_core` ([`pingdotgg/ts-rust`](https://github.com/pingdotgg/ts-rust), pinned in [`Cargo.toml`](../../Cargo.toml)).

`spyglass-ts` is an internal workspace crate (`publish = false`) depending on `goport_core`, `indexmap`, `rustc-hash`, `serde`, and [`spyglass-core`](../spyglass-core/README.md). It is consumed by [`spyglass-sdk`](../spyglass-sdk/README.md) and performs all TypeScript program construction and typechecking over an in-memory POSIX VFS (`src/vfs.rs`) with no OS filesystem I/O.

## Public API ([`src/lib.rs`](./src/lib.rs), [`src/types.rs`](./src/types.rs))

- **`SemanticEngine`** — manages `goport_core` programs and active workspace checker sessions behind an internal re-entrant mutex (`lock_goport`):
  - `SemanticEngine::new()` — creates a new engine instance.
  - `extract_package_local(PackageSource, ExtractionPolicy) -> Result<PackageLocalFacts, String>` — builds a single-package program and extracts package-local symbols, imports, exports, references, and complexity facts.
  - `open_workspace(WorkspaceInput, ExtractionPolicy) -> Result<OpenWorkspaceReply, String>` — builds a workspace program, acquires a type checker lease, extracts a workspace snapshot (symbols, module edges, concepts, ownership, diagnostics), and stores a live session keyed by `session_id`.
  - `extract_package_local_from_session(session_id, &BoundaryInput, &ExtractionPolicy) -> Result<PackageLocalFacts, String>` — reuses an active workspace session's type checker for package-local extraction.
  - `evaluate_overlap_pairs(session_id, &[OverlapPairQuery]) -> Result<Vec<OverlapPairFacts>, String>` — evaluates structural type assignability/overlap between candidate concept pairs inside an active session.
  - `dispose_session(session_id) -> bool` — drops the session and releases its checker lease.
- **`pub mod types`** — versioned semantic contract (`SEMANTIC_CONTRACT_SCHEMA_VERSION = 1`) defining `CompilerOptionsInput`, `BoundaryInput`, `BoundaryEntrypointInput`, `ExtractionPolicy`, `PackageSource`, `WorkspaceInput`, `OpenWorkspaceReply`, `PackageLocalFacts`, `OverlapPairQuery`, `OverlapPairFacts`, and `SemanticDiagnostic`.

## Internal structure

- `src/vfs.rs` — in-memory POSIX filesystem implementing `goport_core::frontend::vfs::Fs`.
- `src/program.rs` — `tsconfig.json` parsing, TS7 `baseUrl` normalization, bundled lib wiring, and `goport_core` program construction.
- `src/extract/` — modular semantic extractors (`symbols`, `exports`, `imports`, `declarations`, `edges`, `references`, `complexity`, `concepts`, `ownership`, `overlap`, `diagnostics`).
- `src/pos.rs` — source position and span helpers.

## Third-party notices

Because `spyglass-ts` links `goport_core` from `pingdotgg/ts-rust`, redistributions of compiled binaries or WebAssembly modules must preserve the upstream notices documented in [`crates/THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md).

## Commands

```sh
cargo test -p spyglass-ts --locked
bun run rust:check
```
