---
title: Marbles Setup
description: Install the Marbles CLI, create a workspace entry in .foundry/marbles/index.ts, connect a model provider, and install the Marbles skill.
sidebar:
  label: Setup
date: 2026-11-12
lastModified: 2027-01-01
---

Headless Marbles commands run on Node.js or Bun on macOS and Linux. The terminal dashboard requires Bun. See the [package manifest](https://github.com/Francois-Esquire/foundry/blob/main/apps/marbles/package.json) for supported runtime versions.

Marbles bundles the Foundry libraries it uses, so you can install the CLI
without cloning the repository. We plan to publish those libraries
individually as their APIs mature.

## Install the package

Install the CLI globally and confirm it runs:

```sh
bun add --global @foundry.sh/marbles
marbles --help
```

During the `0.0.x` alpha, even patch releases can introduce breaking changes.
Check the [changelog](https://github.com/Francois-Esquire/foundry/blob/main/apps/marbles/CHANGELOG.md) before upgrading.

If your shell cannot find `marbles`, add Bun's global bin directory to `PATH`
(`bun pm bin --global` prints the path).

For TypeScript editor types inside your project, install the package as a dev
dependency alongside `zod`:

```sh
bun add -d @foundry.sh/marbles zod
```

When the CLI runs your modules, it supplies `@foundry.sh/marbles` and
`@foundry.sh/marbles/providers/*` from its own runtime. Libraries you import
directly, such as `zod` or `ai`, resolve from your project as usual.

## Create your workspace entry

From your project root, create `.foundry/marbles/index.ts`:

```sh
mkdir -p .foundry/marbles
```

```ts
// .foundry/marbles/index.ts
import { defineConfig } from "@foundry.sh/marbles";

export default defineConfig({
  pools: { default: 4 },
});
```

Marbles loads `index.ts` first whenever it opens your workspace. It holds
workspace-wide settings such as concurrency pools, opt-in providers, default
sandbox or worktree policies, and `include` or `exclude` globs. Every sibling
`.ts` file under `.foundry/marbles/` holds your steps, workflows, agents, and
triggers. Files and folders starting with `_` stay importable without being
loaded as top-level modules.

Verify that the workspace loads cleanly:

```sh
marbles list
```

`marbles list` imports your modules, checks configs and schemas, and prints
every exported declaration without running any step body.

## Install a provider adapter

Steps that only run shell commands or file checks need no model account. When
you add an `agent`, Marbles uses an installed coding-agent CLI or an opt-in API
provider.

| Provider | What to install alongside Marbles | Auth |
| --- | --- | --- |
| Claude Code | `@anthropic-ai/claude-agent-sdk` and `@anthropic-ai/sdk` | `claude` login on `PATH` |
| Codex | None (`codex` CLI directly) | `codex` login on `PATH` |
| Pi | None (`pi` CLI directly) | `pi auth` on `PATH` |
| OpenCode | OpenCode CLI (`opencode` on `PATH`) | Connect a model in OpenCode |
| Antigravity | Antigravity CLI (`agy` on `PATH`) | Sign in to Antigravity |
| Hermes | `hermes-acp` or the Hermes Agent CLI on `PATH` | Configure the model in Hermes |
| Grok Build | `@cursor/sdk` | Grok Build login or API key |
| Vercel AI Gateway | Built in via `@foundry.sh/marbles/providers/vercel` | `AI_GATEWAY_API_KEY` |
| OpenAI-compatible gateway | Built in via `@foundry.sh/marbles/providers/gateway` | Configured `baseURL` and API key env var |

For Claude Code, install the optional Agent SDK alongside Marbles:

```sh
bun add --global @anthropic-ai/claude-agent-sdk@0.3.330 @anthropic-ai/sdk@1.12.0
```

Marbles detects installed harnesses automatically. To use a specific one,
set `provider` on an agent. You can also register an API provider
(`vercel` or `gateway`) in `.foundry/marbles/index.ts` with
`defineConfig({ providers: [...] })`. See [Providers](/marbles/core/agents/providers)
for provider IDs, account selection, and custom plugins.

For isolated container runs, install the optional `microsandbox` peer and its
host runtime; see [Sandboxes](/marbles/core/environments/sandboxes).

## Optional: teach your coding agent Marbles

If you author automations with Claude Code, Codex, or another agent that reads
skills, install the bundled Marbles skill:

```sh
npx skills add Francois-Esquire/foundry --skill marbles
```

You can also connect your agent directly to your workspace backlog and catalog
over stdio with `marbles mcp`. See the [MCP reference](/marbles/reference/mcp).

Next: [First automation](/marbles/get-started/quickstart).
