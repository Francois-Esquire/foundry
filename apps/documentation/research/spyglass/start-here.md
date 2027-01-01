---
title: Spyglass Quickstart
description: Install @foundry.sh/spyglass, scan a TypeScript workspace via WebAssembly, open the local map viewer, and run your first report or check.
sidebar:
  label: Quickstart
date: 2026-12-05
lastModified: 2027-01-01
---

Use the `spyglass` CLI to scan a checkout and open its map. The CLI requires [Bun](https://bun.sh). For a Node.js project, the [library](/research/spyglass/reference/library) provides `scan` and `exportViewer`.

## Install

```sh
bun add -g @foundry.sh/spyglass
```

For a source build, see [Contributing](/research/spyglass/contributing).

## Scan and open the map

Point `spyglass` at any TypeScript workspace (or run it inside one):

```sh
spyglass /path/to/workspace
```

With no subcommand, Spyglass scans the workspace, saves the dataset outside the
repository under `~/.foundry/spyglass/<id>/output/`, starts a local viewer on
`http://127.0.0.1:4173/`, and opens your browser.

To run those steps separately:

```sh
spyglass scan /path/to/workspace
spyglass serve /path/to/workspace
```

`scan` prints phase progress on stderr and finishes with
`Dataset saved to <dir>` on stdout. When `git` is available on `PATH`, Git
evolution signals (churn, hotspots, and change coupling) are collected
automatically. By default, Spyglass stores the results outside your workspace.

## Inspect from the terminal or export

Once a dataset is saved, four read-only commands inspect or publish it without
rescanning:

```sh
spyglass report @acme/db /path/to/workspace           # workspace or package summary
spyglass lens placement /path/to/workspace            # inspect a derived lens
spyglass check /path/to/workspace                     # check declared rules (exits 3 on violation)
spyglass export ./spyglass-viewer /path/to/workspace  # write a self-contained static viewer
```

All flags, output formats (`--json`, `--format`), and exit codes are documented
in the [CLI reference](/research/spyglass/reference/cli).

## Next steps

- [Try it out](/research/spyglass/try-it-out) — explore Spyglass's interactive
  map of the Foundry repository without installing anything.
- [How it works](/research/spyglass/how-it-works) — see the universal WASM
  engine and the four analysis layers behind every dataset.
- [Scan a workspace](/research/spyglass/guides/scan-a-workspace) — workspace
  discovery rules, scan phases, atomic publication, and troubleshooting.
- [Explore the map](/research/spyglass/guides/explore-the-map) — read package
  islands, districts, sea routes, and Git evolution overlays.
- [Domains and CI checks](/research/spyglass/guides/rules-and-ci) — declare
  domains and architecture rules in `.foundry/spyglass/config.json` and gate CI.
- [Export and share a map](/research/spyglass/guides/export-and-share) — build
  and host a static map bundle for your team.
