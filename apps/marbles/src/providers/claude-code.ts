import {
  claudeCodeModels,
  claudeCodeProvider,
} from "@foundry/models/providers/claude-code";
import { claudeCode as claudeCodeDialect } from "@foundry/prompts/providers/claude-code";
import { anthropic } from "@foundry/usage/providers/anthropic";
import { z } from "zod";
import { claudeSubscriptionToken } from "~/host/guest/credentials";
import { DEFAULT_PROVIDER } from "~/lib/definitions/handles";
import { configurableProvider } from "~/lib/providers/plugins";
import {
  ACCOUNT,
  cli,
  credentialReference,
  guestOf,
  withoutVariables,
} from "~/providers/cli";
import { credential, optionalCredential } from "~/providers/credential";
import { providerInstalled } from "~/providers/installed";

const SETTINGS = ACCOUNT.extend({
  baseURL: z.httpUrl().optional(),
  oauthToken: credentialReference.optional(),
}).refine(
  (s) => !((s.auth || s.oauthToken) && (s.apiKey || s.baseURL)),
  "Subscription credentials cannot be combined with API key or endpoint settings"
);

type ClaudeSettings = z.infer<typeof SETTINGS>;

function accountEnvironment(
  host: Readonly<Record<string, string>>,
  settings: ClaudeSettings
) {
  const subscription = settings.auth || settings.oauthToken;
  const bound = subscription || settings.apiKey || settings.baseURL;
  const env = bound
    ? withoutVariables(host, [
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
      ])
    : host;
  if (subscription) {
    return {
      ...withoutVariables(env, ["ANTHROPIC_API_KEY"]),
      ...(settings.oauthToken
        ? { CLAUDE_CODE_OAUTH_TOKEN: credential(host, settings.oauthToken) }
        : {}),
    };
  }
  const key = bound
    ? credential(host, settings.apiKey ?? "ANTHROPIC_API_KEY")
    : optionalCredential(host, "ANTHROPIC_API_KEY");
  return key
    ? {
        ...withoutVariables(env, ["CLAUDE_CODE_OAUTH_TOKEN"]),
        ANTHROPIC_API_KEY: key,
        ...(settings.baseURL ? { ANTHROPIC_BASE_URL: settings.baseURL } : {}),
      }
    : env;
}

async function subscriptionEnvironment(env: Readonly<Record<string, string>>) {
  return {
    ...env,
    CLAUDE_CODE_OAUTH_TOKEN: await claudeSubscriptionToken({
      env,
      oauthToken: env.CLAUDE_CODE_OAUTH_TOKEN,
    }),
  };
}

export const claudeCode = configurableProvider<ClaudeSettings>(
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
    create: ({ defaults, env: host, id, models, settings }) => {
      const env = accountEnvironment(host, settings);
      const path = cli("claude", settings, env);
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
          ...(settings.auth || settings.oauthToken
            ? { resolveEnv: () => subscriptionEnvironment(env) }
            : {}),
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
      cli("claude", {}, env) !== null
        ? {}
        : null,
    id: "claude-code",
    label: "Claude Code",
    list: async ({ env: host, settings, signal }) => {
      const env = accountEnvironment(host, settings);
      const binPath = cli("claude", settings, env);
      return binPath === null ||
        !providerInstalled("ai-sdk-provider-claude-code")
        ? []
        : await claudeCodeModels({
            binPath,
            env:
              settings.auth || settings.oauthToken
                ? await subscriptionEnvironment(env)
                : env,
            signal,
          });
    },
    secrets: ["apiKey", "oauthToken"],
    settings: SETTINGS,
  },
  { [DEFAULT_PROVIDER]: { value: true } }
);

// biome-ignore lint/performance/noBarrelFile: Public provider subpath re-exports its model provider factory.
export { claudeCodeProvider } from "@foundry/models/providers/claude-code";
