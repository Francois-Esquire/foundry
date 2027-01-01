---
title: Marbles Agent Providers
description: Configure built-in CLI and API agent providers in Marbles, enable opt-in gateways, resolve model names, and write custom provider plugins.
sidebar:
  label: Providers
date: 2026-12-04
lastModified: 2027-01-01
---

Choose a harness for each agent with its `provider` setting. You can also
route model calls through Vercel AI Gateway or an OpenAI-compatible gateway.

## Built-in providers

| Provider | Subpath | Auto-detected? | Requirements |
| --- | --- | --- | --- |
| Claude Code (`claude-code`) | `@foundry.sh/marbles/providers/claude-code` | Yes | `claude` on `PATH`, `@anthropic-ai/claude-agent-sdk`, `@anthropic-ai/sdk` |
| Codex (`codex`) | `@foundry.sh/marbles/providers/codex` | Yes | `codex` on `PATH` |
| Pi (`pi`) | `@foundry.sh/marbles/providers/pi` | Yes | `pi` on `PATH` |
| OpenCode (`opencode`) | `@foundry.sh/marbles/providers/opencode` | Yes | `opencode` on `PATH` with a model configured |
| Antigravity (`antigravity`) | `@foundry.sh/marbles/providers/antigravity` | Yes | `agy` on `PATH` |
| Hermes (`hermes`) | `@foundry.sh/marbles/providers/hermes` | Yes | `hermes-acp` or the Hermes Agent CLI on `PATH` |
| Grok Build (`cursor`) | `@foundry.sh/marbles/providers/cursor` | Yes | `@cursor/sdk` and a Grok Build login or API key |
| Vercel AI Gateway (`vercel`) | `@foundry.sh/marbles/providers/vercel` | Opt-in | `AI_GATEWAY_API_KEY` in environment |
| OpenAI-compatible gateway (`gateway`) | `@foundry.sh/marbles/providers/gateway` | Opt-in | Configured `baseURL` and optional API key env var |

For Grok Build, use `provider: "cursor"` because Marbles connects through the Cursor SDK. Marbles does not read Grok Build plan limits or quota; check them in Grok Build's own usage dashboard.

## Use OpenCode for one step

Say you already work in Claude Code and want a second opinion from OpenCode.
Install the OpenCode CLI, connect it to a model, and set `provider` on the
reviewer in [Before you push](/marbles#before-you-push).

```ts
import { agent, prompt } from "@foundry.sh/marbles";

export const reviewer = agent({
  name: "diff-reviewer",
  provider: "opencode",
  prompt: prompt`Read @CONTRIBUTING.md. Report bugs by file and line. Do not edit files.`,
});
```

Use a path that exists in the project. When the review starts, Marbles
renders the [file reference](/marbles/core/agents/prompts-and-skills) for
OpenCode. The lint and test steps still run as shell commands.

You can also work in the other direction. To ask OpenCode to start the whole
workflow, [register Marbles as an MCP server](/marbles/get-started/mcp-shortcuts).
The reviewer can use a different harness from the one that started the run.

## Named provider instances

Every built-in provider and every plugin created with `defineProvider` supports
`.configure()`. Give each instance a unique ID. Use `default: true` to choose
the instance an agent gets when it names that plugin. In the workspace's
`.foundry/marbles/index.ts`:

```ts
import { defineConfig } from "@foundry.sh/marbles";
import { codex } from "@foundry.sh/marbles/providers/codex";

export default defineConfig({
  providers: [
    codex.configure({ id: "review", default: true }),
  ],
});
```

In this example, `codex/sol` uses the default Codex instance.
`codex:review/sol` selects the instance with ID `review` even if the default
changes. An agent can also set `provider: "codex:review"` and `model: "sol"`
separately. The same syntax works for other providers, including
`claude-code:review/sonnet` for a Claude Code instance named `review`.
A missing instance or model fails the selection. Resuming a session keeps the
instance that opened it.

A source declaration owns its instance ID within that workspace. A machine instance with the same ID remains available in other workspaces.

A workspace default takes precedence over a machine default for the same
plugin. With neither marked, Marbles uses the instance whose ID matches the
plugin, then the first included instance in provider order. An agent that
leaves the provider unspecified follows the ordinary provider order.

To configure a machine default from a workspace that has the plugin installed:

```sh
marbles settings codex review --default
```

### Choosing an account

Give each account an instance ID. For example, this workspace uses a Claude
subscription by default and can select a separately billed API account:

```ts
export default defineConfig({
  providers: [
    claudeCode.configure({ id: "personal", auth: "subscription", default: true }),
    claudeCode.configure({ id: "usage", apiKey: "ANTHROPIC_API_KEY" }),
  ],
});
```

`claude-code/sonnet` uses the subscription even when the API key is exported.
`claude-code:usage/sonnet` uses the API key. Credential settings name host
environment variables. A missing named credential makes that account unavailable.

| Provider | Select a subscription or saved login | Select an API account |
| --- | --- | --- |
| Claude Code | `auth: "subscription"` uses the `claude` login on the host. For persistent sandbox sign-in, sign in once via `marbles providers login claude-code` (or `marbles providers login claude-code --id <id>` for a named account, or from Onboarding, `marbles setup`, or Settings) and opt in per sandbox with `auth: "claude-code"` (or `"claude-code:<id>"`), `network: "open"` (or configured network access), and a local bind-mount-capable sandbox provider; Claude Code stores and refreshes its own login under `~/.foundry/auth/claude-code/<account>/`. For headless/CI sandboxes, set `oauthToken` to the environment variable holding a `claude setup-token` token. | Set `apiKey` to the key variable. For a custom Messages endpoint, set `baseURL` on that same instance. |
| Codex | `auth: "subscription"` uses the current Codex login. For multiple logins, set `codexHome` to each account’s absolute Codex home. Sandbox sessions need a file-backed login in that home. | Set `apiKey` to the key variable. The local app-server signs in to a private, ephemeral credential store. |
| OpenCode | Uses your host OpenCode login (`opencode auth login`) and config by default, or set both absolute `configDir` (`XDG_CONFIG_HOME`) and `dataDir` (`XDG_DATA_HOME`) together for an isolated profile. | Set `apiKey` to the key variable (defaults to `OPENCODE_API_KEY`, or set `upstreamProvider` for an upstream key). Marbles isolates XDG state directories and disables project config per account. |
| Pi | Set `agentDir` to the absolute Pi directory containing that model vendor’s saved credential. | Set `apiKey` to the key variable. |
| Gateway and Vercel | These providers use HTTP API credentials. | Set `apiKey` to the key variable for each instance. |

With automatic settings, Claude Code and Codex pick up `ANTHROPIC_API_KEY` and
`OPENAI_API_KEY` respectively. Codex also accepts `CODEX_API_KEY`. With no key,
they use their native login on the host. Claude Code sandboxes never read the
host Claude login: sign in once with `marbles providers login claude-code`
(or `marbles providers login claude-code --id <id>` for a named account; uses
`network: "open"` during login so SSO/IdP endpoints are not hardcoded;
supports `--sso`, `--console`, and `--email`, or sign in from Onboarding,
Setup, or Settings) and pass `auth: "claude-code"` (or `"claude-code:<id>"`)
together with network access (such as `network: "open"`) on a local
bind-mount-capable sandbox provider to mount only that account's directory under
`~/.foundry/auth/claude-code/`, or supply an API key, corporate bearer token
(`ANTHROPIC_AUTH_TOKEN` + `ANTHROPIC_BASE_URL` / `ANTHROPIC_CUSTOM_HEADERS`),
env-backed Bedrock or Microsoft Foundry settings (`CLAUDE_CODE_USE_BEDROCK` or
`CLAUDE_CODE_USE_FOUNDRY`), allowlisted non-OAuth `env` entries from trusted
user `settings.json` (`~/.claude/settings.json` or `$CLAUDE_CONFIG_DIR/settings.json`)
or enterprise `managed-settings.json`, or a `claude setup-token` token.
When Codex uses an API key on the host, Marbles launches its app-server against
a private ephemeral `CODEX_HOME` so it never reads or overwrites the saved
ChatGPT login. Sandbox sessions refuse custom Codex endpoint environment
variables because sandboxes support only the built-in OpenAI route.

Pi uses its native model-specific credentials by default. For an explicit key,
the host adapter creates a private temporary Pi directory, writes the selected
key in a file readable only by its owner, and removes the directory on disposal.

A saved workspace provider order includes only the IDs it lists. Add a new ID
to that order to enable it. To change a machine instance, pass a JSON object to
replace its settings (`{}` clears them), or use `--no-default` to clear its
default flag. The command `marbles settings provider <plugin> <id> [settings-json]` saves machine-compatible plugins for every workspace. Declare plugins with `binding: "workspace"` using `plugin.configure({ id, ...settings })` in the workspace’s `.foundry/marbles/index.ts`.

## Enable opt-in providers

Import built-in plugins from `@foundry.sh/marbles/providers/<name>` and pass
them in `.foundry/marbles/index.ts`:

```ts
// .foundry/marbles/index.ts
import { defineConfig } from "@foundry.sh/marbles";
import { gateway } from "@foundry.sh/marbles/providers/gateway";
import { vercel } from "@foundry.sh/marbles/providers/vercel";

export default defineConfig({
  providers: [vercel, gateway],
});
```

When `AI_GATEWAY_API_KEY` is present in the environment, `vercel` detects its
default configuration automatically. For `gateway` (or custom credentials),
use `.configure()` or the Marbles dashboard settings.

## Model resolution

An agent can set `provider`, `model`, both, or neither.

- **Neither set.** Uses the first installed CLI provider (Claude Code before
  Codex) with its default model.
- **`provider` set, `model` omitted.** Uses that provider's configured default
  model.
- **`model: "provider/model"` without `provider`.** Selects that provider and
  model directly (for example `"claude-code/sonnet"` or `"codex/sol"`).
- **Bare `model` without `provider`.** Picks the first configured provider
  whose catalog lists that model ID. Unknown model IDs fail before opening a
  session.

Check whether a model is available at runtime with
[`models.available(...)`](/marbles/core/agents/models-and-usage).

## Write a custom provider plugin

Use `defineProvider` from `@foundry.sh/marbles/providers` to wrap any custom
`ProviderPlugin` and include it in `defineConfig({ providers: [...] })`:

```ts
import { defineProvider } from "@foundry.sh/marbles/providers";
import { vercelProvider } from "@foundry.sh/marbles/providers/vercel";
import { z } from "zod";

export const internalLlm = defineProvider({
  id: "internal-llm",
  label: "Internal LLM",
  settings: z.object({
    apiKey: z.string(),
    baseURL: z.string(),
  }),
  secrets: ["apiKey"],
  catalog: () => [
    {
      id: "internal-fast",
      kind: "text",
      label: "Internal Fast",
      modelId: "fast-v2",
    },
  ],
  create: ({ defaults, env, id, models, settings }) => ({
    provider: vercelProvider({
      config: { apiKey: env[settings.apiKey], baseURL: settings.baseURL },
      id,
      models: [...models],
      ...(defaults ? { defaults } : {}),
    }),
  }),
});
```

Then add `internalLlm` to `providers` in `.foundry/marbles/index.ts`. Optional
hooks on `ProviderPlugin` include `detect({ env })` for auto-discovery,
`list({ env, settings, signal })` for live catalog refreshes, `dialect` for
prompt rendering, and `usage` for tracking quota or metered spend.

Next: [Environments](/marbles/core/environments).
