---
title: Foundry Marbles
description: Build durable TypeScript workflows with commands and coding agents. Isolate edits in a sandbox and pause a run for approval.
sidebar:
  label: Introduction
date: 2026-11-12
lastModified: 2027-01-01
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

**Learn the primitives.** [Primitives](/marbles/primitives) explains the
building blocks in seven families, what each is for, and how they combine.
Read it before the API reference.

**Pick a solution.** Each [solution](/marbles/use-cases) is a complete system
with code you can run:

| Solution | What it does |
| --- | --- |
| [Software factory](/marbles/use-cases/software-factory) | Takes a task from intake to an approved pull request, with a revision loop. |
| [Component factory](/marbles/use-cases/component-factory) | Builds UI components that pass visual, accessibility, and design checks. |
| [Evaluation pipelines](/marbles/use-cases/evaluations/pipeline) | Scores models, prompts, agents, and workflows against a baseline and reports regressions. |
| [Skill evolution](/marbles/use-cases/skill-evolution) | Improves agent skills from failures, with measured gains and an approval gate. |
| [Codebase stewardship](/marbles/use-cases/codebase-stewardship) | Tracks dependencies, dead code, and architecture, and files bounded maintenance tasks. |
| [Research pipelines](/marbles/use-cases/research-pipeline) | Gathers and verifies evidence on a schedule and publishes cited findings. |
| [Knowledge maintenance](/marbles/use-cases/knowledge-maintenance) | Keeps documentation, links, and team knowledge true as the code changes. |

Smaller recipes, such as the [docs drift watcher](/marbles/use-cases/docs-drift)
and [release patrol](/marbles/use-cases/release-patrol), make good first
automations.

**Everything else:**

- **Get started.** [Setup](/marbles/get-started/installation), your
  [first automation](/marbles/get-started/quickstart), the
  [dashboard and approvals](/marbles/get-started/marbles-ui),
  [make it automatic](/marbles/get-started/outer-loop), and
  [call workflows from your coding agent](/marbles/get-started/mcp-shortcuts).
- **Concepts.** [Ethos](/marbles/concepts),
  [Continuous loops](/marbles/concepts/continuous-loops),
  [Working with agents](/marbles/concepts/working-with-agents),
  [Budgets and routing](/marbles/concepts/budgets-and-routing),
  [Durability](/marbles/concepts/durability), and
  [Security](/marbles/concepts/security).
- **Dashboard.** Operate the terminal app:
  [Overview](/marbles/dashboard),
  [Economics & usage](/marbles/dashboard/economics), and
  [Runs, threads & streams](/marbles/dashboard/runs-and-streams).
- **Core guides.** In-depth guides for each area:
  [Workflows](/marbles/core/workflows), [Triggers](/marbles/core/triggers),
  [Runtime](/marbles/core/runtime), [Agents](/marbles/core/agents),
  [Environments](/marbles/core/environments), [Tasks](/marbles/core/tasks),
  [Artifacts](/marbles/core/artifacts), and
  [Configuration](/marbles/core/configuration).
- **Reference.** The full [API](/marbles/reference/api),
  [CLI](/marbles/reference/cli), [MCP](/marbles/reference/mcp),
  [Testing](/marbles/reference/testing),
  [Embedding](/marbles/reference/embedding), operations (including
  [Troubleshooting](/marbles/reference/operations/troubleshooting)), and the
  [Roadmap](/marbles/reference/roadmap).

To build, test, or maintain Marbles from source, see
[Contributing](/marbles/contributing).

## Frequently asked questions

### Is Marbles free and open source?

Yes. `@foundry.sh/marbles` is MIT-licensed and free to run locally. You only pay for any coding-agent subscriptions or model API keys you connect, and deterministic shell steps require no model credentials at all.

### Does Marbles send my code or workflow state to a cloud service?

No. Marbles is local-first: definitions live in `.foundry/marbles/` inside your repository, and run history, SQLite state, and artifacts stay on your machine under `$FOUNDRY_ROOT`. Code is only sent to the coding-agent harnesses or model providers you explicitly invoke.

### Which coding agents and runtimes are supported?

Marbles works with Claude Code, Codex, Pi, OpenCode, Antigravity, Hermes, Grok Build, and direct API models through AI SDK gateways. Headless CLI commands and embedded engines run on Node.js or Bun, while the interactive terminal dashboard (Control Room) requires Bun.

### How is Marbles different from CI pipelines or ad-hoc agent scripts?

Marbles executes durable TypeScript workflows locally with `durable()` step memoization, Git worktree and container sandbox isolation, quota-aware model routing, and `run.ask.approval` gates. Runs survive restarts, replay safely, and pause cleanly when a step needs a human decision.

### Can I trigger Marbles workflows from inside Claude Code or Codex?

Yes. With the Marbles daemon hosting your workspace (`marbles start` or `marbles`), register `marbles mcp` as a STDIO MCP server so any compatible coding agent can inspect definitions, enqueue workflows, follow run status, and manage the local task backlog.
