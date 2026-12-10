import { codexModels, codexProvider } from "@foundry/models/providers/codex";
import { codex as codexDialect } from "@foundry/prompts/providers/codex";
import { openai } from "@foundry/usage/providers/openai";
import { DEFAULT_PROVIDER } from "~/lib/definitions/handles";
import type { ProviderPlugin } from "~/lib/providers/plugins";
import type { Bin } from "~/providers/cli";
import { BIN, cliUnavailableReason, guestOf, scopedCli } from "~/providers/cli";
import { providerInstalled } from "~/providers/installed";

export const codex: ProviderPlugin<Bin> = Object.defineProperty(
  {
    accountEnv: ["HOME", "CODEX_*", "OPENAI_*", "AZURE_*"],
    catalog: () => [],
    create: ({ defaults, env, id, models, settings }) => {
      const path = scopedCli("codex", settings, env);
      return {
        dialect: codexDialect,
        execution: guestOf("codex", env, path),
        provider: codexProvider({
          config: {
            available:
              path !== null &&
              models.length > 0 &&
              providerInstalled("ai-sdk-provider-codex-cli"),
            ...(path === null ? {} : { binPath: path }),
          },
          env,
          id,
          models: [...models],
          ...(defaults ? { defaults } : {}),
        }),
        usage: openai({
          auth: "env",
          ...(path === null ? {} : { binPath: path }),
          env,
          name: id,
        }),
      };
    },
    detect: ({ env }) => {
      const path = scopedCli("codex", {}, env);
      return path === null || !providerInstalled("ai-sdk-provider-codex-cli")
        ? null
        : { binPath: path };
    },
    diagnose: ({ env }) =>
      cliUnavailableReason("codex", "ai-sdk-provider-codex-cli", env),
    id: "codex",
    label: "Codex",
    list: async ({ env, settings, signal }) => {
      const binPath = scopedCli("codex", settings, env);
      return binPath === null || !providerInstalled("ai-sdk-provider-codex-cli")
        ? []
        : await codexModels({ binPath, env, signal });
    },
    settings: BIN,
  },
  DEFAULT_PROVIDER,
  { value: true }
);

// biome-ignore lint/performance/noBarrelFile: Public provider subpath re-exports its model provider factory.
export { codexProvider } from "@foundry/models/providers/codex";
