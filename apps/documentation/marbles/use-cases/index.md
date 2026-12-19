---
title: Use Cases
description: Browse practical Marbles automation blueprints, from docs drift watchers and release patrol to evaluations, design sync, and a software factory.
sidebar:
  label: Overview
---

Each blueprint combines a few marbles you already know. Start with one that
solves a problem you have this week, run it by hand with `marbles trigger`, and
leave it hosted with `marbles start` once its results are useful.

| Blueprint | Scale | What it does | Marbles |
| --- | --- | --- | --- |
| [Docs drift watcher](/marbles/use-cases/docs-drift) | Small recipe | Flags README and instruction statements a code change made untrue. | `monitor`, structured agent output, `artifact.write`, `feed.post` |
| [Release patrol](/marbles/use-cases/release-patrol) | Small recipe | Turns upstream releases into upgrade tasks. | HTTP `monitor`, `agent(name, fn)` routed by `usage`, `tasks` |
| [Evaluations](/marbles/use-cases/evaluations) | Guided workflow | Compares models, harnesses, and skills on recorded cases. | Sessions, structured output, artifacts, file monitor |
| [Design](/marbles/use-cases/design) | Guided workflow | Carries a brief through wireframes, iterations, and Figma token sync. | Artifacts, agent critique, approvals, HTTP integration |
| [Productivity](/marbles/use-cases/productivity) | Guided workflow | Builds a morning briefing from GitHub, Slack, and Google Docs. | Agent with CLI MCP servers, artifacts, calendar schedule |
| [Software Factory](/marbles/use-cases/software-factory) | Full pipeline | Takes a task from intake to an approved pull request, with a revision loop. | `tasks`, `observe`, keyed `run.enqueue()`, nested workflow, worktrees, `.parallel`, `run.ask.approval`, `run` |

The blueprints share their parts. A release patrol can tag its tasks `factory`
and hand them to the Software Factory. A docs drift finding can become a task.
An evaluation tells you whether a new reviewer prompt is an improvement before
the factory uses it.

Blueprints using structured `Output` require `ai` alongside `zod` in your
project; see [Setup](/marbles/get-started/installation#install-the-package).
