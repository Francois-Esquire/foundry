---
name: foundry
description: Use Marbles to run local TypeScript workflows, configure coding agents and approvals, or write portable prompts. Use this skill to find setup instructions for Works and Spyglass and the Markdown reference for each tool.
---

# Foundry

Use `@foundry.sh/marbles` to run TypeScript workflows in `.foundry/marbles/`. Import `prompt` from the same package for portable skill, file, and agent references. For Foundry Research, run Works from a checkout to build sandboxed desktop Modules, or install `@foundry.sh/spyglass` to map a TypeScript workspace.

## Setup

Install Marbles globally for the CLI and add it to your project for editor types.

```sh
bun add --global @foundry.sh/marbles
bun add --dev @foundry.sh/marbles
```

See [Installation](https://docs.foundry.sh/marbles/get-started/installation.md).

## Core concepts

- **Steps & Workflows**: Deterministic or agentic units (`step`, `workflow`, `.parallel(...)`) stored as TypeScript modules under `.foundry/marbles/`. [Workflows](https://docs.foundry.sh/marbles/core/workflows.md)
- **Agents & Sessions**: Coding-agent harnesses (Claude Code, Codex, Pi) and hosted models with persistent conversation sessions and quota-aware routing (`usage.share(...)`). [Agents](https://docs.foundry.sh/marbles/core/agents.md)
- **Triggers**: Run definitions on a clock (`schedule`), on file or HTTP changes (`monitor`), reactively from workspace tasks (`observe` + keyed `run.enqueue`), or via `marbles mcp`. [Triggers](https://docs.foundry.sh/marbles/core/triggers.md)
- **Runtime & Approvals**: Durable local state on disk, `durable()` memoization, and human sign-off gates (`await run.ask.approval({ title })`). [Runtime](https://docs.foundry.sh/marbles/core/runtime.md)
- **Prompts**: Portable `prompt` template tag exported from `@foundry.sh/marbles` and rendered across Claude Code, Codex, Pi, and direct API models via `@foundry/prompts`, with reference diagnostics, lint rules, and editor highlighting. [Prompts](https://docs.foundry.sh/prompts.md)
- **Research (Works & Spyglass)**: Local desktop Module harness (`apps/works`) and read-only TypeScript workspace analysis (`@foundry.sh/spyglass`). [Research](https://docs.foundry.sh/research.md)

## Common tasks

### Author and run a Marbles workflow

1. Save a module in `.foundry/marbles/pre-push.ts` exporting `step`, `agent`, or `workflow` definitions from `@foundry.sh/marbles`.
2. Trigger it from the project root:

```sh
marbles trigger pre-push
```

See [Quickstart](https://docs.foundry.sh/marbles/get-started/quickstart.md) and [CLI Reference](https://docs.foundry.sh/marbles/reference/cli.md).

### Author portable prompts with references

```ts
import { agent, prompt } from "@foundry.sh/marbles";

export const reviewer = agent({
  prompt: prompt`Use $code-review on @src/auth.`,
});
```

Marbles also lets you interpolate `skills.define(...)` and `agent(...)` values directly inside ``prompt`...` `` and renders each reference in the active provider's dialect (Claude Code, Codex, Pi, or direct API models) when a session opens.

See [Prompts](https://docs.foundry.sh/prompts.md), [Prompts & skills](https://docs.foundry.sh/marbles/core/agents/prompts-and-skills.md), [Editor support](https://docs.foundry.sh/prompts/editor.md), and [Linting](https://docs.foundry.sh/prompts/lint.md).

### Scan a TypeScript workspace with Spyglass

```sh
bun add -g @foundry.sh/spyglass
spyglass scan /path/to/workspace
```

See [Spyglass Quickstart](https://docs.foundry.sh/research/spyglass/start-here.md) and [Spyglass CLI](https://docs.foundry.sh/research/spyglass/reference/cli.md).

## Gotchas

- Headless Marbles commands run on Node.js or Bun. The Marbles dashboard and the Spyglass CLI require Bun. In Node.js programs, use the Spyglass library to scan or export a map. For work on Foundry itself, use the Bun version in the [root manifest](https://github.com/Francois-Esquire/foundry/blob/main/package.json).
- **Provider adapters**: Authenticate each coding-agent CLI (`claude`, `codex`, `pi`) on `PATH` and install only the provider adapters you need. See [Providers](https://docs.foundry.sh/marbles/core/agents/providers.md).
- **Works is private research**: Foundry Works runs from a repository checkout (`bun run dev --filter=@foundry/works`) with Microsandbox installed; it is not published to npm.

## Where to look

- [Marbles](https://docs.foundry.sh/marbles.md): Overview, rituals, and use-case blueprints
- [API Reference](https://docs.foundry.sh/marbles/reference/api.md): Full TypeScript authoring API
- [Security](https://docs.foundry.sh/marbles/concepts/security.md) & [Safety and limits](https://docs.foundry.sh/marbles/reference/operations/safety.md): Permissions, sandboxing, and operational boundaries
- [Works](https://docs.foundry.sh/research/works.md): Desktop harness architecture and sample Modules
- [Spyglass](https://docs.foundry.sh/research/spyglass.md): Workspace analysis and map viewer
- [llms.txt](https://docs.foundry.sh/llms.txt): Complete page index with one-line summaries
- [llms-full.txt](https://docs.foundry.sh/llms-full.txt): Full Markdown corpus of every page
- [Agent skills index](https://docs.foundry.sh/.well-known/agent-skills/index.json): All standalone Foundry skills published for agent discovery
