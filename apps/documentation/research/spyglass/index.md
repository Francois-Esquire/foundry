---
title: Foundry Spyglass
description: Map packages, files, and imports in any TypeScript workspace. Scan a GitHub repo in your browser or run Spyglass locally.
sidebar:
  label: Introduction
date: 2026-12-05
lastModified: 2027-01-01
---

Spyglass draws a TypeScript workspace as a map. Each island is a package. Zoom in and select a file to see what it imports and which files depend on it.

- [Explore Foundry's map](/research/spyglass/try-it-out) to see how the packages in this repository fit together.
- [Scan a public GitHub repository](https://foundry.sh/spyglass/scan/) to map its source in your browser.
- [Scan a local checkout](/research/spyglass/start-here) with the Bun CLI. Git history adds churn, hotspots, and files that tend to change together.

## Go further

- [How it works](/research/spyglass/how-it-works): the universal WASM engine, runtimes, and read-only analysis layers.
- [Guides](/research/spyglass/guides/scan-a-workspace): scan workspaces, explore the map, enforce domains and rules in CI, and export static maps.
- [Reference](/research/spyglass/reference/cli): complete specs for the [CLI](/research/spyglass/reference/cli), [configuration](/research/spyglass/reference/configuration), [library API](/research/spyglass/reference/library), and [dataset output](/research/spyglass/reference/output).
- [Contributing](/research/spyglass/contributing): run from source, build the WASM engine, and run the test suites.

## Frequently asked questions

### Is Spyglass free and does it modify my repository?

Yes. `@foundry.sh/spyglass` is MIT-licensed, free, and strictly read-only. By default it stores generated datasets outside your checkout in `~/.foundry/spyglass/<id>/`, and `.foundry/spyglass/config.json` is static JSON that never executes workspace code.

### Does scanning a local workspace send my code anywhere?

No. Local scans run entirely on your machine through Spyglass's Rust-compiled WebAssembly engine, and the local viewer binds to `127.0.0.1` only. Even the [web scanner](https://foundry.sh/spyglass/scan/) runs the same WASM analyzer directly in your browser.

### Which workspaces and JavaScript runtimes are supported?

Spyglass analyzes TypeScript and JavaScript workspaces declared in `pnpm-workspace.yaml` or `package.json#workspaces`, as well as standalone packages. The interactive CLI and local `serve` server require Bun, while the programmatic `scan` and `exportViewer` library APIs run on both Node.js and Bun.

### Can I enforce architecture rules in CI or share a map statically?

Yes. Declare domains and boundary rules in `.foundry/spyglass/config.json`, then run `spyglass scan .` followed by `spyglass check .` in CI (exiting `3` on violations), or run `spyglass export <dir>` to generate a self-contained static viewer bundle for any static host.

### What does a local Git checkout add compared to the browser scanner?

When Git is available locally, Spyglass enriches the dependency map with commit history—surfacing file churn, hotspots, and files that change together—while remaining completely read-only.
