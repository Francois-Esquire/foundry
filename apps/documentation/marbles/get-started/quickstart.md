---
title: Marbles Quickstart
description: Build a pre-push Marbles automation step by step, starting with one step, composing parallel checks, and adding a coding agent review.
sidebar:
  label: First automation
date: 2026-11-12
lastModified: 2027-01-01
---

Start with one step, then run lint and tests in parallel. You only need the
Marbles CLI from [Setup](/marbles/get-started/installation) for those checks.
For the diff review, you’ll also need a coding agent such as Claude Code or Codex.

## Run one step

Save this file as `.foundry/marbles/inventory.ts`:

<include>/_shared/marbles/inventory.ts</include>

Exporting `inventory` registers it in the catalog. `workspace` points
to your project root, `feed.log` writes to the run stream, and the returned
JSON object becomes the step result.

```sh
marbles list
marbles trigger inventory
```

`marbles list` prints `inventory`. `marbles trigger inventory` runs it, prints
your log line, and outputs a JSON object like `{"files":12}`.

## Compose parallel checks

Save the following workflow as `.foundry/marbles/pre-push.ts`.

```ts
import { step, workflow } from "@foundry.sh/marbles";

const lint = step("lint").exec("bun run lint");
const tests = step("tests").exec("bun run test");

export const prePush = workflow("pre-push").parallel({ lint, tests });
```

Swap in your project’s lint and test commands, then run the workflow.

```sh
marbles trigger pre-push
```

`.exec()` runs one command per step. `.parallel({ lint, tests })` starts both
steps together. If both pass, you get each command’s `exitCode`, `stdout`, and
`stderr` under its own key. If either command exits with a nonzero code, the
workflow fails.

## Add an agent review

With an authenticated agent CLI and its
[provider adapter](/marbles/get-started/installation#install-a-provider-adapter),
add a reviewer alongside the two command steps.

<include>/_shared/marbles/pre-push.ts</include>

`agent(...)` declares instructions. Inside the step, `reviewer.generate(...)`
runs one turn bound to the step's working directory, output stream, and
cancellation signal. Run `marbles trigger pre-push` again. On success, you’ll
see the reviewer’s notes under `review` alongside the `lint` and `tests` results.

A prompt telling an agent not to edit files is only an instruction. To isolate
an agent when reviewing a committed branch or commit SHA, add
`.config({ worktree: true })` on the workflow (a fresh worktree checks out a
commit, not uncommitted working-tree edits). For explicit command or file checks
in a separate checkout, use `await using wt = await worktree.create(...)`. See
[Workspaces](/marbles/core/environments/workspaces#git-worktrees-worktree).

## Edit and rerun

Change a prompt or command and run `marbles trigger pre-push` again. The
Marbles daemon watches `.foundry/marbles/` and hot-loads a new engine
generation automatically, so you never have to restart it.

Inspect past runs with `marbles runs`. History lives under
`~/.foundry/marbles/` while your scripts stay in Git.

Next: [Dashboard and approvals](/marbles/get-started/marbles-ui).
