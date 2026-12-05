# `foundry-paths`

Resolves Foundry's on-disk directory layout (`$FOUNDRY_ROOT` or `<home>/.foundry`) and provides lexical path normalization for Rust crates in this workspace.

`foundry-paths` is an internal workspace crate (`publish = false`) with `thiserror` as its only dependency. It is kept aligned with the TypeScript layout definitions in [`packages/core/src/paths.ts`](../../packages/core/src/paths.ts).

## Public API ([`src/lib.rs`](./src/lib.rs))

- **Constants:**
  - `FOUNDRY_ROOT_ENV = "FOUNDRY_ROOT"`
  - `FOUNDRY_ROOT_DIR = ".foundry"`
- **`FoundryPaths`** — holds `root`, `artifacts`, `marbles`, `modules`, `processes`, `skills`, and `spyglass` (`PathBuf` fields):
  - `FoundryPaths::resolve()` — resolves the root from `FOUNDRY_ROOT`, falling back to `HOME/.foundry` or `USERPROFILE/.foundry`, resolves relative paths against `std::env::current_dir()`, and normalizes lexically.
  - `FoundryPaths::resolve_root(root)` — resolves an explicit root (joining relative paths onto `current_dir()`) and normalizes it.
  - `FoundryPaths::from_root(root)` — constructs the standard subdirectories directly under `root` without reading environment variables or `current_dir()`.
- **`PathsError`** — `MissingRoot` (none of `FOUNDRY_ROOT`, `HOME`, or `USERPROFILE` is non-empty) and `NoWorkingDirectory(io::Error)`.
- **`normalize(path: &Path) -> PathBuf`** — lexically collapses `.` and `..` components without touching the filesystem.

## Workspace usage

Used by [`spyglass-fs`](../spyglass-fs/README.md) (`NativeFs::state_dir` and `NativeFs::state_dir_in`) to place per-workspace Spyglass state under `<foundry-root>/spyglass/<workspace-hash>`.

## Commands

```sh
cargo test -p foundry-paths --locked
bun run rust:check
```
