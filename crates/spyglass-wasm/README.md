# `spyglass-wasm`

WebAssembly (`cdylib`) binding that compiles Spyglass's Rust analysis engine to universal `wasm32-wasip1` for Bun, Node, and browser Web Workers.

`spyglass-wasm` is an internal workspace crate (`publish = false`, `crate-type = ["cdylib"]`) depending on [`spyglass-core`](../spyglass-core/README.md), [`spyglass-sdk`](../spyglass-sdk/README.md), `serde`, and `serde_json`. It wraps a thread-local `spyglass_sdk::Workspace` behind a minimal linear-memory C ABI so JavaScript hosts can load a source tree, run analysis with streaming progress callbacks, and lazily read generated dataset files without OS filesystem or subprocess I/O.

In this repository, [`apps/spyglass/src/wasm/runtime.ts`](../../apps/spyglass/src/wasm/runtime.ts) (`SpyglassWasmWorkspace`) owns instantiation, the minimal `wasi_snapshot_preview1` shim, and ABI marshalling for both the Bun/Node host ([`apps/spyglass/src/host/engine.ts`](../../apps/spyglass/src/host/engine.ts)) and browser Web Workers ([`apps/spyglass/src/web/scan/wasm-worker.ts`](../../apps/spyglass/src/web/scan/wasm-worker.ts)).

## Exported C ABI ([`src/lib.rs`](./src/lib.rs))

Each instance owns a single thread-local `RuntimeState` (`workspace: Workspace`, `input: Vec<u8>`, `output: Vec<u8>`) initialized with `Workspace::new("/")`. Callers must serialize calls per instance; `SpyglassWasmWorkspace` rejects reentrant calls and treats an instance as poisoned after any WebAssembly trap or `proc_exit`.

| Export | Signature | Behavior |
| --- | --- | --- |
| `spyglass_input` | `(len: usize) -> *mut u8` | Resizes the input buffer to `len` bytes and returns its pointer in linear memory for the host to write the UTF-8 request payload. |
| `spyglass_call` | `(op: u32) -> i32` | Clears the output buffer, dispatches `op` against the current input buffer and `Workspace`, writes UTF-8 output (or an error message) to the output buffer, and returns a status code. |
| `spyglass_output_ptr` | `() -> *const u8` | Returns the linear-memory pointer to the output buffer populated by the last `spyglass_call`. |
| `spyglass_output_len` | `() -> usize` | Returns the byte length of the output buffer populated by the last `spyglass_call`. |

Narrow `#[allow(unsafe_code)]` attributes are scoped to the `#[unsafe(no_mangle)]` C ABI exports and the `wasm32` host import below; the rest of the crate inherits the workspace `unsafe_code = "deny"` lint.

## Host import

When compiled for `wasm32`, the module imports a single custom host function in addition to `wasi_snapshot_preview1`:

- **`spyglass_host::on_progress(ptr: *const u8, len: usize)`** — invoked during `OP_ANALYZE` with UTF-8 bytes formatted as `<phase>` or `<phase>\0<detail>` (for example `discover`, `prepare`, `analyze\0<package-name>`, `derive`, and `assemble`). On non-`wasm32` targets (such as native unit tests), progress emission is a no-op.

## Opcodes and status codes

Call sequence per operation: write UTF-8 bytes into the buffer returned by `spyglass_input(len)`, call `spyglass_call(op)`, inspect the returned status code, and read `spyglass_output_len()` bytes from `spyglass_output_ptr()`.

| Opcode | Constant | Input (UTF-8) | Output (UTF-8) on `STATUS_OK` |
| --- | --- | --- | --- |
| `0` | `OP_VERSION` | ignored | JSON `EngineVersion` (`datasetSchema`, `analysisPolicy`, `workspaceSchema`, `projectionSchema`). |
| `1` | `OP_LOAD_SOURCE_TREE` | JSON `WorkspaceSnapshotInput` (`root`, `files`, optional `config`, `git`, `gitUnavailableReason`, `options`) | Empty string (`""`); replaces the active `Workspace` via `Workspace::from_snapshot`. |
| `2` | `OP_ANALYZE` | ignored | JSON `WorkspaceSummary` from `workspace.summary()` after `workspace.analyze_with_progress`. |
| `3` | `OP_MANIFEST` | ignored | JSON dataset manifest from `workspace.manifest()`. |
| `4` | `OP_LIST_FILES` | ignored | JSON string array of virtual dataset paths from `workspace.list_virtual_files()`. |
| `5` | `OP_READ_FILE` | Virtual dataset path (e.g. `manifest.json`, `packages/<name>.json`) | Raw file contents, or `STATUS_MISSING` (`0`) when the path does not exist. |

Status codes returned by `spyglass_call`:

| Code | Constant | Meaning |
| --- | --- | --- |
| `-1` | `STATUS_ERROR` | Operation failed (invalid UTF-8, invalid JSON, unknown opcode, or SDK error); the output buffer holds the UTF-8 error message. |
| `0` | `STATUS_MISSING` | Operation succeeded with `None` (returned by `OP_READ_FILE` for a missing virtual file); the output buffer is empty. |
| `1` | `STATUS_OK` | Operation succeeded with `Some(text)`; the output buffer holds the UTF-8 payload. |

## Build and test commands

Run native unit tests (exercises `dispatch_op` round-trips, progress phases, lazy virtual file reads, and `gitUnavailableReason` validation):

```sh
cargo test -p spyglass-wasm --locked
```

Build the universal `wasm32-wasip1` binary into `apps/spyglass/dist/wasm/spyglass_wasm.wasm` via [`apps/spyglass/scripts/build-wasm.ts`](../../apps/spyglass/scripts/build-wasm.ts) (compiles with `[profile.wasm]` in [`Cargo.toml`](../../Cargo.toml) — `inherits = "release"`, `opt-level = "z"`, `lto = "fat"`, `codegen-units = 1`, `panic = "abort"`, `strip = true` — and runs `wasm-opt -Oz` when available on `PATH`; use `build:wasm:dev` or `SPYGLASS_WASM_PROFILE=wasm-dev` for fast local/CI iteration):

```sh
bun run --cwd apps/spyglass build:wasm
```

To invoke Cargo directly or run workspace lints and WASM runtime tests:

```sh
cargo build --profile wasm --target wasm32-wasip1 -p spyglass-wasm --locked
bun run rust:check
bun run --cwd apps/spyglass test
```
