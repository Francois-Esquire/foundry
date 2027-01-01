---
title: Contributing to Spyglass
description: Build, test, pack, and release @foundry.sh/spyglass from Foundry, covering the WASM engine, browser scanner, and documentation.
sidebar:
  label: Contributing
date: 2026-12-05
lastModified: 2027-01-01
---

From the Foundry repository root (using the Bun version in the
[root manifest](https://github.com/Francois-Esquire/foundry/blob/main/package.json)):

```sh
git clone https://github.com/Francois-Esquire/foundry.git
cd foundry && bun install --frozen-lockfile
bun run --cwd apps/spyglass build:wasm
bun run --filter @foundry.sh/spyglass build
bun run spyglass -- --help
```

Inside a Foundry checkout, run the built CLI with `bun run spyglass -- <args>`
anywhere the guides show `spyglass <args>`.

## Build and test

```sh
bun run --filter @foundry.sh/spyglass typecheck
bun run check
bun run --filter @foundry.sh/spyglass test
bun run --cwd apps/spyglass test:package
bun run --cwd apps/spyglass test:browser
```

`build:wasm` compiles the Rust engine in
[`crates/spyglass-*`](https://github.com/Francois-Esquire/foundry/blob/main/crates/README.md)
(via [`spyglass-wasm`](https://github.com/Francois-Esquire/foundry/blob/main/crates/spyglass-wasm/README.md))
to `dist/wasm/spyglass_wasm.wasm`. For fast local iteration after Rust edits,
run `bun run --cwd apps/spyglass build:wasm:dev` (then `bun run --cwd apps/spyglass test`)
or run Turbo with `SPYGLASS_WASM_PROFILE=wasm-dev`
(`SPYGLASS_WASM_PROFILE=wasm-dev bun run test --filter=@foundry.sh/spyglass`) to
rebuild with `wasm-dev` and skip fat LTO; `prepack` always builds the release `wasm` profile. `build` ensures `dist/wasm/spyglass_wasm.wasm`
is up to date, bundles the CLI (`dist/lib/spyglass.js`), library entry
(`dist/lib/index.js`), and shared chunks into `dist/lib` with Bun, writes the
library's TypeScript declarations to `dist/lib/index.d.ts` with tsdown, and
builds the static viewer into `dist/web` with Vite. The Foundry website hosts the browser scanner at [/spyglass/scan/](https://foundry.sh/spyglass/scan/).

`test` runs the Vitest suite on Bun across the WASI runtime, host CLI and
library, renderer, and browser loaders. `test:package` packs the npm tarball,
installs it into a temporary consumer, and verifies the installed `spyglass`
binary, the library under both Bun and Node, and a TypeScript consumer of its
declarations (the release workflow runs the same check before publishing).
`test:browser` runs the mocked Chromium Web Worker + WASM browser scanner
tests.

Spyglass publishes independently as `@foundry.sh/spyglass`. Release Please
maintains its release PR, version, and changelog. Once CI passes for the merged
PR, a `spyglass-vX.Y.Z` GitHub Release receives the package archives that CI
built and tested at that commit, and the publisher starts automatically. The
protected `npm` environment requires maintainer approval before CI publishes
the tested tarball through OIDC. Marbles and the private libraries keep their
own versions. See the repository's
[release guide](https://github.com/Francois-Esquire/foundry/blob/main/CONTRIBUTING.md#versions-and-release-prs).

## Documentation

Spyglass pages live in `apps/documentation/research/spyglass`;
`blume.config.ts` selects the published content and the folder `meta.ts` files
order it. Where a page and the code disagree, the code wins and the page
changes.

Every behavior a page claims is checked against the packed binary, not the
source: pack from `apps/spyglass` with `bun --cwd apps/spyglass pm pack`,
install the resulting tarball into a scratch consumer, and run `spyglass` from
its `node_modules/.bin`. Scan a copy of
`crates/spyglass-fs/tests/fixtures/semantics`, and, for the configuration page,
a copy with a `.foundry/spyglass/config.json` and a copy committed to a
temporary Git repository. Compare the manifest and the output tree with what
the page says.

### Building the embedded Foundry map locally

The live map on [Try it out](/research/spyglass/try-it-out) is generated from
the current checkout during the docs build:

```sh
bun run docs:build
```

That runs `spyglass scan` on the repository, exports the static viewer to
`apps/documentation/public/spyglass/examples/foundry`, and copies it into
`apps/documentation/dist/spyglass/examples/foundry/`. Generated files are
ignored by Git, and `bun run docs:dev` refreshes the example before starting the
docs server.
