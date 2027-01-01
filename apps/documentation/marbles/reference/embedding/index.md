---
title: Embedding Marbles
description: Embed Marbles in a TypeScript app or test suite with @foundry.sh/marbles/lib, provider subpaths, and bundled Foundry packages.
sidebar:
  label: Overview
date: 2026-12-04
lastModified: 2027-01-01
---

The `marbles` CLI is one host for your automations. When you want to run a
step on demand inside an application, test suite, or custom service, embed
Marbles directly through `@foundry.sh/marbles/lib`.

## Package entry points

| Import | Intended use | Reference |
| --- | --- | --- |
| `@foundry.sh/marbles` | Author steps, workflows, triggers, agents, and resources across the eight Core pillars. | [API reference](/marbles/reference/api) |
| `@foundry.sh/marbles/providers` | Author custom provider plugins with `defineProvider`. | [Providers](/marbles/core/agents/providers) |
| `@foundry.sh/marbles/providers/<name>` | Import a harness or gateway by its provider ID. | [Built-in providers](/marbles/core/agents/providers#built-in-providers) |
| `@foundry.sh/marbles/sdk` | Run Marbles from a Node backend with the `Marbles` class and `sqliteStore`. | [SDK](/marbles/reference/embedding/sdk) |
| `@foundry.sh/marbles/lib` | Build an `Engine` with explicit stores, collect catalogs (`Catalog`, `collectCatalog`, `defineWorkspace`), and import bundled classes (`Tasks`, `MemoryTaskStore`, `TaskError`, `CommandError`, `PromptError`). | [Engine reference](/marbles/reference/embedding/engine) |

The Foundry libraries underneath (`Workflows`, `Agents`, `Artifacts`, `Tasks`,
`Workspaces`, `Sandbox`) are bundled inside `@foundry.sh/marbles/lib`, so
embedding hosts do not need separate workspace installs.

## Next

- [One workflow, three ways](/marbles/reference/embedding/one-workflow-three-ways)
  runs the same step from the CLI, from a TypeScript program, and from an MCP
  client.
- [SDK](/marbles/reference/embedding/sdk) is the shortest way to run Marbles
  from a Node backend.
- [Embedding the engine](/marbles/reference/embedding/engine) documents every
  `Engine` option, store contract, and lifecycle rule.
- [Testing](/marbles/reference/testing) shows how to unit-test definitions with
  in-memory stores.
