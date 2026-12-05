---
title: Start Here
description: Install @foundry.sh/spyglass or build from source, scan a TypeScript workspace via WebAssembly, open the local viewer, and migrate from Atlas.
---

Spyglass installs one command, `spyglass`, and a library powered by its
universal `spyglass_wasm.wasm` engine. `scan` and `export` run natively via
WebAssembly on both Bun and Node; `serve` and the local viewer require
[Bun](https://bun.sh) 1.3.14 or newer. To build it from a Foundry checkout, use
the Bun version in the [root manifest](https://github.com/Francois-Esquire/foundry/blob/main/package.json).

```sh
git clone https://github.com/Francois-Esquire/foundry.git
cd foundry && bun install
bun run --filter @foundry.sh/spyglass build
bun run spyglass -- --help
```

Inside the repository the command is `bun run spyglass -- …`. The rest of these
pages write `spyglass …`; substitute that form. Or install the published
package with `bun add -g @foundry.sh/spyglass`, which puts `spyglass` on your
PATH.

## Scan and view

```sh
spyglass scan /path/to/workspace
spyglass serve /path/to/workspace
```

`scan` analyzes the workspace, prints its progress on stderr, and ends with
the line `Dataset saved to …`. `serve` starts a local server for that saved
dataset and prints `Spyglass: http://127.0.0.1:4173/`. Running
`spyglass /path/to/workspace` with no subcommand scans, serves, and opens the
browser. Paths default to the current directory.

Four more commands read the saved dataset without scanning:

```sh
spyglass report @acme/db /path/to/workspace           # one package's report in the terminal
spyglass lens placement /path/to/workspace            # one lens, such as where each place is used
spyglass check /path/to/workspace                     # evaluate declared architecture rules
spyglass export ./spyglass-viewer /path/to/workspace  # a static viewer: the viewer and the dataset as static files
```

A workspace is a directory whose workspace declaration lists package
patterns, in `pnpm-workspace.yaml` or `package.json#workspaces`. Spyglass looks
in every directory they match. A package counts when it has a
`package.json` with a name and at least one `.ts` or `.tsx` file. Exclusions,
domains, and rules go in the workspace's static JSON
[configuration](/research/spyglass/reference/configuration),
`.foundry/spyglass/config.json`.

## What you get

The dataset is saved under `~/.foundry/spyglass/`, in a directory named by the
workspace id, so two checkouts never share state. Nothing is written inside
the workspace. When `git` is available on the PATH, a scan reads Git evolution
signals automatically. Each scan stages its dataset and replaces `output/` in
one atomic swap when it finishes, so a running viewer never sees partial files.

The viewer binds to `127.0.0.1` and serves the saved dataset as static files.
Open it, and the map shows one island per package. Continue with
[explore the map](/research/spyglass/guides/explore-the-map).

## Flags

Each command takes only the flags that apply to it.

| Flag | Effect |
| --- | --- |
| `--state <dir>` | Use this state root instead of `~/.foundry/spyglass` |
| `--port <number>` | Serve on this port; the default is `4173` and `0` picks a free one |
| `--no-open` | Do not open the browser automatically |
| `--json` | Emit JSON output |
| `--format <text\|markdown\|json>` | Select output format (`text`, `markdown`, or `json`) |
| `--quiet` | Suppress progress output |
| `-h`, `--help` | Print usage text and exit `0` |
| `-v`, `--version` | Print version and exit `0` |

Everything else is in the [CLI reference](/research/spyglass/reference/cli).

## Moving from Atlas

The product, package, and command are now Spyglass, `@foundry.sh/spyglass`, and
`spyglass`. Configuration is static JSON at `.foundry/spyglass/config.json`;
legacy executable files under `.foundry/spyglass/` (such as `*.ts`) and the
legacy `semantics` key in `foundry.config.json` are rejected.

New workspaces save state under `~/.foundry/spyglass/<id>`. Existing workspaces
continue to use saved state under `~/.foundry/atlas/<id>` when no
`~/.foundry/spyglass/<id>` directory exists; an explicit `--state` always wins.
Existing static exports containing `.atlas-static-viewer.json` can be safely
refreshed by `spyglass export`; new exports write `.spyglass-static-viewer.json`.
