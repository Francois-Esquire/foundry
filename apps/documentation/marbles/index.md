---
title: Marbles
description: Build durable TypeScript workflows with commands and coding agents. Isolate edits in a sandbox and pause a run for approval.
sidebar:
  label: Introduction
---

Before you push, you run lint and tests, ask an agent to read the diff,
and check its findings. Write those steps once in TypeScript. Marbles can run
them together, record the results on your machine, and wait for you to decide
what happens next.

## Before you push

Save this file as `.foundry/marbles/pre-push.ts`.

<include>/_shared/marbles/pre-push.ts</include>

Use your project's lint and test commands. Set up a
[review harness](/marbles/core/agents/providers#built-in-providers) with
read-only permissions, then run the workflow from your project root.

```sh
marbles trigger pre-push
```

Each branch of `.parallel()` has a name. On success, `lint` and `tests` hold
the command results and `review` holds the agent's reply. A nonzero exit from
either command fails the workflow. Only the review needs a model.

[First automation](/marbles/get-started/quickstart) builds this example one
step at a time. Once it works in your project, you can change how the review
runs without rewriting the checks.

| What you want to do | Where to start |
| --- | --- |
| Ask OpenCode for the review | Set [`provider: "opencode"`](/marbles/core/agents/providers#built-in-providers) on the reviewer. |
| Reuse the team's review checklist across harnesses | Write a [portable prompt](/marbles/core/agents/prompts-and-skills) with a skill reference. |
| Try a fix without editing your checkout | Give a [sandbox](/marbles/core/environments/sandboxes) a copy-on-write mount. |
| Switch to Codex when Claude's weekly quota runs low | Read [`usage.share("claude-code")`](/marbles/core/agents/models-and-usage) and call `reviewer.extend({ provider })`. |
| Wait for a human before pushing | Start a separate step with [`run.ask.approval`](/marbles/core/runtime/approvals). |

## From scripts to continuous loops

You can start the same workflow on a clock (`schedule`), on file
or HTTP changes (`monitor`), through your coding agent (`marbles mcp`), or
reactively from a workspace `tasks` backlog (`observe` + keyed `run.enqueue`):

```text
you, a monitor, a schedule, an MCP client
        │
        ▼
      tasks ──▶ observe ──▶ run.enqueue() ──▶ runs ──▶ results, approvals
        ▲                                                   │
        └──────────── findings, follow-up tasks ◀───────────┘
```

Each piece stays a small script you can test on its own with `marbles trigger`.
Composed, the background daemon keeps triggers firing after you close the
terminal and parks runs at `run.ask.approval` until you sign off in the
dashboard. [Make it automatic](/marbles/get-started/outer-loop) builds a
working loop in 60 lines.

## Find your way

- **Get started.** [Setup](/marbles/get-started/installation), build your
  [first automation](/marbles/get-started/quickstart), tour the
  [dashboard and approvals](/marbles/get-started/marbles-ui),
  [make it automatic](/marbles/get-started/outer-loop), and
  [call workflows from your coding agent](/marbles/get-started/mcp-shortcuts).
- **Concepts.** [Ethos](/marbles/concepts),
  [Continuous loops](/marbles/concepts/continuous-loops),
  [Working with agents](/marbles/concepts/working-with-agents),
  [Budgets and routing](/marbles/concepts/budgets-and-routing),
  [Durability](/marbles/concepts/durability), and
  [Security](/marbles/concepts/security).
- **Core.** Reference guides for every building block:
  [Workflows](/marbles/core/workflows), [Triggers](/marbles/core/triggers),
  [Runtime](/marbles/core/runtime), [Agents](/marbles/core/agents),
  [Environments](/marbles/core/environments), [Tasks](/marbles/core/tasks),
  [Artifacts](/marbles/core/artifacts), and
  [Configuration](/marbles/core/configuration).
- **Dashboard.** Operate the terminal app:
  [Overview](/marbles/dashboard),
  [Economics & usage](/marbles/dashboard/economics), and
  [Runs, threads & streams](/marbles/dashboard/runs-and-streams).
- **Use cases.** Start small and grow:

| Blueprint | What it combines |
| --- | --- |
| [Docs drift watcher](/marbles/use-cases/docs-drift) | `monitor`, structured agent output, `artifact.write`, `feed.post` |
| [Release patrol](/marbles/use-cases/release-patrol) | HTTP `monitor`, quota-routed `agent`, `tasks` |
| [Evaluations](/marbles/use-cases/evaluations) | Model and skill trials saved as artifacts |
| [Design](/marbles/use-cases/design) | Briefs, wireframes, and Figma token sync |
| [Productivity](/marbles/use-cases/productivity) | Morning briefing from GitHub, Slack, and Google Docs |
| [Software Factory](/marbles/use-cases/software-factory) | `tasks`, `observe`, keyed `run.enqueue()`, nested workflows, worktrees, `.parallel`, and `run.ask.approval` |

The [Reference](/marbles/reference/api) section covers the full API, CLI
commands, MCP, [Testing](/marbles/reference/testing),
[Embedding](/marbles/reference/embedding), operational guides (including
[Troubleshooting](/marbles/reference/operations/troubleshooting)), and the
[Roadmap](/marbles/reference/roadmap). To build, test, or maintain Marbles from
source, see [Contributing](/marbles/contributing).
