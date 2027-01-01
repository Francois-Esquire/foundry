---
title: Export & Share a Spyglass Map
description: Export a self-contained static Spyglass map with spyglass export or exportViewer, refresh safely, and deploy to any static host.
sidebar:
  label: Export and share a map
date: 2026-12-05
lastModified: 2027-01-01
---

`spyglass serve` is built for exploring a workspace locally on `127.0.0.1`. When
you want to share a map with teammates, attach it to a docs site, or publish it
from CI, export a self-contained static bundle instead.

A static export bundles the viewer assets together with a copy of your saved
dataset under `data/`, so any static host can serve it with zero backend or
server runtime.

## Export from the CLI

First scan the workspace, then export the saved dataset to a target directory:

```sh
spyglass scan /path/to/workspace
spyglass export ./dist-map /path/to/workspace
```

The CLI runs on Bun. Pass `--state <dir>` to both commands if the scan uses a custom state directory.

The exported directory contains:

```text
dist-map/
  index.html                     viewer entry point
  assets/                        viewer scripts and styles
  data/                          copy of the published dataset (manifest.json, packages/, modules/, ...)
  .spyglass-static-viewer.json   manifest of entries written by Spyglass
```

Serve `dist-map/` from any static file server (GitHub Pages, Cloudflare Pages,
Vercel, Netlify, S3, or a local preview server). The viewer loads its dataset
from `./data/` relative to its own URL, so it works at both root paths (`/`) and
subpaths (such as `/foundry/spyglass/examples/foundry/`).

## Export from code

To integrate static map generation into a docs build script or release pipeline,
call `exportViewer` from `@foundry.sh/spyglass`:

```ts
import { exportViewer, scan } from "@foundry.sh/spyglass";

await scan("./my-workspace", { state: "./.spyglass-state" });
const exported = await exportViewer("./my-workspace", "./public/codebase-map", {
  state: "./.spyglass-state",
});

console.log(exported.directory, exported.manifest.counts);
```

See the [Library reference](/research/spyglass/reference/library#static-viewer-export)
for the `ExportOptions` and `StaticViewer` types.

## Safe refreshes and directory checks

You can re-run `spyglass export` against the same output directory on every
build — Spyglass swaps the directory atomically via a temporary staging folder
so readers never see a partial export.

To protect unrelated files from accidental deletion, `export` checks the target
directory's top-level entries before writing and refuses if:

- The directory contains top-level entries not listed in its
  `.spyglass-static-viewer.json` marker (`.DS_Store` is ignored, and legacy
  `.atlas-static-viewer.json` exports are recognized and refreshed cleanly).
  Always use a dedicated export directory and do not place your own files inside
  generated subdirectories like `data/` or `assets/`, which are replaced on
  refresh.
- The target path is a symbolic link or is not a directory.
- The target path holds the workspace itself, overlaps the Spyglass state
  directory, or overlaps the installed viewer assets.

While an export copies from `output/`, it holds the workspace state `lock` so a
concurrent `spyglass scan` cannot swap the dataset mid-copy.

## Embedding in a docs site

The live map on [Try it out](/research/spyglass/try-it-out) is generated with
this exact flow: Foundry's docs build runs `spyglass scan` on the repository,
exports into `apps/documentation/public/spyglass/examples/foundry`, and embeds
`?view=map` in an `<iframe>`.
