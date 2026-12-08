---
title: Setup
description: Install the Marbles CLI, create a workspace entry in .foundry/marbles/index.ts, connect a model provider, and install the Marbles skill.
sidebar:
  label: Setup
---

Headless Marbles commands run on Node.js or Bun on macOS and Linux. The terminal dashboard requires Bun. See the [package manifest](https://github.com/Francois-Esquire/foundry/blob/main/apps/marbles/package.json) for supported runtime versions.
It bundles the Foundry libraries it needs, so you do not need to clone the
Foundry repository.

## Install the package

Install the CLI globally and confirm it runs:

```sh
bun add --global @foundry.sh/marbles
marbles --help
```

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
| Claude Code | `ai-sdk-provider-claude-code`, `@anthropic-ai/claude-agent-sdk`, and `@anthropic-ai/sdk` | `claude` login on `PATH` |
| Codex | `ai-sdk-provider-codex-cli` | `codex` login on `PATH` |
| Pi | `ai-sdk-provider-pi` | `pi auth` on `PATH` |
| Vercel AI Gateway | Built in via `@foundry.sh/marbles/providers/vercel` | `AI_GATEWAY_API_KEY` |
| OpenAI-compatible gateway | Built in via `@foundry.sh/marbles/providers/gateway` | Configured `baseURL` and API key env var |

Claude adapter 4.4.1 installs its own older Agent SDK. To share the SDK installed
alongside Marbles, configure the installation-root override in the
[Marbles README](https://github.com/Francois-Esquire/foundry/tree/main/apps/marbles#install)
before installing. The override is not inherited from Marbles.

SDK `0.3.330` below is the tested example. If you choose another version
compatible with Marbles' peer range, update the direct
`@anthropic-ai/claude-agent-sdk` dependency and the adapter override to the same
version, then run `bun install` in that installation root. Keeping the old
override while upgrading the direct dependency can install two SDK copies and
their platform binaries.

Install the adapter for the CLI you already use:

```sh
bun add --global ai-sdk-provider-claude-code@4.4.1 @anthropic-ai/claude-agent-sdk@0.3.330 @anthropic-ai/sdk@1.12.0
# or
bun add --global ai-sdk-provider-codex-cli
```

Opt-in API providers (`vercel` and `gateway`) register in
`.foundry/marbles/index.ts` via `defineConfig({ providers: [...] })`. Claude
Code, Codex, and Pi are detected automatically whenever their CLI and adapter
package are installed. See [Providers](/marbles/core/agents/providers) for full
setup and custom provider plugins.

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
