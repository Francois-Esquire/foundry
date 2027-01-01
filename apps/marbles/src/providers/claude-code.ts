import { execFileRecorded } from "@foundry/lib/node/spawn-record";
import {
  claudeCodeModels,
  claudeCodeProvider,
  createClaudeCodeTextGenerator,
} from "@foundry/models/providers/claude-code";
import { claudeCode as claudeCodeDialect } from "@foundry/prompts/providers/claude-code";
import { anthropic } from "@foundry/usage/providers/anthropic";
import { z } from "zod";
import { createLocalClaudeCodeDriver } from "~/host/local/drivers";
import { createSandboxClaudeCodeDriver } from "~/host/sandbox/drivers";
import { DEFAULT_PROVIDER } from "~/lib/definitions/handles";
import { configurableProvider } from "~/lib/providers/plugins";
import {
  ACCOUNT,
  cli,
  cliUnavailableReason,
  createCatalogTextGenerator,
  credentialReference,
  sandboxOf,
  withoutVariables,
} from "~/providers/cli";
import { credential, optionalCredential } from "~/providers/credential";
import { providerInstalled } from "~/providers/installed";

const SETTINGS = ACCOUNT.extend({
  baseURL: z.httpUrl().optional(),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  oauthToken: credentialReference.optional(),
  promptCacheTtl: z.enum(["5m", "1h"]).optional(),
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
        "ANTHROPIC_CUSTOM_HEADERS",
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

function subscriptionCheck(
  settings: ClaudeSettings,
  env: Readonly<Record<string, string>>,
  path: string | null
) {
  if (!settings.auth || env.CLAUDE_CODE_OAUTH_TOKEN || !path) {
    return;
  }
  return async (cwd?: string, signal?: AbortSignal) => {
    const status = await execFileRecorded(path, ["auth", "status", "--json"], {
      cwd,
      env,
      signal,
      timeout: 5000,
    })
      .then(({ stdout }) => JSON.parse(stdout))
      .catch(() => undefined);
    signal?.throwIfAborted();
    if (
      !(
        status?.loggedIn &&
        status.authMethod === "claude.ai" &&
        status.apiProvider === "firstParty"
      )
    ) {
      throw new Error(
        "The selected Claude Code configuration requires a signed-in Claude subscription."
      );
    }
  };
}

function claudeDriverOptions(settings: ClaudeSettings) {
  return {
    ...(settings.effort ? { effort: settings.effort } : {}),
    ...(settings.promptCacheTtl
      ? { promptCacheTtl: settings.promptCacheTtl }
      : {}),
  };
}

export const claudeCode = configurableProvider<ClaudeSettings>(
  {
    accountEnv: [
      "HOME",
      "USER",
      "CLAUDE_CONFIG_DIR",
      "CLAUDE_CODE_MANAGED_SETTINGS_PATH",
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
      const assertAccount = subscriptionCheck(settings, env, path);
      const textGenerator = createCatalogTextGenerator(
        createClaudeCodeTextGenerator({
          ...(path === null ? {} : { binPath: path }),
          ...(settings.effort ? { effort: settings.effort } : {}),
          env,
        }),
        models,
        defaults?.text,
        assertAccount ? (signal) => assertAccount(undefined, signal) : undefined
      );
      const provider = Object.assign(
        claudeCodeProvider({
          assertAccount,
          config: {
            available:
              path !== null &&
              models.length > 0 &&
              providerInstalled("@anthropic-ai/claude-agent-sdk"),
            ...(path || settings.effort
              ? {
                  defaultSettings: {
                    ...(settings.effort ? { effort: settings.effort } : {}),
                    ...(path ? { pathToClaudeCodeExecutable: path } : {}),
                  },
                }
              : {}),
          },
          env,
          id,
          models: [...models],
          ...(defaults ? { defaults } : {}),
        }),
        { textGenerator }
      );
      const driverOptions = claudeDriverOptions(settings);
      const boundAccount = Boolean(
        settings.auth ||
          settings.oauthToken ||
          settings.apiKey ||
          settings.baseURL
      );
      return {
        dialect: claudeCodeDialect,
        execution: {
          ...sandboxOf(
            "claude-code",
            env,
            path,
            createLocalClaudeCodeDriver({
              binPath: path,
              ...driverOptions,
            })
          ),
          sandboxDriver: createSandboxClaudeCodeDriver(driverOptions),
          ...(boundAccount ? { ignoreHostSettings: true } : {}),
          ...(assertAccount
            ? {
                assertAccount: (_modelId, context) =>
                  assertAccount(context?.cwd, context?.signal),
              }
            : {}),
        },
        provider,
        textGenerator,
        usage: anthropic({
          auth: "env",
          ...(path === null ? {} : { binPath: path }),
          env,
          name: id,
        }),
      };
    },
    detect: ({ env }) =>
      providerInstalled("@anthropic-ai/claude-agent-sdk") &&
      cli("claude", {}, env) !== null
        ? {}
        : null,
    diagnose: ({ env }) =>
      cliUnavailableReason("claude", "@anthropic-ai/claude-agent-sdk", env),
    id: "claude-code",
    label: "Claude Code",
    list: async ({ env: host, settings, signal }) => {
      const env = accountEnvironment(host, settings);
      const binPath = cli("claude", settings, env);
      if (
        binPath === null ||
        !providerInstalled("@anthropic-ai/claude-agent-sdk")
      ) {
        return [];
      }
      await subscriptionCheck(settings, env, binPath)?.(undefined, signal);
      return await claudeCodeModels({ binPath, env, signal });
    },
    secrets: ["apiKey", "oauthToken"],
    settings: SETTINGS,
  },
  { [DEFAULT_PROVIDER]: { value: true } }
);

// biome-ignore lint/performance/noBarrelFile: Public provider subpath re-exports its model provider factory.
export { claudeCodeProvider } from "@foundry/models/providers/claude-code";
