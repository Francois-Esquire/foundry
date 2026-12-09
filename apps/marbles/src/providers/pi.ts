import { PI_DEFAULT_MODELS, piProvider } from "@foundry/models/providers/pi";
import { pi as piDialect } from "@foundry/prompts/providers/pi";
import { which } from "~/host/which";
import { DEFAULT_PROVIDER } from "~/lib/definitions/handles";
import type { ProviderPlugin } from "~/lib/providers/plugins";
import type { Bin } from "~/providers/cli";
import { BIN, cli, cliUnavailableReason, guestOf } from "~/providers/cli";
import { providerInstalled } from "~/providers/installed";

export const pi: ProviderPlugin<Bin> = Object.defineProperty(
  {
    accountEnv: [
      "HOME",
      "PI_CODING_AGENT_DIR",
      "AI_GATEWAY_API_KEY",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_OAUTH_TOKEN",
      "AWS_*",
      "AZURE_*",
      "CEREBRAS_API_KEY",
      "COPILOT_GITHUB_TOKEN",
      "GCLOUD_PROJECT",
      "GEMINI_API_KEY",
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "GOOGLE_*",
      "GROQ_API_KEY",
      "HF_TOKEN",
      "KIMI_API_KEY",
      "MINIMAX_API_KEY",
      "MINIMAX_CN_API_KEY",
      "MISTRAL_API_KEY",
      "OPENAI_API_KEY",
      "OPENCODE_API_KEY",
      "OPENROUTER_API_KEY",
      "XAI_API_KEY",
      "ZAI_API_KEY",
    ],
    ambient: true,
    catalog: () => PI_DEFAULT_MODELS,
    create: ({ defaults, env, id, models, settings }) => {
      const path = cli("pi", settings, env);
      return {
        dialect: piDialect,
        execution: guestOf("pi", env, path),
        provider: piProvider({
          config: {
            available: path !== null && providerInstalled("ai-sdk-provider-pi"),
          },
          id,
          models: [...models],
          ...(defaults ? { defaults } : {}),
        }),
      };
    },
    detect: ({ env }) =>
      providerInstalled("ai-sdk-provider-pi") &&
      which("pi", env.PATH || "") !== null
        ? {}
        : null,
    diagnose: ({ env }) =>
      cliUnavailableReason("pi", "ai-sdk-provider-pi", env),
    id: "pi",
    label: "Pi",
    settings: BIN,
  },
  DEFAULT_PROVIDER,
  { value: true }
);

// biome-ignore lint/performance/noBarrelFile: Public provider subpath re-exports its model provider factory.
export { piProvider } from "@foundry/models/providers/pi";
