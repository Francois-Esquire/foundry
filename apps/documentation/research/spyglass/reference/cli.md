---
title: Spyglass CLI Reference
description: "Reference for the spyglass CLI binary: scan, serve, export, report, lens, and check commands, flags, output formats, and exit codes."
sidebar:
  label: CLI
date: 2026-12-05
lastModified: 2027-01-01
---

The same scans and server are available from code: see the
[library](/research/spyglass/reference/library).

## Usage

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

The first argument is a command only when it is `scan`, `serve`, `export`,
`report`, `lens`, or `check`; anything else is treated as the workspace path for
the default command (`spyglass [path]`). A directory named like a command can be
written as a path such as `spyglass ./report`. The path defaults to the current
directory and must be an existing directory.

## Flags

| Flag | Commands | Default | Effect |
| --- | --- | --- | --- |
| `--state <dir>` | all | `~/.foundry/spyglass` | Override the dataset state root. Each workspace writes into `<state>/<id>/`. |
| `--port <number>` | `spyglass`, `serve` | `4173` | Local port to listen on (`0` chooses a free port). |
| `--no-open` | `spyglass`, `serve` | open | Do not open the browser automatically. |
| `--json` | `scan`, `report`, `lens`, `check` | off | Emit JSON output. Cannot be combined with a non-`json` `--format`. |
| `--format <format>` | `scan`, `report`, `lens`, `check` | `text` | Output format (`text`, `markdown`, or `json`; `scan` accepts `text` or `json`). |
| `--quiet` | `spyglass`, `scan` | off | Suppress progress lines on stderr. |
| `-h`, `--help` | all | | Print usage text and exit `0`. |
| `-v`, `--version` | all | | Print version and exit `0`. |

## Default command

`spyglass [path]` scans the workspace at `path`, saves the dataset, starts the
local viewer server, and opens the browser unless `--no-open` is passed. Runs
until `SIGINT` or `SIGTERM`.

## Scan

`spyglass scan [path]` analyzes the workspace with the universal
`spyglass_wasm.wasm` engine and atomically publishes the dataset to the
workspace's state directory. Prints `Dataset saved to <dir>` on stdout (or JSON
`{ "manifest", "output" }` with `--json` / `--format json`).

## Serve

`spyglass serve [path]` serves the previously saved dataset for `path` without
rescanning. Prints the URL and workspace path on stdout and listens until
interrupted.

## Export

`spyglass export <dir> [path]` writes a self-contained static viewer bundle
plus the saved dataset for `path` into `<dir>`. See
[Export and share a map](/research/spyglass/guides/export-and-share).

## Report

`spyglass report [package] [path]` prints a workspace summary when no package
target is given, or a package report for `<package>`. A single path-like
argument (such as `.`, `./ws`, or an absolute path) selects the workspace
report for that directory.

## Lens

`spyglass lens <id> [path]` prints a lens from the saved dataset. Supported
lens IDs are: `domains`, `file-roles`, `frequent-change`, `import-traffic`,
`nesting`, `package-sizes`, `placement`, `proximity`, `responsibility-groups`,
and `rules`.

## Check

`spyglass check [path]` evaluates the saved `rules` lens against the dataset.
Exits `0` when clean or when no rules are declared, `3` when one or more
`require` rules are violated, and `1` when a required check could not run. See
[Domains and CI checks](/research/spyglass/guides/rules-and-ci).

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | Success (or `--help` / `--version`, or `check` with no violations) |
| `1` | Runtime failure (missing directory, missing saved dataset, analysis error, or invalid config) |
| `2` | Bad CLI arguments (unknown option, invalid port/format, conflicting `--json`/`--format`, or wrong positional count) |
| `3` | `spyglass check` found one or more rule violations |
