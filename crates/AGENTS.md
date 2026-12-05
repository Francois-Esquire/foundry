# Rust workspace conventions

All Rust crates live under `crates/*` and belong to the root Cargo workspace (`Cargo.toml`, `rust-toolchain.toml`, `Cargo.lock`).

## Standards

- **Toolchain & edition:** Pin the toolchain in `rust-toolchain.toml`. Crates inherit `edition = "2024"`, `rust-version = "1.88"`, `license`, `repository`, and `[workspace.lints]` from the root `Cargo.toml`.
- **Safety & reliability:** `unsafe_code = "deny"` is enforced at the workspace level. Avoid `.unwrap()` and `.expect()` in non-test code; return typed errors (`thiserror`).
- **Dependencies:** Declare shared crates in `[workspace.dependencies]` in the root `Cargo.toml` and inherit with `.workspace = true`. Commit `Cargo.lock` and pass `--locked` in scripts and CI.
- **Shared paths:** Use `foundry-paths` (`crates/foundry-paths`) rather than re-implementing `$FOUNDRY_ROOT` / `~/.foundry` layout logic; keep it aligned with `packages/core/src/paths.ts`.

## Commands

- `bun run rust:check`: checks formatting (`cargo fmt --all -- --check`) and runs Clippy (`cargo clippy --workspace --locked --all-targets -- -D warnings`).
- `bun run rust:test`: runs workspace tests (`cargo test --workspace --locked`).
- `bun run rust:build`: builds all workspace crates (`cargo build --workspace --locked`).
