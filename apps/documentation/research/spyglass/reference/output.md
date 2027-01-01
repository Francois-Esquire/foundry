---
title: Spyglass Dataset Output
description: Reference for Spyglass state directory layout, atomic dataset publication, manifest schema, module shards, lenses, and dependencies.
sidebar:
  label: Output
date: 2026-12-05
lastModified: 2027-01-01
---

```text
<state>/<id>/
  workspace.json   workspace record: root, id, Spyglass version, last scan
  lock             held while a scan or export runs
  output/          published dataset (swapped atomically via temporary .stage-<uuid>)
```

`<id>` is the workspace id: the first 12 hex digits of the SHA-256 of the
workspace's resolved path. By default `<state>` is `~/.foundry/spyglass`;
existing workspaces migrated from Atlas continue to read `~/.foundry/atlas/<id>`
when no `~/.foundry/spyglass/<id>` directory exists, and `--state` always wins.

`workspace.json` here is the workspace record, not the dataset's workspace
report. A scan writes `id`, `root`, and `schemaVersion` (`1`) when it starts,
if there is no record yet. When it publishes the dataset, it writes
`spyglassVersion` (the Spyglass version that saved it) and `lastScannedAt`
(the ISO timestamp); the two are always updated together. Listing the state
root's directories and reading their `workspace.json` records finds every
workspace scanned under it.

`output/` holds the dataset. The viewer reads it over `/data/…`, unchanged, and
anything else can read it from disk. The viewer and the library read it through
the same reader, which refuses a manifest whose `schemaVersion` does not match
the one this Spyglass writes (`5`).

Package names appear in file names with `/` replaced by `__`:
`@acme/db` becomes `@acme__db.json`.

## The dataset

The dataset's schema version is `5`, recorded as `schemaVersion` in
`manifest.json`. `manifest.json` names every file in the dataset, directly or
through `modules/index.json`.

| File | What it holds |
| --- | --- |
| `manifest.json` | Schema version (`5`), counts (`packages`, `modules`, `boundaries`, `concepts`, `patterns`), coverage (`complete` or `partial`), discovery (`declarationSource`, `packagePatterns`, `packagePatternsUnmatched`, `excludeUnmatched`, `unitsDiscovered`, `packagesFound`, `unitsAnalyzed`, and `unitsSkipped` with each skipped unit's `path`, `reason`, and parsed `name` when available), the paths of the workspace-level files (`files`), each lens's file and schema version (`lenses`), generation details (`mode`, `phases`, counts, timings), and one entry per package: its status, its declared dependencies (`declaredDependencies`: each of `dependencies`, `devDependencies`, `peerDependencies`, and `optionalDependencies` from `package.json`), and the paths of its report, projection, module shard, and internals (`internals` is absent when the scan left internals out or the package failed) |
| `workspace.json` | The whole workspace report: architecture, boundaries, concepts, evolution (churn, hotspots, change coupling, and change radius from the Git log, when `git` is available), the graph, ingestion diagnostics, and workspace intelligence |
| `packages/<name>.json` | One package's full report |
| `packages/<name>.projection.json` | That package's renderer-neutral projection |
| `modules/index.json` | Every file: id, package, path, role, kind, which shard holds it, and `fanIn` and `fanOut`, its import edges in and out within and across packages, counted from the edge shards |
| `modules/<name>.json` | File records for one package: concept roles, cross-package imports in and out, graph facts, gravity, evolution (churn, hotspot signals, co-change pairs) from the Git log, cautions |
| `modules/edges/<name>.json` | Every directed import whose source file the package owns |
| `projections/dependency-graph.json` | The package dependency graph the viewer lays islands out from |
| `projections/overview.json`, `package-roles.json`, `directions.json`, `boundaries.json`, `implementation-flow.json`, `behavior-flow.json`, `patterns.json`, `manifest.json` | The other workspace views |
| `concepts/index.json` | Every concept: id, name, kind, packages, centers, coverage |
| `dependencies/inventory.json` | Every package's declared dependencies from its `package.json` (packages without TypeScript analysis included), the edges resolved from a supported Bun text lockfile (`graph`), each edge from an analyzed package with its static import counts, and `usage`, recording which packages were analyzed for those counts and which were not |
| `lenses/<id>.json` | A view derived from the dataset, one file per lens: `package-sizes.json` (each package's dependency layer and file counts by kind), `file-roles.json` (internal fan-in cutoff and per-module roles `junction`, `mixed`, `commons`, or `unknown`), `import-traffic.json` (ordered cross-package `consumerFiles` and `supplierFiles`), `responsibility-groups.json` (responsibilities merged by modularity with anchor metadata), `frequent-change.json` (hotspots above the commit-percentile gate when Git history is available), `placement.json` (where exported symbols, files, folders, and packages are consumed relative to where they live: `fits`, `departs`, `spread`), `nesting.json` (workspace folder tree, file counts, path regions, and inter-region seams), `proximity.json` (unrelated responsibilities sharing a folder and related or co-changing files sitting apart), `domains.json` (declared domains from [configuration](/research/spyglass/reference/configuration), matched/unmatched facets, and domain-aware placement labels), and `rules.json` (declared rules, unmatched subjects, `require` violations, and missing checks read by [`spyglass check`](/research/spyglass/reference/cli#check)). Each lens carries its own schema version |
| `internals/<name>.json` | The package's internal structure: topology, symbol locality, responsibilities, primitive conventions, rewiring scenarios, and the review of them. Written by CLI scans and the library's `scan`, omitted by `scan.workspace` |

## Atomic publication

The dataset is assembled in memory by `spyglass_wasm.wasm` and published in one
move: during `write`, a scan writes every generated file into a temporary
`.stage-<uuid>` directory beside `output/` and swaps `output/` atomically once
all files are written. A running viewer or concurrent reader never sees a
half-written dataset. If a scan fails before publication, the staging directory
is removed and the previously published `output/` stays intact. Abandoned
`.stage-*` directories from interrupted runs are cleaned up automatically on
the next scan.
