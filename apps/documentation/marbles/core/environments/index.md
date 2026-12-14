---
title: Environments
description: Choose where a Marbles step runs and which files it can access using workspaces, temporary Git worktrees, sandbox isolation, and shared environments.
sidebar:
  label: Overview
---

An environment decides where files live and where commands and agent sessions
execute. Marbles gives you two environment primitives:

| Export | What it represents |
| --- | --- |
| [`workspace`](/marbles/core/environments/workspaces) | A project directory on disk, with file inventory and Git worktree operations. |
| [`sandbox`](/marbles/core/environments/sandboxes) | An isolated container that mounts a workspace or boots from seed files. |

Exports in this pillar: `workspace`, `sandbox`.

## Choose the right environment

| Need | Use |
| --- | --- |
| Read or inspect the current project | `workspace.current` |
| Work on a sibling repository | `workspace({ path: "../website" })` |
| Isolate edits on a throwaway Git checkout | `worktree` policy in `defineConfig` / `workflow().config(...)`, or `workspace.current.git.withWorktree(...)` |
| Isolate command execution and network access | `sandbox(...)` configured on the run, workflow, or step |

## Shared run environments

You can set default environments at the workspace level in
[`.foundry/marbles/index.ts`](/marbles/core/configuration) or per workflow via
`workflow().config(...)`:

```ts
import { sandbox, step, workflow, workspace } from "@foundry.sh/marbles";

const api = workspace({ path: "../api" });
const box = sandbox({ image: "docker.io/oven/bun:1-slim", mount: "." });

export const verify = workflow("verify")
  .config({
    workspace: api,
    worktree: { base: "main", cleanup: "on-success" },
    sandbox: box,
  })
  .build(() => runChecks());
```

Once configured on a run or workflow:

- `run.workspace`, `run.worktree`, `run.cwd`, and `await run.sandbox()` (plus
  their `workflow.*` counterparts) expose the active environment to every step
  and nested workflow.
- `run.exec(...)`, `step().exec(...)`, and `agent.session(...)` automatically
  inherit the active worktree directory and auto-drill into the active sandbox.
- A workflow's `sandbox: box` is lazily booted on first use and shared across
  steps in that workflow run. Pass `sandbox: false` in `defineConfig` (for
  example in CI) or in `run.exec(..., { sandbox: false })` to opt out.

Explore each piece:
- [Workspaces](/marbles/core/environments/workspaces)
- [Sandboxes](/marbles/core/environments/sandboxes)
