---
title: Workspaces
description: Read project files with workspace.current, declare sibling repositories, and isolate workflow changes in declarative or scoped Git worktrees.
---

A `workspace` represents a directory Marbles operates on, backed by
[Workspaces](https://github.com/Francois-Esquire/foundry/blob/main/packages/workspaces/README.md).

## The current workspace (`workspace.current`)

With the default `.foundry/marbles/` folder, `workspace.current` points to the
project root above `.foundry`:

```ts
import { step, workspace } from "@foundry.sh/marbles";

export const listFiles = step("list-files").do(async () => {
  const files = await workspace.current.files();
  return files.map((file) => file.path);
});
```

Available operations on a workspace handle include `root`, `files()`,
`entries()`, `read(fileId)`, `save({ fileId, text, expectedDigest? })`,
`createFile({ path, text })`, `refresh()`, `scan()`, `summary()`, and `git`
(`status`, `diff`, `hasBranch`, `withWorktree`, `worktree`).

## Additional workspaces (`workspace({ path })`)

Declare another directory relative to the project root, or load one on demand:

```ts
import { step, workspace } from "@foundry.sh/marbles";

const docs = workspace({ path: "../docs" });

export const checkDocs = step("check-docs").do(async () => {
  const files = await docs.files();
  return files.length;
});
```

You can also load a workspace explicitly via `await workspace.load({ path })`.
A workspace declaration sets context for Marbles operations and sandbox mounts.
It does not restrict arbitrary Node or Bun filesystem calls.

## Git worktrees

Isolate edits or tests in a clean Git checkout in either of two ways:

### 1. Declarative worktree policy (whole run or workflow)

Set `worktree: true` or a policy object in `defineConfig` or
`workflow().config(...)`:

```ts
workflow("fix-issue")
  .config({
    worktree: {
      base: "main",
      branch: ({ runId }) => `marbles/${runId}`,
      cleanup: "on-success", // "always" | "on-success" | "never"
      ifNotGit: "skip",      // "skip" | "error"
    },
  })
  .build(() => fix());
```

Every step in the run inherits that worktree via `run.cwd`, `run.worktree`,
and `workspace.current`.

### 2. Scoped worktree inside a step (`withWorktree`)

```ts
import { run, step, workspace } from "@foundry.sh/marbles";

export const inspectCommit = step("inspect-commit").do(() =>
  workspace.current.git.withWorktree({ base: "HEAD" }, async (checkout) => {
    const result = await run.exec(["git", "rev-parse", "HEAD"]);
    return { revision: result.stdout.trim(), checkout: checkout.root };
  })
);
```

- Commands, agent sessions, and `sandbox({ mount: "." })` opened inside the
  callback automatically use the worktree directory.
- Uncommitted files disappear when the worktree is cleaned up. Return a commit
  SHA or persist an [artifact](/marbles/core/artifacts) before cleanup so
  downstream steps have durable evidence.
- `workspace` is also observable via `observe(workspace, ...)` for
  `workspace.created`, `workspace.updated`, `workspace.entries.changed`, and
  `workspace.removed`.

Next: [Sandboxes](/marbles/core/environments/sandboxes).
