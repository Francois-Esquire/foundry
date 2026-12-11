import { isAbsolute } from "node:path";
import {
  codexModels,
  codexProvider,
  createCodexTextGenerator,
} from "@foundry/models/providers/codex";
import { codex as codexDialect } from "@foundry/prompts/providers/codex";
import { openai } from "@foundry/usage/providers/openai";
import { z } from "zod";
import { createLocalCodexDriver } from "~/host/local/drivers";
import { DEFAULT_PROVIDER } from "~/lib/definitions/handles";
import { configurableProvider } from "~/lib/providers/plugins";
import {
  ACCOUNT,
  cli,
  cliUnavailableReason,
  createCatalogTextGenerator,
  guestOf,
  withoutVariables,
} from "~/providers/cli";
import { credential } from "~/providers/credential";
import { providerInstalled } from "~/providers/installed";

const SETTINGS = ACCOUNT.extend({
  codexHome: z
    .string()
    .refine(isAbsolute, "codexHome must be absolute")
    .optional(),
}).refine(
  (s) => !((s.auth || s.codexHome) && s.apiKey),
  "A subscription login and an API key cannot be combined"
);
type CodexSettings = z.infer<typeof SETTINGS>;

function codexEnvironment(
  host: Readonly<Record<string, string>>,
  settings: CodexSettings
) {
  if (!(settings.auth || settings.codexHome || settings.apiKey)) {
    return host;
  }
  const env = withoutVariables(host, [
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    "OPENAI_BASE_URL",
    "AZURE_OPENAI_ENDPOINT",
    "AZURE_OPENAI_API_KEY",
  ]);
  if (settings.apiKey) {
    return { ...env, OPENAI_API_KEY: credential(host, settings.apiKey) };
  }
  return settings.codexHome ? { ...env, CODEX_HOME: settings.codexHome } : env;
}

export const codex = configurableProvider<CodexSettings>(
  {
    accountEnv: ["HOME", "CODEX_*", "OPENAI_*", "AZURE_*"],
    catalog: () => [],
    create: ({ defaults, env: host, id, models, settings }) => {
      const env = codexEnvironment(host, settings);
      const path = cli("codex", settings, env);
      const subscription = Boolean(settings.auth || settings.codexHome);
      const textGenerator = createCatalogTextGenerator(
        createCodexTextGenerator({
          ...(path === null ? {} : { binPath: path }),
          env,
        }),
        models,
        defaults?.text
      );
      const provider = Object.assign(
        codexProvider({
          config: {
            available:
              path !== null &&
              models.length > 0 &&
              providerInstalled("ai-sdk-provider-codex-cli"),
            subscription,
            ...(path === null ? {} : { binPath: path }),
          },
          env,
          id,
          models: [...models],
          ...(defaults ? { defaults } : {}),
        }),
        { textGenerator }
      );
      return {
        dialect: codexDialect,
        execution: guestOf(
          "codex",
          env,
          path,
          createLocalCodexDriver({ binPath: path, subscription })
        ),
        provider,
        textGenerator,
        usage: openai({
          auth: "env",
          ...(path === null ? {} : { binPath: path }),
          env,
          name: id,
        }),
      };
    },
    detect: ({ env }) => {
      const path = cli("codex", {}, env);
      return path === null || !providerInstalled("ai-sdk-provider-codex-cli")
        ? null
        : { binPath: path };
    },
    diagnose: ({ env }) =>
      cliUnavailableReason("codex", "ai-sdk-provider-codex-cli", env),
    id: "codex",
    label: "Codex",
    list: async ({ env: host, settings, signal }) => {
      const env = codexEnvironment(host, settings);
      const binPath = cli("codex", settings, env);
      return binPath === null || !providerInstalled("ai-sdk-provider-codex-cli")
        ? []
        : await codexModels({
            binPath,
            env,
            signal,
            subscription: Boolean(settings.auth || settings.codexHome),
          });
    },
    secrets: ["apiKey"],
    settings: SETTINGS,
  },
  { [DEFAULT_PROVIDER]: { value: true } }
);

// biome-ignore lint/performance/noBarrelFile: Public provider subpath re-exports its model provider factory.
export { codexProvider } from "@foundry/models/providers/codex";
