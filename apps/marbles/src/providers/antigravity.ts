import { isAbsolute } from "node:path";
import {
  ANTIGRAVITY_AUTH_METHODS,
  type AntigravityAuthMethod,
  antigravityModels,
  antigravityProvider,
  createAntigravityTextGenerator,
  isAntigravityOAuthMethod,
} from "@foundry/models/providers/antigravity";
import { antigravity as antigravityUsage } from "@foundry/usage/providers/antigravity";
import { z } from "zod";
import {
  createAntigravityGuestDescriptor,
  createAntigravityGuestDriver,
} from "~/host/guest/antigravity";
import { createLocalAntigravityDriver } from "~/host/local/antigravity";
import { DEFAULT_PROVIDER } from "~/lib/definitions/handles";
import { configurableProvider } from "~/lib/providers/plugins";
import {
  BIN,
  cli,
  cliUnavailableReason,
  createCatalogTextGenerator,
  credentialReference,
} from "~/providers/cli";
import { credential } from "~/providers/credential";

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

const CONFLICTING_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
]);

function stripConflictingEnv(
  host: Readonly<Record<string, string>>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(host)) {
    const upper = key.toUpperCase();
    if (CONFLICTING_ENV_KEYS.has(upper) || upper.startsWith("GOOGLE_CLOUD_")) {
      continue;
    }
    result[key] = value;
  }
  return result;
}

function envValue(
  env: Readonly<Record<string, string | undefined>>,
  key: string
): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function resolveAuthMethod(
  settings: AntigravitySettings,
  env: Readonly<Record<string, string | undefined>>
): AntigravityAuthMethod {
  if (settings.auth !== undefined) {
    return settings.auth;
  }
  if (settings.apiKey !== undefined) {
    return "gemini-api-key";
  }
  if (envValue(env, "GEMINI_API_KEY") !== undefined) {
    return "gemini-api-key";
  }
  if (envValue(env, "GOOGLE_API_KEY") !== undefined) {
    return "agent-platform";
  }
  return "oauth-personal";
}

function antigravityEnvironment(
  host: Readonly<Record<string, string>>,
  settings: AntigravitySettings
): Readonly<Record<string, string>> {
  const explicitBinding =
    settings.auth !== undefined ||
    settings.apiKey !== undefined ||
    settings.geminiHome !== undefined;
  if (!explicitBinding) {
    return host;
  }
  const env = stripConflictingEnv(host);
  if (settings.geminiHome !== undefined) {
    env.GEMINI_HOME = settings.geminiHome;
  }
  if (settings.apiKey !== undefined) {
    const key = credential(host, settings.apiKey);
    if (settings.auth === "agent-platform") {
      env.GOOGLE_API_KEY = key;
    } else {
      env.GEMINI_API_KEY = key;
    }
  } else if (settings.auth === "gemini-api-key") {
    const hostKey = envValue(host, "GEMINI_API_KEY");
    if (hostKey !== undefined) {
      env.GEMINI_API_KEY = hostKey;
    }
  } else if (settings.auth === "agent-platform") {
    const hostKey = envValue(host, "GOOGLE_API_KEY");
    if (hostKey !== undefined) {
      env.GOOGLE_API_KEY = hostKey;
    }
  }
  return env;
}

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
      const env = antigravityEnvironment(host, settings);
      const path = cli("agy", settings, env);
      const authMethod = resolveAuthMethod(settings, env);
      const geminiHome = settings.geminiHome ?? env.GEMINI_HOME;
      const apiKey = settings.apiKey
        ? credential(host, settings.apiKey)
        : undefined;
      const textGenerator = createCatalogTextGenerator(
        createAntigravityTextGenerator({
          authMethodId: authMethod,
          ...(path === null ? {} : { binPath: path }),
          env,
          ...(geminiHome === undefined ? {} : { geminiHome }),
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
            authMethodId: authMethod,
            available: path !== null && models.length > 0,
            ...(path === null ? {} : { binPath: path }),
            ...(geminiHome === undefined ? {} : { geminiHome }),
            ...(settings.thoughtLevel === undefined
              ? {}
              : { thoughtLevel: settings.thoughtLevel }),
          },
          env,
          id,
          models: [...models],
          ...(defaults ? { defaults } : {}),
        }),
        { textGenerator }
      );
      return {
        execution: {
          ...(apiKey === undefined ? {} : { apiKey }),
          ...(path === null ? {} : { bin: path }),
          driver: createAntigravityGuestDriver(
            settings.thoughtLevel === undefined
              ? {}
              : { thoughtLevel: settings.thoughtLevel }
          ),
          env,
          guest: createAntigravityGuestDescriptor(
            settings.auth === undefined ? {} : { authMethod: settings.auth }
          ),
          harness: "antigravity",
          localDriver: createLocalAntigravityDriver({
            ...(settings.auth === undefined
              ? {}
              : { authMethod: settings.auth }),
            binPath: path,
            ...(settings.geminiHome === undefined
              ? {}
              : { geminiHome: settings.geminiHome }),
            ...(settings.thoughtLevel === undefined
              ? {}
              : { thoughtLevel: settings.thoughtLevel }),
          }),
        },
        provider,
        textGenerator,
        usage: antigravityUsage({
          auth: "env",
          authMethod,
          ...(path === null ? {} : { binPath: path }),
          ...(geminiHome === undefined ? {} : { configDir: geminiHome }),
          env,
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
      const env = antigravityEnvironment(host, settings);
      const binPath = cli("agy", settings, env);
      if (binPath === null) {
        return [];
      }
      const authMethodId = resolveAuthMethod(settings, env);
      const geminiHome = settings.geminiHome ?? env.GEMINI_HOME;
      return await antigravityModels({
        authMethodId,
        binPath,
        env,
        ...(geminiHome === undefined ? {} : { geminiHome }),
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
