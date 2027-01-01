---
title: Marbles Solutions
description: Complete Marbles systems for software, components, evals, skills, codebase upkeep, research, and docs, plus starter recipes.
sidebar:
  label: Overview
date: 2026-11-24
lastModified: 2027-01-01
---

Each solution is a working system built from the
[primitives](/marbles/primitives). In every one, agents edit only in a
checkout of their own, a person approves what ships, and every run leaves a
record you can inspect. Where a check can be written as code, it decides
before a model is asked to judge. The software factory is the exception: it
runs its tests and review side by side, and its page shows
[how to put the checks first](/marbles/use-cases/software-factory#compared-with-the-field-notes-ranch).

## Solutions

| Solution | The problem it solves | Main primitives |
| --- | --- | --- |
| [Software factory](/marbles/use-cases/software-factory) | Carrying a task from an issue to a reviewed pull request without losing track of it or skipping checks. | `tasks`, `observe`, keyed `run.enqueue`, `worktree`, `workflow` with `.parallel`, `run.ask.approval` |
| [Component factory](/marbles/use-cases/component-factory) | Building UI components that pass visual, accessibility, and design-system checks before anyone reviews them. | `tasks`, `worktree`, `run.exec` with your own test tools, a design reviewer `agent`, `artifact`, `run.ask.approval` |
| [Evaluation pipelines](/marbles/use-cases/evaluations/pipeline) | Knowing whether a model, prompt, agent, or workflow change made results better or worse. | `schedule`, `run.invoke`, structured `agent` output, `artifact` baselines, `tasks`, `run.ask.approval` |
| [Skill evolution](/marbles/use-cases/skill-evolution) | Improving agent skills from real failures without letting agents rewrite their own instructions unchecked. | `worktree`, `skills`, evaluation runs, `artifact` versions, `run.ask.approval` |
| [Codebase stewardship](/marbles/use-cases/codebase-stewardship) | Dependency drift, dead code, and architecture decay that nobody looks at until they hurt. | `schedule`, `monitor`, `run.exec`, `artifact` trends, a read-only `agent`, `tasks`, `usage` |
| [Research pipelines](/marbles/use-cases/research-pipeline) | Recurring research that must cite its sources and say what changed since the last report. | `schedule`, `monitor`, `durable`, structured `agent` output, a verification step, `run.ask.approval` |
| [Knowledge maintenance](/marbles/use-cases/knowledge-maintenance) | Documentation, links, and team knowledge that drift away from the code. | `monitor`, `schedule`, `observe`, `worktree`, `run.ask.approval`, `tasks` |

Each solution page covers the same ground in the same order: the problem, the
outcome, the primitives it uses, how it is composed (with complete modules),
how to observe it, where people decide, how it fails and recovers, and how to
run and adapt it.

## Recipes

Recipes are smaller. Each one solves a single problem in one module and is a
good first automation.

| Recipe | What it does | Main primitives |
| --- | --- | --- |
| [Docs drift watcher](/marbles/use-cases/docs-drift) | Flags README and instruction statements a code change made untrue. | File `monitor`, structured agent output, `artifact`, `feed.post` |
| [Release patrol](/marbles/use-cases/release-patrol) | Turns upstream releases into upgrade tasks. | HTTP `monitor`, an `agent` routed by `usage`, `tasks` |
| [Design lifecycle](/marbles/use-cases/design) | Carries a brief through wireframes, iterations, and Figma token sync. | Artifacts, agent critique, approvals, HTTP integration |
| [Productivity](/marbles/use-cases/productivity) | Builds a morning briefing from GitHub, Slack, and Google Docs. | An agent with CLI MCP servers, artifacts, a calendar `schedule` |

## How they connect

The solutions share one backlog. A finding in one becomes a task that another
picks up, and each change to how agents work is measured before it is used.

```text
codebase stewardship ─┐
knowledge maintenance ┼──▶ tasks ──▶ software factory ──▶ reviewed pull requests
release patrol ───────┤                 component factory
research pipelines ───┘                        │
                                               ▼
                 evaluation pipelines ◀── reviewer findings and failed cases
                         │
                         ▼
                 skill evolution ──▶ approved skill versions used by the factories
```

Start with the one that solves a problem you have this week. Run it by hand
with `marbles trigger`, read what it records, and host it with
`marbles start` once you trust its results.

Examples that use structured output need `zod`, and some need `ai`; see
[Setup](/marbles/get-started/installation#install-the-package).
