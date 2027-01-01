---
title: One Marbles Workflow, Three Ways
description: Run the exact same Marbles step definition from the CLI, an embedded TypeScript engine, and an MCP client without changing its code.
sidebar:
  label: One workflow, three ways
date: 2026-12-04
lastModified: 2027-01-01
---

A Marbles definition does not depend on what launches it. This page runs one
step, `count`, three ways: through the CLI, an embedded engine, and an MCP
server. No model account is required.

## The step

`count` counts workspace files ending in a given extension (requires `zod`):

<include>/_shared/marbles/reference/embedding/count.ts</include>

Exporting `count` registers it with the CLI catalog and lets your own program
import it directly.

## 1. From the CLI

Save the module as `.foundry/marbles/count.ts` and trigger it from the project
root:

```sh
marbles trigger count --input '{"extension":".ts"}'
```

`marbles trigger` attaches the workspace to the Marbles daemon, runs `count`,
prints the JSON result, and exits. Stop the daemon later with `marbles stop`.
See the [CLI reference](/marbles/reference/cli).

## 2. From your own program

`@foundry.sh/marbles/lib` builds an `Engine` from explicit stores. This host
keeps everything in memory with no agent or sandbox runtime:

<include>/_shared/marbles/reference/embedding/standalone.ts</include>

Nothing here starts the daemon, scans `.foundry/marbles/`, or writes to disk.
`engine.run` waits for the result, `engine.launch` returns a run ID
immediately, and `engine.execute(count, input)` runs an unregistered
definition. See [Embedding the engine](/marbles/reference/embedding/engine).

## 3. From an MCP client

An MCP client spawns `marbles mcp` over stdio. Because the MCP server does not
start the daemon, host the workspace first with `marbles start`:

<include>/_shared/marbles/reference/embedding/mcp-client.ts</include>

`enqueue_workflow` returns a run `id` right away without waiting. Call `get`
(`resource: "run"`) to poll status and read `output` once settled. You can also
watch the run from any terminal with `marbles watch <runId>`.

Closing the MCP client leaves the daemon and any running jobs active. See the
[MCP reference](/marbles/reference/mcp) for the full tool list.

## What changes between them

| | CLI | Embedded engine | MCP |
| --- | --- | --- | --- |
| Where the step runs | Marbles daemon | Your process | Marbles daemon |
| Run history on disk | Yes, under `$FOUNDRY_ROOT` | Only if you pass `dataDir` | Yes, under `$FOUNDRY_ROOT` |
| Schedules and monitors | Run in the daemon | Only if you drive them | Run in the daemon |
| Who answers `run.ask` | Dashboard Feed | Your program (`askable: true`) | Dashboard Feed |
| Waits for result | Yes (unless `--async`) | `run` waits; `launch` does not | No; poll `get` (`resource: "run"`) |
