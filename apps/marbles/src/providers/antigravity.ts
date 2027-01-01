import { isAbsolute } from "node:path";
import {
  ANTIGRAVITY_AUTH_METHODS,
  antigravityModels,
  antigravityProvider,
  isAntigravityOAuthMethod,
} from "@foundry/models/providers/antigravity";
import { antigravity as antigravityDialect } from "@foundry/prompts/providers/antigravity";
import { antigravity as antigravityUsage } from "@foundry/usage/providers/antigravity";
import { z } from "zod";
import {
  createLocalAntigravityDriver,
  createLocalAntigravityTextGenerator,
  prepareLocalAntigravityLaunch,
  resolveLocalAntigravityAccount,
} from "~/host/local/antigravity";
import {
  createSandboxAntigravityDescriptor,
  createSandboxAntigravityDriver,
} from "~/host/sandbox/antigravity";
import { DEFAULT_PROVIDER } from "~/lib/definitions/handles";
import { configurableProvider } from "~/lib/providers/plugins";
import {
  BIN,
  cli,
  cliUnavailableReason,
  createCatalogTextGenerator,
  credentialReference,
} from "~/providers/cli";

const SETTINGS = BIN.extend({
  apiKey: credentialReference.optional(),
  auth: z.enum(ANTIGRAVITY_AUTH_METHODS).optional(),
  geminiHome: z
    .string()
    .refine(isAbsolute, "geminiHome must be absolute")
    .optional(),
  thoughtLevel: z.string().min(1).optional(),
}).refine(
  (settings) =>
    !(
      settings.auth !== undefined &&
      isAntigravityOAuthMethod(settings.auth) &&
      settings.apiKey
    ),
  "OAuth authentication cannot be combined with an API key"
);

type AntigravitySettings = z.infer<typeof SETTINGS>;

export const antigravity = configurableProvider<AntigravitySettings>(
  {
    accountEnv: [
      "HOME",
      "GEMINI_HOME",
      "GEMINI_API_KEY",
      "GOOGLE_API_KEY",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "GOOGLE_GENAI_USE_VERTEXAI",
      "GOOGLE_CLOUD_*",
      "GCLOUD_PROJECT",
      "CLOUDSDK_CORE_PROJECT",
      "AGY_ACP_*",
    ],
    catalog: () => [],
    create: ({ defaults, env: host, id, models, settings }) => {
      const account = resolveLocalAntigravityAccount(host, settings);
      const path = cli("agy", settings, account.env);
      const { usageConfigDir } = account;
      const textGenerator = createCatalogTextGenerator(
        createLocalAntigravityTextGenerator({
          ...(account.apiKey === undefined ? {} : { apiKey: account.apiKey }),
          authMethod: account.authMethod,
          binPath: path,
          env: account.env,
          ...(account.explicitGeminiHome === undefined
            ? {}
            : { explicitGeminiHome: account.explicitGeminiHome }),
          ...(settings.thoughtLevel === undefined
            ? {}
            : { thoughtLevel: settings.thoughtLevel }),
        }),
        models,
        defaults?.text
      );
      const provider = Object.assign(
        antigravityProvider({
          config: {
            authMethodId: account.authMethod,
            available: path !== null && models.length > 0,
            ...(path === null ? {} : { binPath: path }),
            ...(usageConfigDir === undefined
              ? {}
              : { geminiHome: usageConfigDir }),
            ...(settings.thoughtLevel === undefined
              ? {}
              : { thoughtLevel: settings.thoughtLevel }),
          },
          env: account.env,
          id,
          models: [...models],
          ...(defaults ? { defaults } : {}),
        }),
        { textGenerator }
      );
      return {
        dialect: antigravityDialect,
        execution: {
          ...(settings.apiKey !== undefined && account.apiKey !== undefined
            ? { apiKey: account.apiKey }
            : {}),
          ...(path === null ? {} : { bin: path }),
          env: account.env,
          harness: "antigravity",
          localDriver: createLocalAntigravityDriver({
            authMethod: account.authMethod,
            binPath: path,
            ...(account.explicitGeminiHome === undefined
              ? {}
              : { geminiHome: account.explicitGeminiHome }),
            ...(settings.thoughtLevel === undefined
              ? {}
              : { thoughtLevel: settings.thoughtLevel }),
          }),
          sandbox: createSandboxAntigravityDescriptor(
            settings.auth === undefined ? {} : { authMethod: settings.auth }
          ),
          sandboxDriver: createSandboxAntigravityDriver(
            settings.thoughtLevel === undefined
              ? {}
              : { thoughtLevel: settings.thoughtLevel }
          ),
        },
        provider,
        textGenerator,
        usage: antigravityUsage({
          auth: "env",
          authMethod: account.authMethod,
          ...(path === null ? {} : { binPath: path }),
          ...(usageConfigDir === undefined
            ? {}
            : { configDir: usageConfigDir }),
          env: account.env,
          name: id,
        }),
      };
    },
    detect: ({ env }) => {
      const path = cli("agy", {}, env);
      return path === null ? null : { binPath: path };
    },
    diagnose: ({ env }) => cliUnavailableReason("agy", undefined, env),
    id: "antigravity",
    label: "Antigravity",
    list: async ({ env: host, settings, signal }) => {
      const account = resolveLocalAntigravityAccount(host, settings);
      const binPath = cli("agy", settings, account.env);
      if (binPath === null) {
        return [];
      }
      const launch = prepareLocalAntigravityLaunch({
        ...(account.apiKey === undefined ? {} : { apiKey: account.apiKey }),
        authMethod: account.authMethod,
        env: account.env,
        ...(account.explicitGeminiHome === undefined
          ? {}
          : { explicitGeminiHome: account.explicitGeminiHome }),
        headless: true,
      });
      return await antigravityModels({
        authMethodId: launch.authMethod,
        binPath,
        env: launch.env,
        geminiHome: launch.geminiHome,
        signal,
      });
    },
    secrets: ["apiKey"],
    settings: SETTINGS,
  },
  { [DEFAULT_PROVIDER]: { value: true } }
);

// biome-ignore lint/performance/noBarrelFile: Public provider subpath re-exports its model provider factory.
export { antigravityProvider } from "@foundry/models/providers/antigravity";
