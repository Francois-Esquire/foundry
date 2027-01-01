---
title: Marbles Workspaces
description: Read and write project files with workspace, declare sibling repos, and isolate workflow edits in declarative or scoped Git worktrees.
sidebar:
  label: Workspaces
date: 2026-12-04
lastModified: 2027-01-01
---

A `workspace` represents a directory Marbles operates on, backed by
[Workspaces](https://github.com/Francois-Esquire/foundry/blob/main/packages/workspaces/README.md).

## The current workspace (`workspace`)

With the default `.foundry/marbles/` folder, `workspace` targets the project
root above `.foundry` directly. `workspace.current` returns the same workspace
as a handle you can pass, store, or compare:

```ts
import { step, workspace } from "@foundry.sh/marbles";

export const listFiles = step("list-files").do(async () => {
  const files = await workspace.files();
  const notes = await workspace.readText("notes.md");
  return { count: files.length, hasNotes: notes !== null };
});
```

Available operations on `workspace` (and any workspace handle) include:

- **Direct file access by repo-relative path:** `readText(path)` (returns
  `string | null`), `readBytes(path)` (returns `Uint8Array | null`), and
  `write(path, data)` (`string | Uint8Array`, creating missing parent
  directories).
- **Catalog & inspection:** `root`, `files()`, `entries()`, `read(pathOrId)`,
  `save({ fileId, text, expectedDigest })`, `createFile({ path, text })`,
  `refresh()`, `scan()`, `summary()`.
- **Git & worktrees (handles only):** `git` (`head`, `isDirty`, `status`,
  `hasBranch`, `worktree`, `worktrees`) on `workspace.current`
  and any other handle. For the current repository, use the top-level `git`
  word.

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

## Git (`git`)

Import `git` from `@foundry.sh/marbles` to inspect the active workspace or
worktree repository:

```ts
import { git, step } from "@foundry.sh/marbles";

export const repoCheck = step("repo-check").do(async () => ({
  head: await git.head(),
  dirty: await git.isDirty(),
  hasMain: await git.hasBranch("main"),
}));
```

## Git worktrees (`worktree`)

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
  .next(fix);
```

Every step in the run inherits that worktree via `run.cwd`, `worktree.current`,
`git`, and `workspace`.

### 2. Explicit worktree inside a step (`worktree.create`)

`worktree.create` has two forms. Give it a body to run work inside a
throwaway worktree. It cuts the worktree from the current workspace, runs the
body with that worktree as the active checkout, and removes it when the body
returns or throws:

```ts
import { run, step, worktree } from "@foundry.sh/marbles";

export const testMain = step("test-main").do(() =>
  worktree.create({ base: "main" }, async (wt) => {
    const result = await run.exec(["bun", "test"], { throwOnError: false });
    return { checkout: wt.root, exitCode: result.exitCode };
  })
);
```

Sessions and `run.exec` inside the body use the worktree as their working
directory. Options are optional: `worktree.create(async (wt) => { ... })`
cuts from `HEAD`. The call resolves to whatever the body returns. In a script
with no host the body still runs and the worktree is still removed, but nothing
ambient switches: `workspace.current` and `git` stay as they were and
`worktree.current` is `null`.

Without a body, `worktree.create(options?)` returns a handle. Let
`await using` remove it automatically when the scope exits (or call
`await wt.remove()` manually):

```ts
import { step, worktree } from "@foundry.sh/marbles";

export const verifyCommit = step("verify-commit").do(async () => {
  await using wt = await worktree.create({ base: "HEAD" });
  await wt.exec(["bun", "test"]);
  return {
    head: await wt.git.head(),
    dirty: await wt.git.isDirty(),
    checkout: wt.root,
  };
});
```

- `base` defaults to `"HEAD"`. Pass `branch` to create a new branch, and set
  `reuse: true` to check out an existing branch cleanly without a detached HEAD.
- Each `WorktreeHandle` exposes `root`, `branch`, `repository`, `git` (scoped to
  the worktree), `exec(argv, options?)` (runs commands in `wt.root`), workspace
  file operations (`files()`, `read(...)`, `save(...)`, etc.), `remove()`, and
  `[Symbol.asyncDispose]()`.
- Use `worktree.current` to read the active run/workflow worktree and
  `worktree.list()` to list active worktrees in the repository.
- Uncommitted files disappear when the worktree is cleaned up. Return a commit
  SHA or persist an [artifact](/marbles/core/artifacts) before cleanup so
  downstream steps have durable evidence.
- The handle form gives you an explicit handle (`wt.exec(...)`,
  `cwd: wt.root`, `wt.git`, `wt.files()`) without changing ambient `run.cwd` or
  `workspace.current`. Use the body form when `run.cwd`, `run.exec`, and
  sessions should use the worktree for the duration of the body.
- `workspace` is also observable via `observe(workspace, ...)` for
  `workspace.created`, `workspace.updated`, `workspace.entries.changed`, and
  `workspace.removed`.

Next: [Sandboxes](/marbles/core/environments/sandboxes).
