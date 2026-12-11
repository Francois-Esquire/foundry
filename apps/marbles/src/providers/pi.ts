import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { PI_DEFAULT_MODELS, piProvider } from "@foundry/models/providers/pi";
import { pi as piDialect } from "@foundry/prompts/providers/pi";
import { meteredAccount } from "@foundry/usage";
import { z } from "zod";
import { createLocalPiDriver } from "~/host/local/drivers";
import { DEFAULT_PROVIDER } from "~/lib/definitions/handles";
import { configurableProvider } from "~/lib/providers/plugins";
import {
  BIN,
  cli,
  cliUnavailableReason,
  credentialReference,
  guestOf,
} from "~/providers/cli";
import { credential } from "~/providers/credential";
import { providerInstalled } from "~/providers/installed";

const SETTINGS = BIN.extend({
  agentDir: z
    .string()
    .refine(isAbsolute, "agentDir must be absolute")
    .optional(),
  apiKey: credentialReference.optional(),
}).refine(
  (s) => !(s.apiKey && s.agentDir),
  "Choose either apiKey or an existing Pi account directory."
);

function savedAccounts(directory: string) {
  try {
    return JSON.parse(readFileSync(join(directory, "auth.json"), "utf8"));
  } catch {
    return {};
  }
}

function requireSavedAccount(directory: string, model: string) {
  const vendor = model.split("/")[0] ?? "";
  const entry = savedAccounts(directory)?.[vendor];
  if (
    !(
      (entry?.type === "api_key" && entry.key) ||
      (entry?.type === "oauth" && entry.access)
    )
  ) {
    throw new Error(`No Pi credential for ${vendor} in the selected agentDir.`);
  }
}

export const pi = configurableProvider<z.infer<typeof SETTINGS>>(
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
    catalog: () => PI_DEFAULT_MODELS,
    create: ({ defaults, env, id, models, settings }) => {
      const path = cli("pi", settings, env);
      const { agentDir, apiKey } = settings;
      const key = apiKey && credential(env, apiKey);
      const accountEnv = agentDir
        ? { ...env, PI_CODING_AGENT_DIR: agentDir }
        : env;
      const assertAccount = agentDir
        ? (model: string) => requireSavedAccount(agentDir, model)
        : undefined;
      return {
        dialect: piDialect,
        execution: {
          ...guestOf(
            "pi",
            accountEnv,
            path,
            createLocalPiDriver({
              ...(key ? { apiKey: key } : {}),
              binPath: path,
            })
          ),
          ...(key ? { apiKey: key } : {}),
          ...(assertAccount ? { assertAccount } : {}),
        },
        ...(key ? { usage: meteredAccount({ name: id }) } : {}),
        provider: piProvider({
          config: {
            ...(assertAccount ? { assertAccount } : {}),
            ...(key ? { apiKey: key } : {}),
            ...(agentDir ? { defaultSettings: { agentDir } } : {}),
            available: path !== null && providerInstalled("ai-sdk-provider-pi"),
          },
          id,
          models: [...models],
          ...(defaults ? { defaults } : {}),
        }),
      };
    },
    detect: ({ env }) =>
      providerInstalled("ai-sdk-provider-pi") && cli("pi", {}, env) !== null
        ? {}
        : null,
    diagnose: ({ env }) =>
      cliUnavailableReason("pi", "ai-sdk-provider-pi", env),
    id: "pi",
    label: "Pi",
    secrets: ["apiKey"],
    settings: SETTINGS,
    usesProcessEnvironment: (settings) => !settings.apiKey,
  },
  { [DEFAULT_PROVIDER]: { value: true } }
);

// biome-ignore lint/performance/noBarrelFile: Public provider subpath re-exports its model provider factory.
export { piProvider } from "@foundry/models/providers/pi";
