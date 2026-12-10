import {
  claudeCodeModels,
  claudeCodeProvider,
} from "@foundry/models/providers/claude-code";
import { claudeCode as claudeCodeDialect } from "@foundry/prompts/providers/claude-code";
import { anthropic } from "@foundry/usage/providers/anthropic";
import { DEFAULT_PROVIDER } from "~/lib/definitions/handles";
import type { ProviderPlugin } from "~/lib/providers/plugins";
import type { Bin } from "~/providers/cli";
import { BIN, cliUnavailableReason, guestOf, scopedCli } from "~/providers/cli";
import { providerInstalled } from "~/providers/installed";

export const claudeCode: ProviderPlugin<Bin> = Object.defineProperty(
  {
    accountEnv: [
      "HOME",
      "USER",
      "CLAUDE_CONFIG_DIR",
      "CLAUDE_SECURESTORAGE_CONFIG_DIR",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_USE_*",
      "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
      "CLAUDE_CODE_SKIP_VERTEX_AUTH",
      "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
      "ANTHROPIC_*",
      "AWS_*",
      "AZURE_*",
      "GOOGLE_*",
      "GCLOUD_*",
      "CLOUDSDK_*",
      "CLOUD_ML_REGION",
      "VERTEX_REGION_*",
    ],
    catalog: () => [],
    create: ({ defaults, env, id, models, settings }) => {
      const path = scopedCli("claude", settings, env);
      return {
        dialect: claudeCodeDialect,
        execution: guestOf("claude-code", env, path),
        provider: claudeCodeProvider({
          config: {
            available:
              path !== null &&
              models.length > 0 &&
              providerInstalled("ai-sdk-provider-claude-code"),
            ...(path
              ? {
                  defaultSettings: {
                    pathToClaudeCodeExecutable: path,
                  },
                }
              : {}),
          },
          env,
          id,
          models: [...models],
          ...(defaults ? { defaults } : {}),
        }),
        usage: anthropic({
          auth: "env",
          ...(path === null ? {} : { binPath: path }),
          env,
          name: id,
        }),
      };
    },
    detect: ({ env }) =>
      providerInstalled("ai-sdk-provider-claude-code") &&
      scopedCli("claude", {}, env) !== null
        ? {}
        : null,
    diagnose: ({ env }) =>
      cliUnavailableReason("claude", "ai-sdk-provider-claude-code", env),
    id: "claude-code",
    label: "Claude Code",
    list: async ({ env, settings, signal }) => {
      const binPath = scopedCli("claude", settings, env);
      return binPath === null ||
        !providerInstalled("ai-sdk-provider-claude-code")
        ? []
        : await claudeCodeModels({ binPath, env, signal });
    },
    settings: BIN,
  },
  DEFAULT_PROVIDER,
  { value: true }
);

// biome-ignore lint/performance/noBarrelFile: Public provider subpath re-exports its model provider factory.
export { claudeCodeProvider } from "@foundry/models/providers/claude-code";
