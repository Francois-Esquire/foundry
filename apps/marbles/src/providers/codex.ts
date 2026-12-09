import { isAbsolute } from "node:path";
import { codexModels, codexProvider } from "@foundry/models/providers/codex";
import { codex as codexDialect } from "@foundry/prompts/providers/codex";
import { openai } from "@foundry/usage/providers/openai";
import { z } from "zod";
import { DEFAULT_PROVIDER } from "~/lib/definitions/handles";
import { configurableProvider } from "~/lib/providers/plugins";
import { ACCOUNT, cli, guestOf, withoutVariables } from "~/providers/cli";
import { credential, optionalCredential } from "~/providers/credential";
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
  const subscription = settings.auth || settings.codexHome;
  const env = withoutVariables(host, [
    "OPENAI_API_KEY",
    "CODEX_API_KEY",
    ...(subscription || settings.apiKey
      ? ["OPENAI_BASE_URL", "AZURE_OPENAI_ENDPOINT", "AZURE_OPENAI_API_KEY"]
      : []),
  ]);
  if (subscription) {
    return settings.codexHome
      ? { ...env, CODEX_HOME: settings.codexHome }
      : env;
  }
  const key = settings.apiKey
    ? credential(host, settings.apiKey)
    : (optionalCredential(host, "OPENAI_API_KEY") ??
      optionalCredential(host, "CODEX_API_KEY"));
  return key ? { ...env, OPENAI_API_KEY: key } : env;
}

export const codex = configurableProvider<CodexSettings>(
  {
    accountEnv: ["HOME", "CODEX_*", "OPENAI_*", "AZURE_*"],
    catalog: () => [],
    create: ({ defaults, env: host, id, models, settings }) => {
      const env = codexEnvironment(host, settings);
      const path = cli("codex", settings, env);
      return {
        dialect: codexDialect,
        execution: guestOf("codex", env, path),
        provider: codexProvider({
          config: {
            available:
              path !== null &&
              models.length > 0 &&
              providerInstalled("ai-sdk-provider-codex-cli"),
            isolated: Boolean(settings.apiKey),
            subscription: Boolean(settings.auth || settings.codexHome),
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
      const path = cli("codex", {}, env);
      return path === null || !providerInstalled("ai-sdk-provider-codex-cli")
        ? null
        : { binPath: path };
    },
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
            isolated: Boolean(settings.apiKey),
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
