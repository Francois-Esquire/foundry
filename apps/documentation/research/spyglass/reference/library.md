---
title: Library
description: "Programmatic API reference for @foundry.sh/spyglass: scan, serve, and exportViewer functions, options, progress events, errors, and exported types."
---

The CLI's scans, local server, and static viewer export, called from code. A
program scans a workspace, reads what came back, serves it, or exports a static
bundle with the same results the CLI produces.

```ts
import { exportViewer, scan, serve } from "@foundry.sh/spyglass";

const everything = await scan("./my-workspace"); // workspace and every package's internals
const report = await everything.packageReport("@acme/db");
const workspace = await scan.workspace("./my-workspace"); // workspace level only
const db = await scan.package("./my-workspace", "@acme/db"); // one package's internals, saves nothing

const server = await serve("./my-workspace", { port: 0 });
server.url;
await server.stop();

await exportViewer("./my-workspace", "./static-site");
```

## Runtime

- Spyglass runs on Bun 1.3.14 or newer and executes workspace analysis in its
  bundled universal `spyglass_wasm.wasm` engine. `bun add @foundry.sh/spyglass`
  installs the library and the `spyglass` binary together.
- Under Node, the package loads and both `scan` and `exportViewer` run
  natively via WebAssembly.
- `serve` uses `Bun.serve` and requires Bun itself. Under Node it rejects with
  `Spyglass serve needs Bun (>=1.3.14).`
- The declarations use `URL`, which a TypeScript project gets from the DOM
  library, `@types/node`, or Bun's types.

## Exports

The package has one entry, `@foundry.sh/spyglass`. Nothing else in it can be
imported.

| Export | Kind | Does |
| --- | --- | --- |
| `scan(root, options?)` | function | Scans the workspace and every complete package's internals, publishes the dataset atomically, and returns a `Scan` |
| `scan.workspace(root, options?)` | function | Scans the workspace level only, publishes the dataset without internals, and returns a `WorkspaceScan` |
| `scan.package(root, name, options?)` | function | Analyzes one package's internals in memory and returns them as `PackageInternals`; saves nothing |
| `serve(root, options?)` | function | Serves the saved dataset and the viewer on `127.0.0.1` and returns a `SpyglassServer` |
| `exportViewer(root, directory, options?)` | function | Copies the built viewer and the saved dataset atomically into `directory` and returns a `StaticViewer` |
| `DatasetNotFoundError` | class | No dataset is saved where one was expected |
| `DatasetReplacedError` | class | A later scan saved over the dataset an accessor reads |
| `DATASET_SCHEMA_VERSION` | constant | The dataset's schema version, `5` |

`root` is the workspace directory, resolved through symbolic links.

## What a scan returns

`scan` and `scan.workspace` run the bundled `spyglass_wasm.wasm` engine,
publish the dataset atomically to `output`, and return handles that read the
saved dataset back from disk rather than holding every report in memory.

| Field | Type | Holds |
| --- | --- | --- |
| `output` | `string` | The directory the dataset is saved in |
| `manifest` | `DatasetManifest` | The dataset's [manifest](/research/spyglass/reference/output) |
| `workspaceReport()` | `Promise<WorkspaceReport>` | `WorkspaceScan` and `Scan`: the workspace report, read from the saved dataset |
| `packageReport(name)` | `Promise<PackageReport>` | `Scan` only: one package's report, read from the saved dataset |
| `internals(name)` | `Promise<PackageInternals>` | `Scan` only: one package's internals, read from the saved dataset |

- The plain fields (`output`, `manifest`) are JSON. The accessors are
  functions, so `JSON.stringify` leaves them out.
- Each accessor pins the scan's `generatedAt` timestamp and checks the manifest
  before and after reading. Once another scan of the workspace has replaced the
  dataset, the accessor rejects with `DatasetReplacedError`; scan again to read
  the new one.
- Every `scan` or `scan.workspace` runs the full `spyglass_wasm.wasm` analysis
  pipeline in memory and swaps `output/` atomically when finished. There is no
  separate function that reads an existing saved scan.
- `scan.package(root, name, options?)` analyzes in memory what
  `scan(root).internals(name)` reads from disk, without writing to the state
  directory, and returns the six stages: `topology`, `locality`,
  `responsibilities`, `primitives`, `rewiring`, and `review`.

## Options

`ScanOptions`, for `scan` and `scan.workspace`:

| Option | Default | Effect |
| --- | --- | --- |
| `state` | `~/.foundry/spyglass` | The state root, as `--state`. Each workspace's dataset goes in a directory under it |
| `onProgress` | none | Called with each `ScanProgressEvent` |

`scan.package` accepts `Pick<ScanOptions, "onProgress">` — only `onProgress`,
since it saves nothing to disk.

`ServeOptions`, for `serve`:

| Option | Default | Effect |
| --- | --- | --- |
| `port` | `4173` | The port, an integer from `0` to `65535`; `0` picks a free one |
| `state` | `~/.foundry/spyglass` | The state root to read the saved dataset from |

`ExportOptions`, for `exportViewer`:

| Option | Default | Effect |
| --- | --- | --- |
| `state` | `~/.foundry/spyglass` | The state root to read the saved dataset from |

## Progress

Every `ScanProgressEvent` has the shape
`{ kind: "phase"; phase: string; detail?: string }`:

| `phase` | When | `detail` |
| --- | --- | --- |
| `walk` | Host walks workspace files, manifests, `.gitignore`, and `config.json` | none |
| `git` | Host collects Git log history and tracked files when `git` is available | none |
| `discover` | WASM engine resolves workspace package patterns and exclusions | none |
| `prepare` | WASM engine builds the in-memory TypeScript program and module graph | none |
| `analyze` | WASM engine analyzes each discovered package | package id (such as `@acme/db`) |
| `derive` | WASM engine derives workspace reports, concepts, evolution, and lenses | none |
| `assemble` | WASM engine assembles the dataset manifest and virtual files | none |
| `write` | Host stages all dataset files and swaps `output/` atomically (`scan` and `scan.workspace` only) | none |

## The server

`serve` returns a `SpyglassServer`:

| Field | Holds |
| --- | --- |
| `url` | The viewer's address, a `URL` such as `http://127.0.0.1:4173/`; the dataset is under `data/` |
| `root` | The workspace root, resolved through symbolic links |
| `stop()` | Stops listening and closes open connections; resolves once the port is free. A second call does nothing |

`serve` takes no lock. A scan that runs while it serves replaces the dataset
atomically, and later requests see the new one.

## Static viewer export

`exportViewer(root, directory, options?)` writes a self-contained static viewer
plus a copy of the saved dataset into `directory/data/` and returns a
`StaticViewer`:

| Field | Type | Holds |
| --- | --- | --- |
| `directory` | `string` | The resolved output directory |
| `manifest` | `DatasetManifest` | The exported dataset's manifest |

`exportViewer` holds the workspace lock while copying, stages the bundle into a
sibling directory, and swaps it into place atomically. It refuses to write into
the workspace root, the state directory, the viewer's own build directory, a
symbolic link, or an existing directory containing files Spyglass did not write
(tracked via `.spyglass-static-viewer.json`, with compatibility for legacy
`.atlas-static-viewer.json` exports).

## Errors

Every function rejects with an `Error` whose message says what to do; the CLI
prints the same message after `Spyglass: `.

| When | Error |
| --- | --- |
| No dataset is saved for the workspace (`serve`, `exportViewer`, or an accessor once the dataset is gone) | `DatasetNotFoundError`: `No dataset found for <root>. Run spyglass scan to save one.` |
| A later scan saved over the dataset an accessor reads | `DatasetReplacedError`: `A later scan replaced this dataset. Scan again to read the new one.` |
| The dataset was saved with another schema version | `Spyglass reads dataset schema version 5; this dataset has version <n>. Run spyglass scan to save it again.` |
| An accessor names a package the dataset does not hold | `The dataset has no package named <name>. Its packages: <id>, <id>.` (or `It has no packages.`) |
| `packageReport` or `internals` names a package that failed analysis | `Spyglass could not analyze <id>, so it has no package report.`, `… so it has no internals.` |
| `internals` on a dataset saved without them, such as by `scan.workspace` | `The dataset was saved without internals for <id>. Run spyglass scan to include them.` |
| A file the manifest names is missing, or saved internals are incomplete | `The dataset is missing <path>. Run spyglass scan again.`, `The dataset's internals for <name> are incomplete. Run spyglass scan again.` |
| Another scan or export of the workspace is running | `Workspace <root> is being scanned or exported by process <pid>. Wait for it to finish, then retry.` |
| `scan.package` names no package of the workspace | `The dataset has no package named <name>.` |
| The path is missing or not a directory | `Workspace path does not exist: <path>`, `Workspace is not a directory: <root>` |
| The configuration is invalid | See [configuration](/research/spyglass/reference/configuration) |
| `serve` without Bun, or with a bad port | `Spyglass serve needs Bun (>=1.3.14).`, `Port must be an integer between 0 and 65535.` |
| `serve` or `exportViewer` cannot find the viewer's files | `The viewer's files are missing from <dir>. Reinstall the package, or build it first when running from source.` |
| `exportViewer` targets an unsafe or non-empty directory | `<target> holds files Spyglass did not write…`, `<target> overlaps the state directory…`, etc. |

Only the two dataset errors have their own classes. Test for them with
`instanceof`; tell the others apart by message.

## Types

| Type | Describes |
| --- | --- |
| `Scan`, `WorkspaceScan` | What `scan` and `scan.workspace` return |
| `ScanOptions`, `ScanProgressEvent` | `scan`'s options and its progress events |
| `PackageInternals` | One package's internals, every stage through the review |
| `PackageReport` | One package's report |
| `WorkspaceReport` | The workspace report |
| `SpyglassServer`, `ServeOptions` | What `serve` returns and takes |
| `StaticViewer`, `ExportOptions` | What `exportViewer` returns and takes |
| `DatasetManifest` | The dataset's manifest, `output/manifest.json` |
| `SpyglassConfig` | Static JSON configuration in `.foundry/spyglass/config.json` |

The types nested inside these are not exported. Reach one by indexed access,
such as `DatasetManifest["packages"][number]` for a package's entry in the
manifest.

`DATASET_SCHEMA_VERSION` is the dataset's promise: a dataset whose manifest has
this version holds the files [output](/research/spyglass/reference/output)
describes, in that shape. A program that reads `output/` itself, rather than
through a scan's accessors, checks the manifest's `schemaVersion` against it.

## Configuration files

Workspace configuration lives in static JSON at
`.foundry/spyglass/config.json`, described by `SpyglassConfig`. See
[configuration](/research/spyglass/reference/configuration).

## One scan at a time

`scan`, `scan.workspace`, and `exportViewer` hold the workspace's lock in its
state directory from start to finish. A second scan or export of the same
workspace fails at once rather than waiting; operations on different
workspaces, or on one workspace under different state roots, run side by side.
`scan.package` and `serve` take no lock.

## Not exported

The internal analysis stages, the dataset reader, and the CLI formatters
(`report`, `lens`, and `check`) are not part of the library. The CLI wraps
`scan`, `serve`, and `exportViewer` with argument parsing and terminal
formatting; see the [CLI reference](/research/spyglass/reference/cli).
