# Foundry Rust Workspace (`crates/`)

Rust crates belonging to the root Cargo workspace ([`Cargo.toml`](../Cargo.toml), [`rust-toolchain.toml`](../rust-toolchain.toml), `Cargo.lock`). All workspace crates are internal (`publish = false`) and licensed under MIT.

## Crates

| Crate | Purpose | Workspace dependencies |
| --- | --- | --- |
| [`foundry-paths`](./foundry-paths/README.md) | Resolves Foundry's `$FOUNDRY_ROOT` / `~/.foundry` directory layout and lexical path normalization; mirrors [`packages/core/src/paths.ts`](../packages/core/src/paths.ts). | none |
| [`spyglass-core`](./spyglass-core/README.md) | Pure-Rust Spyglass domain models, config/rule evaluation, third-party dependency inventory/graph (`dependencies`), discovery classification, Git evolution analysis, surface/internals/concepts/workspace intelligence, projections, lenses, and JSONC stripping. | none |
| [`spyglass-ts`](./spyglass-ts/README.md) | In-memory TypeScript semantic extraction engine backed by `goport_core` (`pingdotgg/ts-rust`). | `spyglass-core` |
| [`spyglass-sdk`](./spyglass-sdk/README.md) | Portable, virtual-FS Spyglass orchestration SDK (`SpyglassSdk`, stateful `Workspace`, `Workspaces` registry, `SdkSession` JSON ABI, dataset v5 and surface v35 envelopes). | `spyglass-core`, `spyglass-ts` |
| [`spyglass-fs`](./spyglass-fs/README.md) | Native filesystem, nested `.gitignore`, and `git` subprocess adapter (`NativeFs`, `NativeDatasetSink`, `open_workspace`) plus the `dump_dataset` CLI example. | `foundry-paths`, `spyglass-core`, `spyglass-sdk` |
| [`spyglass-wasm`](./spyglass-wasm/README.md) | WebAssembly (`cdylib`, `wasm32-wasip1`) binding exposing `spyglass-sdk`'s `Workspace` over a linear-memory C ABI (`spyglass_input`, `spyglass_call`, `spyglass_output_ptr`, `spyglass_output_len`) for Bun, Node, and browser Web Workers. | `spyglass-core`, `spyglass-sdk` |

Dependency flow across the 6 workspace crates is strictly acyclic:

```text
foundry-paths ─────────────────────────────┐
                                           ▼
spyglass-core ◄── spyglass-ts ◄── spyglass-sdk ◄── spyglass-fs
      ▲                                 ▲
      └───────── spyglass-wasm ─────────┘
```

## Relationship to Spyglass

The `crates/spyglass-*` stack implements Spyglass's Rust semantic extraction, architectural analysis, dataset generation, virtual/native workspace, and WebAssembly layers alongside the TypeScript CLI, library, and browser map viewer in [`apps/spyglass`](../apps/spyglass/package.json). `spyglass-core`, `spyglass-ts`, and `spyglass-sdk` perform no direct OS filesystem or subprocess I/O so they remain portable across native and WebAssembly targets. [`spyglass-wasm`](./spyglass-wasm/README.md) compiles that portable stack to `wasm32-wasip1` (pinned in [`rust-toolchain.toml`](../rust-toolchain.toml)) using `[profile.wasm]` in [`Cargo.toml`](../Cargo.toml) (`inherits = "release"`, `opt-level = "z"`, `lto = "fat"`, `codegen-units = 1`, `panic = "abort"`, `strip = true`), and [`apps/spyglass/scripts/build-wasm.ts`](../apps/spyglass/scripts/build-wasm.ts) outputs the optimized binary to `apps/spyglass/dist/wasm/spyglass_wasm.wasm` (consumed by [`apps/spyglass/src/wasm/runtime.ts`](../apps/spyglass/src/wasm/runtime.ts) in Bun, Node, and browser Web Workers). `spyglass-fs` supplies native disk and `git` integration and validates parity against fixtures in `crates/spyglass-fs/tests/fixtures`.

## Toolchain, lints, and third-party notices

- **Toolchain:** Pinned in [`rust-toolchain.toml`](../rust-toolchain.toml) (`channel = "1.100.0"`, components `clippy` and `rustfmt`, target `wasm32-wasip1`).
- **Workspace metadata:** `edition = "2024"`, `rust-version = "1.88"`, `license = "MIT"`, `[workspace.lints.rust]` enforces `unsafe_code = "deny"` (with narrow `#[allow(unsafe_code)]` FFI items only in `spyglass-wasm`), and Clippy warns on `all`, `dbg_macro`, and `todo` (checked with `-D warnings`).
- **Build profiles:** `[profile.release]` (`lto = "thin"`, `strip = true`) for native release builds, `[profile.wasm]` (`inherits = "release"`, `opt-level = "z"`, `lto = "fat"`, `codegen-units = 1`, `panic = "abort"`, `strip = true`) for size-optimized release WebAssembly builds, and `[profile.wasm-dev]` (`inherits = "release"`, `opt-level = 1`, `lto = "off"`, `codegen-units = 16`, `panic = "abort"`, dependencies at `opt-level = 3`) for fast test/local WebAssembly builds (`SPYGLASS_WASM_PROFILE=wasm-dev`).
- **Conventions:** See [`AGENTS.md`](./AGENTS.md) for workspace rules (`--locked`, shared `[workspace.dependencies]`, typed errors via `thiserror`).
- **Third-party notices:** [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) documents upstream notices for `pingdotgg/ts-rust` (`goport_core`, TypeScript/typescript-go, Go standard library ports, and Unicode/CLDR data) used by `spyglass-ts`.

## Commands

Run from the repository root:

```sh
bun run rust:check                    # cargo fmt --all -- --check && cargo clippy --workspace --locked --all-targets -- -D warnings
bun run rust:test                     # cargo test --workspace --locked
bun run rust:build                    # cargo build --workspace --locked
bun run --cwd apps/spyglass build:wasm # compiles spyglass-wasm ([profile.wasm]) -> apps/spyglass/dist/wasm/spyglass_wasm.wasm
```

To target a single crate directly:

```sh
cargo test -p <crate-name> --locked
```
