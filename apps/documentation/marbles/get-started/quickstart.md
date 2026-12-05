---
title: First automation
description: Build a pre-push Marbles automation step by step, starting with one step, composing parallel checks, and adding a coding agent review.
sidebar:
  label: First automation
---

This guide builds a pre-push check in three small steps. The first needs only
the CLI from [Setup](/marbles/get-started/installation). The second adds `zod`.
The third adds an `agent` review using an installed Claude Code or Codex CLI.

## Run one step

Save this file as `.foundry/marbles/inventory.ts`:

```ts
import { feed, step, workspace } from "@foundry.sh/marbles";

export const inventory = step("inventory").do(async () => {
  const files = await workspace.current.files();
  feed.log(`Found ${files.length} files`);
  return { files: files.length };
});
```

Exporting `inventory` registers it in the catalog. `workspace.current` points
to your project root, `feed.log` writes to the run stream, and the returned
JSON object becomes the step result.

```sh
marbles list
marbles trigger inventory
```

`marbles list` prints `inventory`. `marbles trigger inventory` runs it, prints
your log line, and outputs a JSON object like `{"files":12}`.

## Compose parallel checks

Save `.foundry/marbles/pre-push.ts` to run lint and tests side by side:

```ts
import { step, workflow } from "@foundry.sh/marbles";
import { z } from "zod";

const command = z.object({ exitCode: z.number(), stderr: z.string() });

const lint = step("lint").exec("bun run lint", { check: false });
const tests = step("tests").exec("bun run test", { check: false });

const verdict = step("verdict")
  .input(z.object({ lint: command, tests: command }))
  .do(({ lint: lintResult, tests: testResult }) => ({
    lint: lintResult.exitCode === 0,
    tests: testResult.exitCode === 0,
  }));

export const prePush = workflow(
  "pre-push",
  verdict.parallel({ lint: lint(), tests: tests() })
);
```

Swap in your own repo commands, then run:

```sh
marbles trigger pre-push
```

Three rules govern this tree.

- `.exec("bun run test", { check: false })` turns a single command into a step
  returning `{ exitCode, stdout, stderr }`. Passing `check: false` returns a
  nonzero exit code as data instead of failing the step.
- `verdict` declares its children in `.input(...)`. Children finish first, and
  their results arrive directly in the parent callback.
- `.parallel(...)` runs `lint()` and `tests()` concurrently. Calling a step
  definition locks it as a node without executing it.

## Add an agent review

With an authenticated agent CLI and its
[provider adapter](/marbles/get-started/installation#install-a-provider-adapter),
add a reviewer beside lint and tests:

<include>./_example/pre-push.ts</include>

`agent(...)` declares instructions. Inside the step, `reviewer.generate(...)`
runs one turn bound to the step's working directory, output stream, and
cancellation signal. `marbles trigger pre-push` now returns lint, tests, and
review findings together.

A prompt telling an agent not to edit files is only an instruction. To isolate
an agent when reviewing a committed branch or commit SHA, add
`.config({ worktree: true })` on the workflow or wrap the call in
`workspace.current.git.withWorktree(...)` (a fresh worktree checks out a commit,
not uncommitted working-tree edits). See
[Workspaces](/marbles/core/environments/workspaces#git-worktrees).

## Edit and rerun

Change a prompt or command and run `marbles trigger pre-push` again. The
Marbles daemon watches `.foundry/marbles/` and hot-loads a new engine
generation automatically, so you never have to restart it.

Inspect past runs with `marbles runs`. History lives under
`~/.foundry/marbles/` while your scripts stay in Git.

Next: [Dashboard and approvals](/marbles/get-started/marbles-ui).
