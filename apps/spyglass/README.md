# Spyglass

[![npm: @foundry.sh/spyglass](https://img.shields.io/npm/v/@foundry.sh/spyglass?label=%40foundry.sh%2Fspyglass&color=1c1a17)](https://www.npmjs.com/package/@foundry.sh/spyglass)

Spyglass maps the packages and files in a TypeScript workspace. Select a file to see its imports and which files depend on it.

[Explore Foundry's map](https://francois-esquire.github.io/foundry/research/spyglass/try-it-out) · [Scan a public GitHub repository](https://foundry.sh/spyglass/scan/)

## Run it on your checkout

The CLI uses [Bun](https://bun.sh). With Git available, a local scan also shows which files change most often.

```sh
bun add -g @foundry.sh/spyglass
spyglass /path/to/workspace      # scan, serve, open the browser
```

To run it from a checkout of Foundry:

```sh
git clone https://github.com/Francois-Esquire/foundry.git
cd foundry && bun install
bun run --filter @foundry.sh/spyglass build
bun run spyglass -- /path/to/workspace
```

## Commands

```text
Usage:
  spyglass [path]                      Scan and open the local viewer
  spyglass scan [path]                 Analyze workspace and save dataset
  spyglass serve [path]                Serve the saved dataset in the viewer
  spyglass export <dir> [path]         Write a static viewer bundle to <dir>
  spyglass report [package] [path]     Print workspace or package summary
  spyglass lens <id> [path]            Print a lens from the saved dataset
  spyglass check [path]                Check architecture rules against saved dataset

Options:
  --state <dir>                        Override the dataset state directory
  --port <number>                      Port for serve/open (default: 4173)
  --no-open                            Do not open the browser automatically
  --json                               Emit JSON output
  --format <text|markdown|json>        Output format
  --quiet                              Suppress progress output
  -h, --help                           Show this help
  -v, --version                        Show version
```

Exit codes: `0` done, `1` failed, `2` bad arguments, `3` rule violation (`check`).

By default, Spyglass saves scans outside the workspace. The server binds to `127.0.0.1` only. `report`, `lens`, `check`, and `export` read the saved dataset and scan nothing; `export` writes a self-contained static viewer and dataset copy for any static host.

## Library

In Node.js or Bun, scan a checkout and export a map you can serve from a static host:

```ts
import { exportViewer, scan } from "@foundry.sh/spyglass";

const result = await scan("./my-workspace");
const report = await result.workspaceReport();
await exportViewer("./my-workspace", "./static-site");
```

In Bun, use `serve` to open a local server for the saved scan:

```ts
import { serve } from "@foundry.sh/spyglass";

const server = await serve("./my-workspace");
console.log(server.url.href);
// When you're done, call await server.stop().
```

## Configuration

Spyglass reads the workspace declaration (`pnpm-workspace.yaml#packages` or root `package.json#workspaces`) and treats every matching directory with a `package.json` and TypeScript/JavaScript sources as a package. Without a workspace declaration, a named package is scanned as a standalone package.

Static workspace configuration lives in `.foundry/spyglass/config.json`:

```json
{
  "exclude": ["packages/fixtures"],
  "domains": [{ "name": "core", "facets": ["packages/core"] }],
  "rules": [{ "effect": "require", "operator": "internalize", "subject": "packages/a" }]
}
```

Configuration is pure JSON and never executes workspace code.

## Where output goes

```text
~/.foundry/spyglass/<id>/
  workspace.json       workspace record: root, id, Spyglass version, last scan
  lock                 held while a scan or export runs
  output/              the dataset the viewer reads
    manifest.json      discovered/skipped units, declared deps, file index
    workspace.json     the whole workspace report
    packages/          one report and one projection per package
    modules/           file records and import edges, sharded by package
    projections/       dependency graph and other renderer-neutral views
    lenses/            views derived from the dataset, one file per lens
    dependencies/      declared and resolved third-party dependency inventory
    concepts/          concept index
    internals/         per-package internal structure evidence
```

`<id>` is the first 12 hex digits of the SHA-256 of the resolved workspace path. `--state` overrides `~/.foundry/spyglass`.

## Development

```sh
bun run --cwd apps/spyglass build:wasm:dev   # fast test WASM build ([profile.wasm-dev])
bun run --cwd apps/spyglass build:wasm       # release WASM build ([profile.wasm])
SPYGLASS_WASM_PROFILE=wasm-dev bun run test --filter=@foundry.sh/spyglass  # build wasm-dev & run unit tests via Turbo
bun run --filter @foundry.sh/spyglass build  # dist/wasm, dist/lib, dist/web
bun run --filter @foundry.sh/spyglass typecheck
bun run --cwd apps/spyglass test:package     # pack tarball, install & test Bun + Node + tsc
bun run test:browser                         # build website & run Chromium WASM Web Worker tests
```

## Layout

```text
src/wasm/             zero-dependency Web-standard WASI preview1 runtime for spyglass_wasm.wasm
src/host/             local CLI, workspace walker, git collector, atomic store, library API, Bun server
src/web/              browser viewer: data loading, islands layout, labels, settings, GitHub WASM scanner
src/web/ui/           React chrome, hooks, map host, stylesheet
src/web/islands-host/ bridge to the Islands WebGPU renderer
src/web/islands/      synced Islands WebGPU renderer
public/               viewer static files
```

## Documentation

Read the full guides and reference in the [Spyglass documentation](https://francois-esquire.github.io/foundry/research/spyglass).
