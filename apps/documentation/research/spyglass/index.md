---
title: Spyglass
description: Map packages, files, and imports in a TypeScript workspace. Explore Foundry, scan a public GitHub repository in your browser, or run Spyglass locally.
sidebar:
  label: Introduction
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
