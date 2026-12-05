---
title: Spyglass
description: Spyglass analyzes TypeScript workspaces via a universal WebAssembly engine, offering a CLI, library, interactive map viewer, and browser scanner.
sidebar:
  label: Introduction
---

**Spyglass draws a workspace as a map you can explore in the browser.**

Point it at a directory of TypeScript packages. Spyglass reads the packages,
their files, and the imports between them, saves what it found outside the
workspace, and serves a local viewer. Packages are islands and files are the
marks on them. Dependency decides an island's row: the foundation to the
south, the packages built on it further north; along a row, islands keep
their folders' order. Zoom in and
an island resolves into districts, then into files. Select a place and Spyglass
shows what it imports and what depends on it; switch on the sea routes to see
the trade between islands.

```sh
spyglass scan ./my-workspace
spyglass serve ./my-workspace
spyglass ./my-workspace
```

`scan` analyzes and saves. `serve` shows the last saved result. With no
subcommand, Spyglass does both and opens the browser. The workspace itself is
never modified, except where you point `spyglass export`, and nothing leaves
your machine.

Spyglass is published as `@foundry.sh/spyglass`, with one CLI binary, a
TypeScript library, a local interactive viewer, and a browser Web Worker
scanner — all powered by one universal `wasm32-wasip1` Rust engine
(`spyglass_wasm.wasm`). `scan` and `exportViewer` run natively via WebAssembly
on both Bun and Node; `serve` and the local viewer run on Bun. Git evolution
(churn, hotspots, and change coupling) is read automatically when `git` is
available.

- [Quickstart](/research/spyglass/start-here): install, scan, and open the local viewer in a minute.
- [Try it out](/research/spyglass/try-it-out): explore Spyglass's interactive map of Foundry right in your browser.
- [How it works](/research/spyglass/how-it-works): the universal WASM engine, runtimes, and read-only analysis layers.
- [Guides](/research/spyglass/guides/scan-a-workspace): scan workspaces, explore the map, enforce domains and rules in CI, and export static maps.
- [Reference](/research/spyglass/reference/cli): complete specs for the [CLI](/research/spyglass/reference/cli), [configuration](/research/spyglass/reference/configuration), [library API](/research/spyglass/reference/library), and [dataset output](/research/spyglass/reference/output).
- [Contributing](/research/spyglass/contributing): run from source, build the WASM engine, and run the test suites.
