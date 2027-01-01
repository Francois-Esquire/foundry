---
title: Call Marbles from Your Agent
description: Connect Claude Code, Codex, OpenCode, or another MCP client to Marbles so your agent can dispatch named workflows and manage tasks.
sidebar:
  label: Call from your coding agent
date: 2026-12-04
lastModified: 2027-01-01
---

Once a routine is exported as a named workflow in `.foundry/marbles/`, you do
not have to explain it to your coding agent ever again. Connect your editor or
CLI agent to `marbles mcp` and ask it to dispatch the workflow by name.

## 1. Register the MCP server once

Register `marbles mcp` globally in your MCP client—no `--source` path, `cwd`,
or worktree configuration needed.

In Claude Code:

```sh
claude mcp add --scope user marbles -- marbles mcp
```

For [OpenCode](https://opencode.ai/docs/mcp-servers/#local), register Marbles as a local MCP server.

```sh
opencode mcp add marbles --global -- marbles mcp
```

Or in an MCP JSON config:

```json
{
  "mcpServers": {
    "marbles": {
      "command": "marbles",
      "args": ["mcp"]
    }
  }
}
```

## 2. Host the workspace

`marbles mcp` connects to the running Marbles daemon on demand and never starts
it on its own. Start the daemon once in your project root to host its workflows
and definitions:

```sh
marbles start
```

Verify your workflows are registered:

```sh
marbles list
```

`marbles mcp` resolves your active workspace automatically from MCP client
roots, your working directory (including subdirectories and git worktrees), or
an explicit `workspace` selector.

## 3. Dispatch a workflow by name

In chat, tell your agent:

> "Run the `pre-push` workflow and check its result."

Behind the scenes, your agent calls:

1. `list` (`resource: "definitions"`, `fields: ["name", "inputSchema"]`) to see
   registered workflow names and input schemas (or `get` with
   `resource: "definition"` for one definition's full details).
2. `enqueue_workflow` (`name: "pre-push"`) to start the run and get back its
   run `id` immediately.
3. `get` (`resource: "run"`, `id: "<id>"`) to read status and `output` once
   the run completes.

If the workflow hits `run.ask.approval`, `get` reports `status: "suspended"`
and the approval prompt waits in your `marbles` dashboard Feed until you sign
off. You can also stream any MCP-dispatched run from a terminal with
`marbles watch <id>`.

## 4. Share the task backlog

Your coding agent also gets the Marbles task tools (`create_tasks`,
`update_tasks`, and `list` with `resource: "tasks"` and
`filter: { ready: true }`). When your agent files a follow-up task tagged
`checks`, any `observe(tasks, ...)` loop you wrote picks it up right away.

See the [MCP reference](/marbles/reference/mcp) for every tool schema and
filter option.

Next: read [Ethos](/marbles/concepts) to see the design principles behind
Marbles.
