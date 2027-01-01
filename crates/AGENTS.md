# Rust workspace

Use the [crate dependency map](README.md#crates) to keep
filesystem and Git access in `spyglass-fs` so the analysis crates still run
in WebAssembly. Keep [foundry-paths](foundry-paths/README.md) in sync with
[TypeScript path resolution](../packages/core/src/paths.ts).

Inherit metadata, lints and shared dependencies from the [workspace manifest](../Cargo.toml).
Return typed errors with `thiserror` instead of calling `unwrap` or `expect`
in production code. Commit `Cargo.lock` with dependency changes and use
`--locked` in scripts and CI. See [Rust checks](README.md#commands).
