---
title: History
description: Analyze earlier Git commits with spyglass scan --history to record historical workspace checkpoints and explore changes in the viewer.
---

```sh
spyglass scan /path/to/workspace --history
```

A plain scan already reads Git where it is available: churn, hotspots, and
change coupling come from the log. `--history` goes further and analyzes
the workspace as it was at earlier commits.

## What it needs

`git` on the PATH and a repository with at least one commit. Without one,
the scan saves the current dataset, then fails with
`Spyglass: Command failed: git rev-parse HEAD` and exit code 1.

## What it does

Spyglass walks the first-parent history of `HEAD` within the configured range
and selects checkpoints by the configured strategy: one per month by
default, at most twelve, with `HEAD` always included. Each checkpoint is
checked out into a temporary detached worktree, analyzed with the same
package-local analysis as the main scan, and removed. Your checkout, branch,
and index are not touched. Only committed state counts; uncommitted changes
are not part of any checkpoint.

Each checkpoint finds its packages from its own workspace declaration, as
the tree had it at that commit. A checkpoint from before the workspace
declared any packages is recorded as a snapshot with no packages, not as a
failure. The configuration is read once, from your working tree, and applies
to every checkpoint; a checkpoint's own `.foundry/spyglass/` is never run.

Checkpoints are analyzed one after another, and a checkpoint analyzed
before is reused from the cache. In a terminal, the live display adds a
history row with the checkpoints done; piped, the CLI prints no progress for
this part.

## What it writes

The history scan replaces `output/history/` with:

```text
history/
  manifest.json        the checkpoints, their status, the policy, and the range
  timeline.json        every first-parent commit in range, checkpoints marked
  entities.json        how modules and packages persist across checkpoints
  snapshots/<commit>.json
  deltas/<from>__<to>.json   between consecutive successful checkpoints
```

Range, count, and strategy come from `history` in the workspace's
[configuration](/research/spyglass/reference/configuration). The CLI has no flags for
them.

## In the viewer

A package that exists at some checkpoint and not at `HEAD` appears as a
wreck, dated by the last checkpoint that had it; selecting one flies the map
to it. A scan without `--history` replaces the dataset with a current-only
one, and the wrecks go with it.
