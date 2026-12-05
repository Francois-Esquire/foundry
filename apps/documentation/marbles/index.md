---
title: Marbles
description: Marbles turns coding-agent rituals into inspectable TypeScript scripts, durable workflows, approvals, and continuous outer loops.
sidebar:
  label: Introduction
---

You already run an agent harness by hand. You ask Claude Code or Codex to read
a diff, run the tests in another terminal, check how much of this week's quota
is left, and wait for someone to say "ship it". Marbles gives each of those
parts a name in TypeScript. You write a short script, and the `marbles` CLI
runs it, keeps its history, and shows you what it is doing.

Marbles is **alpha** (`0.0.4`). Any `0.0.x` release may introduce breaking
changes; `0.1.0` will mark the first supported API baseline.

## Your rituals, as scripts

Each habit maps to one or two lines of code:

| What you do by hand | In Marbles |
| --- | --- |
| Run lint and tests, and ask an agent to read the diff | Three steps under `verdict.parallel(...)` |
| Try a change in a clean checkout | `workflow().config({ worktree: true })` or `workspace.current.git.withWorktree(...)` |
| Switch to Codex when Claude's weekly quota runs low | `usage.share("claude-code")` and `reviewer.extend({ provider })` |
| Wait for a person to approve before pushing | `await run.ask.approval({ title })` |
| Pick a long conversation back up where it stopped | `await reviewer.session({ session: ref })` |

Here is the first ritual as `.foundry/marbles/pre-push.ts`:

```ts
import { agent, step, workflow } from "@foundry.sh/marbles";
import { z } from "zod";

const command = z.object({ exitCode: z.number() });
const lint = step("lint").exec("bun run lint", { check: false });
const tests = step("tests").exec("bun test", { check: false });

export const reviewer = agent({
  prompt: "Review the uncommitted changes. Do not edit files.",
});
const review = step("review").do(
  async () => (await reviewer.generate("Review `git diff HEAD`.")).text
);

const verdict = step("verdict")
  .input(z.object({ lint: command, review: z.string(), tests: command }))
  .do((input) => input);

export const prePush = workflow(
  "pre-push",
  verdict.parallel({ lint: lint(), review: review(), tests: tests() })
);
```

`marbles trigger pre-push` runs lint, tests, and the review at the same time,
then prints all three results. History stays local so you can inspect every
step later in the dashboard. [First automation](/marbles/get-started/quickstart)
builds this file one piece at a time, starting with a version that needs no
model account.

## From scripts to continuous loops

Once a ritual has a name, you can trigger it on a clock (`schedule`), on file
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
| [Docs drift watcher](/marbles/use-cases/docs-drift) | `monitor`, structured agent output, `feed.artifact` |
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
