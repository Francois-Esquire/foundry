---
title: Marbles Environments
description: Choose where a Marbles step runs and which files it accesses using workspaces, Git worktrees, sandboxes, and shared environments.
sidebar:
  label: Overview
date: 2026-12-04
lastModified: 2027-01-01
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
| Read or inspect the current project | `workspace` |
| Work on a sibling repository | `workspace({ path: "../website" })` |
| Isolate edits on a throwaway Git checkout | `worktree` policy in `defineConfig` / `workflow().config(...)`, or `worktree.create(...)` |
| Isolate command execution and network access | `sandbox(...)` configured on the run, workflow, or step |

## Shared run environments

You can set default environments at the workspace level in
[`.foundry/marbles/index.ts`](/marbles/core/configuration) or per workflow via
`workflow().config(...)`:

```ts
import { sandbox, step, workflow, workspace } from "@foundry.sh/marbles";

const api = workspace({ path: "../api" });
const box = sandbox({ image: "docker.io/oven/bun:1-slim", mount: "." });
const runChecks = step("checks").exec("bun test");

export const verify = workflow("verify")
  .config({
    workspace: api,
    worktree: { base: "main", cleanup: "on-success" },
    sandbox: box,
  })
  .next(runChecks);
```

Once configured on a run or workflow:

- `workspace`, `worktree.current`, `run.cwd`, and `sandbox.current`
  expose the active environment to every step and nested workflow.
- `run.exec(...)`, `step("name").exec(...)`, and `agent.session(...)` automatically
  inherit the active worktree directory and auto-drill into the active sandbox.
- A workflow's `sandbox: box` is lazily booted on first use and shared across
  steps in that workflow run. Pass `sandbox: false` in `defineConfig` (for
  example in CI) or in `run.exec(..., { sandbox: false })` to opt out.

Explore each piece:
- [Workspaces](/marbles/core/environments/workspaces)
- [Sandboxes](/marbles/core/environments/sandboxes)
