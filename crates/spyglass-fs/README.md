# `spyglass-fs`

Native filesystem, nested `.gitignore`, and `git` subprocess adapter for Spyglass, plus a CLI example for writing full Spyglass datasets to disk.

`spyglass-fs` is an internal workspace crate (`publish = false`) depending on [`foundry-paths`](../foundry-paths/README.md), [`spyglass-core`](../spyglass-core/README.md), [`spyglass-sdk`](../spyglass-sdk/README.md), and `serde_json`. It is the only Spyglass crate that performs direct OS filesystem or `git` process I/O.

## Public API ([`src/lib.rs`](./src/lib.rs))

- **`open_workspace(root) -> Result<Workspace, SdkError>`** — opens a directory with `NativeFs::new(root)` and hydrates a stateful `spyglass_sdk::Workspace`.
- **`NativeFs`** (implements `spyglass_sdk::WorkspaceSource`):
  - `NativeFs::new(root)` canonicalizes `root` and verifies it is a directory.
  - `with_git_log(bool)` toggles `git` history collection (enabled by default).
  - `with_config(WorkspaceConfig)` overrides `.foundry/spyglass/config.json` loading.
  - `list_files()` walks the workspace skipping symlinks, `.git`, `EXCLUDED_DIRS`, and `GENERATED_DIRS` while honoring nested `.gitignore` rules via `GitIgnorer`.
  - `read_text(rel_path)` validates path containment and rejects symlinks before reading UTF-8 files (non-UTF-8 files return `Ok(None)`).
  - `git_history()` probes `git rev-parse --is-inside-work-tree` and runs `git log -z --numstat -M --relative`, `git rev-parse --is-shallow-repository`, and `git ls-files -z`.
  - `state_dir()` / `state_dir_in(&FoundryPaths)` maps the canonical workspace root to `<foundry-root>/spyglass/<sha256_prefix12(root)>`.
- **`NativeDatasetSink`** (implements `spyglass_sdk::DatasetSink`) — writes virtual dataset files under `out_dir` while validating relative paths and refusing symlink traversal or symlink targets.
- **`GitIgnorer`** (`pub mod gitignore`) — nested `.gitignore` rule matcher used during workspace traversal.

## Example CLI (`dump_dataset`)

[`examples/dump_dataset.rs`](./examples/dump_dataset.rs) runs `SpyglassSdk` against a local repository and writes the resulting dataset files via `NativeDatasetSink` (refusing dangerous targets such as the filesystem root, the workspace itself or an ancestor, or a symlinked directory):

```sh
cargo run -p spyglass-fs --example dump_dataset -- <workspace-root> <output-dir> [--now <ISO-8601>] [--no-git] [--config-json <path>] [--no-internals]
```

## Tests and commands

Unit tests in [`src/lib.rs`](./src/lib.rs) verify native-vs-manual `Workspace` byte-for-byte parity, `.gitignore` traversal, config provenance, and symlink containment. Integration tests in [`tests/golden_output.rs`](./tests/golden_output.rs) exercise fixtures under `crates/spyglass-fs/tests/fixtures`.

```sh
cargo test -p spyglass-fs --locked
bun run rust:check
```
