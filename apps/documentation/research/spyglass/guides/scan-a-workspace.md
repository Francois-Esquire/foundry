---
title: Scan a Workspace with Spyglass
description: Learn what spyglass scan reads, each WebAssembly scan phase, dataset storage layout, atomic swaps, and workspace error handling.
sidebar:
  label: Scan a workspace
date: 2026-12-05
lastModified: 2027-01-01
---

```sh
spyglass scan /path/to/workspace
```

A scan turns a directory of packages into a dataset the viewer can read. It
never writes inside the workspace. When the workspace has static JSON
configuration at `.foundry/spyglass/config.json`, the scan reads it before
analysis and never executes workspace code; see
[Configuration](/research/spyglass/reference/configuration).

## What counts as a workspace

Spyglass reads the workspace declaration: the `packages` list in
`pnpm-workspace.yaml` when that file has one, or else the `workspaces`
patterns in the root `package.json`, as an array or as
`{ "packages": [...] }`. The same package patterns decide which directories
are units and define the TypeScript program and the entry points for import
analysis. Without a workspace declaration, a root `package.json` with a name
and TypeScript sources is scanned as a standalone package. A directory with
neither is not scanned: the scan fails with `Directory <root> has no
workspace declaration or named TypeScript package. Spyglass reads
pnpm-workspace.yaml, package.json#workspaces, or a standalone package.json.`
The root `package.json`'s `name` becomes the workspace name.

A package pattern without `*` (`docs`) matches that directory. A pattern
with `*` is expanded at its first `*`, one level: `apps/*` matches every
child directory of `apps`, and so do `apps/**` and `apps/*/lib`. A leading
`./` and a trailing slash are dropped. Spyglass ignores `!` negations, in
discovery and in analysis alike, so put negated directories under `exclude`
instead; it also ignores a pattern that resolves to the workspace root or
escapes it. A pattern that matches no directory is recorded in the manifest
as `packagePatternsUnmatched`, not as an error, and a directory that two
patterns match is a unit once. The manifest counts every matched directory
as `unitsDiscovered`, and the units that are packages as `packagesFound`.

Every directory a pattern matches is a unit. A unit with a `package.json`
that has a name and at least one `.ts` or `.tsx` file that is not a
declaration file is analyzed as a package. Everything else is skipped with a
reason that lands in the manifest:

| Reason | Meaning |
| --- | --- |
| `generated output` | A build directory such as `dist`, `build`, `out`, or `coverage` |
| `gitignored` | Matched by a `.gitignore` between the root and the directory |
| `excluded` | Listed under `exclude` in the workspace's [configuration](/research/spyglass/reference/configuration) |
| `no package manifest` | No `package.json` |
| `analysis unsupported` | No TypeScript source |

`.git`, `.foundry`, `node_modules`, and generated output directories (`dist`,
`build`, `out`, `coverage`, `.next`, `.turbo`, `.cache`, `storybook-static`) are
never entered (other unignored hidden directories may still be walked unless
excluded or gitignored), and symbolic links, binary files, and files larger than
2 MiB are skipped during the walk.
Within a unit, files under `test/fixtures/` and build configuration files such
as `*.config.ts` are left out of analysis. To leave a unit out, list it under
`exclude` in the workspace's
[configuration](/research/spyglass/reference/configuration); an exclusion that
matches no unit is recorded as `excludeUnmatched`.

## What a scan does

Progress lines go to stderr, one per phase, from `spyglass scan` and from the
default `spyglass <path>` alike:

```text
walk           collect manifests, .gitignore layers, config.json, and source files
git            read Git commit history and tracked files when git is available
discover       resolve package patterns, exclusions, and skipped units
prepare        build the in-memory TypeScript program and module graph
analyze: …     analyze each package's symbols, complexity, gravity, boundaries, and internals
derive         derive workspace reports, concepts, evolution signals, and lenses
assemble       assemble the dataset manifest and virtual files in memory
write          stage every dataset file and swap output/ atomically
```

The CLI runs the analysis phases in Bun. Node.js programs can run the same engine through the [library](/research/spyglass/reference/library). To analyze a public GitHub repository without a local checkout, use the [browser scanner](https://foundry.sh/spyglass/scan/).

Git is read automatically when `git` is on the PATH and the directory is a Git
repository: churn, hotspots, and change coupling come from `git log`. A
directory that is not a repository scans fine and those sections are empty.

The scan ends with `Dataset saved to <dir>` on stdout; with `--json` or
`--format json`, its result is JSON instead, and `--quiet` silences progress
output on stderr.

## Where it goes

```text
~/.foundry/spyglass/<id>/
  workspace.json   workspace record: root, id, Spyglass version, last scan
  lock             held while a scan or export runs
  output/          published dataset (swapped atomically via temporary .stage-<uuid>)
```

`<id>` is derived from the resolved path, so a symlinked path and its target
share one state directory and two checkouts never do. `--state <path>`
replaces `~/.foundry/spyglass`. The files are described in the
[output reference](/research/spyglass/reference/output).

## Atomic publication and re-scans

Each scan runs the full `spyglass_wasm.wasm` pipeline in memory with no
on-disk analysis `cache/` directory. During `write`, Spyglass writes every
generated dataset file into a temporary `.stage-<uuid>` directory beside
`output/` and then replaces `output/` in one atomic swap. A running viewer or
concurrent reader never sees a half-written dataset.

Abandoned `.stage-*` directories left behind by an interrupted scan are removed
automatically when the next scan starts. If a scan fails at any phase before
publication, its staging directory is deleted and the previously published
`output/` stays intact.

## When a scan fails

Spyglass prints `Spyglass: <message>` on stderr and exits with code `1`; bad
arguments exit with code `2`. The messages you are most likely to meet:

- `Workspace path does not exist`, or `Workspace is not a directory`: the
  path names nothing, or a file.
- Invalid configuration errors: invalid JSON, symlinked `.foundry` paths, or
  legacy executable `.foundry/spyglass/*.ts` files stop the scan before any
  analysis runs; see [Configuration](/research/spyglass/reference/configuration).
- `Workspace … is being scanned or exported by process …`: another scan of the
  same workspace is running or an export is copying its dataset; one at a time
  holds a state directory, and the second fails instead of waiting. A lock left
  by a process that has exited is taken over.
- `The viewer's files are missing from <path>`: the default command or `serve`
  finds no built viewer. The default command checks before it scans, so nothing
  is scanned. Reinstall the package or, from source, build it; or use `scan`
  alone.
- `No dataset found for <root>. Run spyglass scan to save one.`: `serve`,
  `report`, `lens`, `check`, or `export` on a workspace that has never been
  scanned with this `--state`. Run `spyglass scan` first.
- `Spyglass reads dataset schema version 5; this dataset has version <n>`:
  `serve`, `report`, `lens`, `check`, or `export` on a dataset saved by another
  Spyglass version. Scan again.
- `The dataset has no <id> lens. Run spyglass scan again.`: `lens` on a
  dataset saved before that lens existed. Scan again.
- A port in use: found after the scan, which has already saved the dataset.
  Serve it on another port with `spyglass serve --port <number>`.
