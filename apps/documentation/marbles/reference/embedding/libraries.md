---
title: Marbles Bundled Libraries
description: Explore the TypeScript libraries that Marbles bundles into its local workflow runtime and find the entry points available to your project.
sidebar:
  label: Bundled libraries
date: 2026-12-04
lastModified: 2027-01-01
---

Marbles bundles the Foundry libraries below. Import `@foundry.sh/marbles` to
write an automation; follow a package link when you need its underlying
contract or implementation.

## How a run uses the primitives

A launch enters Workflows as a tree of steps. Marbles binds ambient `run`,
`feed`, and resource calls inside each step to the run's replay, cancellation,
output, and cleanup, connecting the libraries below into one runtime.

| Library | Responsibility in Marbles |
| --- | --- |
| [Workflows](https://github.com/Francois-Esquire/foundry/blob/main/packages/workflows/README.md) | Executes steps and workflows, records results, applies retry policies, and supports suspension and replay. |
| [Agents](https://github.com/Francois-Esquire/foundry/blob/main/packages/agents/README.md) | Keeps conversations, skills, and tool authorization for `agent` and `agent.session`. |
| [Prompts](https://github.com/Francois-Esquire/foundry/blob/main/packages/prompts/README.md) | Parses and renders portable `prompt\`...\`` templates across provider dialects. |
| [Models](https://github.com/Francois-Esquire/foundry/blob/main/packages/models/README.md) | Resolves each agent's `provider` and `model` and backs `models.available`. |
| [Workspaces](https://github.com/Francois-Esquire/foundry/blob/main/packages/workspaces/README.md) | Provides file inventory, change detection, and Git worktrees for `workspace`. |
| [Sandbox](https://github.com/Francois-Esquire/foundry/blob/main/packages/sandbox/README.md) | Runs isolated environments and their file, command, and process operations for `sandbox`. |
| [Artifacts](https://github.com/Francois-Esquire/foundry/blob/main/packages/artifacts/README.md) | Keeps named outputs, content versions, stored bytes, and Feed entries for `artifact` and `feed`. |
| [Tasks](https://github.com/Francois-Esquire/foundry/blob/main/packages/tasks/README.md) | Keeps the workspace backlog and dependency graph behind `tasks`. |
| [Usage](https://github.com/Francois-Esquire/foundry/blob/main/packages/usage/README.md) | Reads subscription limits, spend caps, and consumption for `usage`. |
| [Authorization](https://github.com/Francois-Esquire/foundry/blob/main/packages/authorization/CONTEXT.md) | Decides access requests, tracks delegated grants and guardrails, and issues revocable permits. |
| [Core](https://github.com/Francois-Esquire/foundry/tree/main/packages/core/src) | Defines shared storage and pagination contracts. |
| [Lib](https://github.com/Francois-Esquire/foundry/blob/main/packages/lib/README.md) | Supplies configuration, paths, digests, and local file coordination. |

## What Marbles adds

Marbles supplies export-driven module discovery, the workspace catalog, CLI
defaults, the dashboard, trigger loops (`schedule`, `monitor`, `observe`),
ambient `run` and `feed` bindings, shared run environments, and local
persistent stores.

For example, Workflows supplies retry and suspension machinery. Marbles records
agent sessions, `durable()` blocks, and artifact versions written by a
step, and persists suspended runs so any later engine generation can adopt
them. Agents keeps the conversation; Artifacts keeps the report. Together they
support a workflow that waits for human approval without repeating completed
review work.

The package APIs can support host choices the CLI does not expose. Read
[Durability](/marbles/concepts/durability) and
[remote limits](/marbles/reference/operations/remote) when deciding what a CLI deployment
can do.

## Package entry points

`@foundry.sh/marbles` exposes four clean entry surfaces:

| Import | Intended use |
| --- | --- |
| `@foundry.sh/marbles` | Portable authoring API: the exports across the eight [Core](/marbles/core/workflows) pillars and their TypeScript types. |
| `@foundry.sh/marbles/providers` | `defineProvider` helper for authoring custom `ProviderPlugin` integrations. |
| `@foundry.sh/marbles/providers/<name>` | Built-in provider plugins (`claude-code`, `codex`, `gateway`, `pi`, `vercel`) passed to `defineConfig({ providers })`. |
| `@foundry.sh/marbles/lib` | Portable programmatic host layer (`Engine`, `Catalog`, `collectCatalog`, `defineWorkspace`, `moduleSource`, `Tasks`, `MemoryTaskStore`, `TaskError`, `CommandError`, `PromptError`). |

## When to go deeper

Use the [Core](/marbles/core/workflows) pages to author automations and the
[Use Cases](/marbles/use-cases) to see complete blueprints. Follow a package
link when you need an underlying contract or want to reuse a primitive outside
Marbles.

For an embedded Marbles host, see [Library](/marbles/reference/embedding) and the
[engine reference](/marbles/reference/embedding/engine). Use the
[API reference](/marbles/reference/api) when you need exact signatures and
options.
