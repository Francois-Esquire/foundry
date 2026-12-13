---
title: Workspaces
description: Read and write project files directly with workspace, declare sibling repositories, and isolate workflow changes in declarative or scoped Git worktrees.
---

A `workspace` represents a directory Marbles operates on, backed by
[Workspaces](https://github.com/Francois-Esquire/foundry/blob/main/packages/workspaces/README.md).

## The current workspace (`workspace`)

With the default `.foundry/marbles/` folder, `workspace` targets the project
root above `.foundry` directly (and `workspace.current` remains available as an
alias):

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
  `string | null`), `readBytes(path)` (returns `Uint8Array | null`),
  `write(path, data)` (`string | Uint8Array`, creating missing parent
  directories), and `read(pathOrId)`.
- **Catalog & inspection:** `root`, `files()`, `entries()`,
  `save({ fileId, text, expectedDigest })`, `createFile({ path, text })`,
  `refresh()`, `scan()`, `summary()`.
- **Git & worktrees:** `withWorktree(options?, fn)` and `git` (`status`,
  `head`, `isDirty`, `hasBranch`, `withWorktree`, `worktree`, `worktrees`).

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
      reuse: false,          // true checks out an existing branch instead of failing
      cleanup: "on-success", // "always" | "on-success" | "never"
      ifNotGit: "skip",      // "skip" | "error"
    },
  })
  .do(() => fix());
```

Every step in the run inherits that worktree via `run.cwd`, `run.worktree`,
`run.workspace`, and `workspace`.

### 2. Scoped worktree inside a step (`workspace.withWorktree`)

`workspace.withWorktree` defaults to `{ base: "HEAD" }`, so options are
optional:

```ts
import { step, workspace } from "@foundry.sh/marbles";

export const inspectCommit = step("inspect-commit").do(() =>
  workspace.withWorktree(async (checkout) => {
    const revision = await checkout.git.head();
    const readme = await checkout.readText("README.md");
    return { revision, checkout: checkout.root, hasReadme: readme !== null };
  })
);
```

To create or resume a branch, pass `{ base?, branch?, reuse? }`:

```ts
await workspace.withWorktree({ branch: "feat/fix", reuse: true }, async (checkout) => {
  const dirty = await checkout.git.isDirty();
  return { branch: checkout.branch, dirty };
});
```

- The callback receives a `WorktreeHandle` with `root`, `branch`, `repository`,
  `git`, `worktree`, and all workspace file helpers (`readText`, `readBytes`,
  `write`, `files`, etc.).
- Ambient `workspace`, `run.cwd`, `run.workspace`, `run.worktree`,
  `run.exec(...)`, agent sessions, and `sandbox({ mount: "." })` opened inside
  the callback automatically target the worktree directory.
- Uncommitted files disappear when the worktree is cleaned up. Return a commit
  SHA or persist an [artifact](/marbles/core/artifacts) before cleanup so
  downstream steps have durable evidence.
- `workspace` is also observable via `observe(workspace, ...)` for
  `workspace.created`, `workspace.updated`, `workspace.entries.changed`, and
  `workspace.removed`.

Next: [Sandboxes](/marbles/core/environments/sandboxes).
