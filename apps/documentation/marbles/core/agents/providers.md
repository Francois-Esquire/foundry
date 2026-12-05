---
title: Providers
description: Configure built-in CLI and API agent providers in Marbles, enable opt-in gateways, resolve model names, and write custom provider plugins.
---

Marbles separates your agent definitions from the provider that runs each turn.
You can switch between Claude Code, Codex, Pi, Vercel AI Gateway, or an
OpenAI-compatible gateway without rewriting prompts or workflows.

## Built-in providers

| Provider | Subpath | Auto-detected? | Requirements |
| --- | --- | --- | --- |
| Claude Code (`claude-code`) | `@foundry.sh/marbles/providers/claude-code` | Yes | `claude` on `PATH`, `ai-sdk-provider-claude-code`, `@anthropic-ai/claude-agent-sdk` |
| Codex (`codex`) | `@foundry.sh/marbles/providers/codex` | Yes | `codex` on `PATH`, `ai-sdk-provider-codex-cli` |
| Pi (`pi`) | `@foundry.sh/marbles/providers/pi` | Yes | `pi` on `PATH`, `ai-sdk-provider-pi` |
| Vercel AI Gateway (`vercel`) | `@foundry.sh/marbles/providers/vercel` | Opt-in | `AI_GATEWAY_API_KEY` in environment |
| OpenAI-compatible gateway (`gateway`) | `@foundry.sh/marbles/providers/gateway` | Opt-in | Configured `baseURL` and optional API key env var |

Claude Code, Codex, and Pi are detected automatically whenever their CLI and
adapter package are installed. Authentication stays with each CLI (`claude`,
`codex`, or `pi auth`).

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
configure instances in the Marbles dashboard settings.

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
    { id: "internal-fast", kind: "text", label: "Internal Fast" },
  ],
  create: ({ defaults, env, id, models, settings }) => ({
    provider: myAiSdkProvider({
      apiKey: env[settings.apiKey],
      baseURL: settings.baseURL,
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
