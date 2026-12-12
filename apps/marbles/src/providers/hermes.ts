import { isAbsolute } from "node:path";
import type { TextGenerator } from "@foundry/models";
import {
  createHermesTextGenerator,
  hermesModels,
  hermesProvider,
} from "@foundry/models/providers/hermes";
import { meteredAccount } from "@foundry/usage";
import { z } from "zod";
import {
  createHermesGuestDescriptor,
  createHermesGuestDriver,
} from "~/host/guest/hermes";
import {
  createLocalHermesDriver,
  HERMES_UPSTREAM_ENV_KEY_LIST,
  type HermesUpstreamEnvKey,
  type HermesUpstreamProvider,
  localHermesEnvironment,
  resolveHermesUpstreamEnvKey,
  resolveHermesUpstreamProvider,
} from "~/host/local/hermes";
import { which } from "~/host/which";
import { DEFAULT_PROVIDER } from "~/lib/definitions/handles";
import { configurableProvider } from "~/lib/providers/plugins";
import {
  BIN,
  type Bin,
  createCatalogTextGenerator,
  credentialReference,
  withoutVariables,
} from "~/providers/cli";
import { credential } from "~/providers/credential";

const SETTINGS = BIN.extend({
  apiKey: credentialReference.optional(),
  hermesHome: z
    .string()
    .refine(isAbsolute, "hermesHome must be absolute")
    .optional(),
  mcpTransport: z.enum(["http", "stdio"]).optional(),
  upstreamProvider: z
    .enum(["anthropic", "gemini", "openai", "openrouter", "xai"])
    .optional(),
}).refine(
  (settings) => !(settings.apiKey && settings.hermesHome),
  "Choose either apiKey or an existing Hermes home directory."
);

type HermesSettings = z.infer<typeof SETTINGS>;

function resolveHermesBinary(
  settings: Bin,
  env: Readonly<Record<string, string>>
): string | null {
  if (settings.binPath) {
    return settings.binPath;
  }
  const path = env.PATH || "";
  return which("hermes-acp", path) ?? which("hermes", path);
}

function resolveHermesAccount(
  host: Readonly<Record<string, string>>,
  settings: HermesSettings
): {
  readonly apiKey?: string;
  readonly apiKeyEnvVar?: HermesUpstreamEnvKey;
  readonly env: Readonly<Record<string, string>>;
  readonly upstreamProvider?: HermesUpstreamProvider;
} {
  const upstreamProvider = resolveHermesUpstreamProvider({
    ...(settings.apiKey === undefined ? {} : { apiKeyRef: settings.apiKey }),
    ...(settings.upstreamProvider === undefined
      ? {}
      : { upstreamProvider: settings.upstreamProvider }),
  });
  if (settings.apiKey !== undefined) {
    const apiKey = credential(host, settings.apiKey);
    const apiKeyEnvVar = resolveHermesUpstreamEnvKey({
      apiKeyRef: settings.apiKey,
      ...(settings.upstreamProvider === undefined
        ? {}
        : { upstreamProvider: settings.upstreamProvider }),
    });
    const stripped = withoutVariables(host, [
      "HERMES_HOME",
      ...HERMES_UPSTREAM_ENV_KEY_LIST,
    ]);
    return {
      apiKey,
      apiKeyEnvVar,
      env: { ...stripped, [apiKeyEnvVar]: apiKey },
      ...(upstreamProvider === undefined ? {} : { upstreamProvider }),
    };
  }
  if (settings.hermesHome !== undefined) {
    const stripped = withoutVariables(host, HERMES_UPSTREAM_ENV_KEY_LIST);
    return {
      env: { ...stripped, HERMES_HOME: settings.hermesHome },
      ...(upstreamProvider === undefined ? {} : { upstreamProvider }),
    };
  }
  return {
    env: host,
    ...(upstreamProvider === undefined ? {} : { upstreamProvider }),
  };
}

export const hermes = configurableProvider<HermesSettings>(
  {
    accountEnv: [
      "HOME",
      "HERMES_HOME",
      "OPENROUTER_API_KEY",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GEMINI_API_KEY",
      "XAI_API_KEY",
    ],
    catalog: () => [],
    create: ({ defaults, env: host, id, models, settings }) => {
      const path = resolveHermesBinary(settings, host);
      const account = resolveHermesAccount(host, settings);
      const resolveGenerator = (): TextGenerator => {
        const runtimeEnv = localHermesEnvironment(host, {
          ...(account.apiKey === undefined ? {} : { apiKey: account.apiKey }),
          ...(account.apiKeyEnvVar === undefined
            ? {}
            : { apiKeyEnvVar: account.apiKeyEnvVar }),
          ...(settings.hermesHome === undefined
            ? {}
            : { hermesHome: settings.hermesHome }),
        });
        return createHermesTextGenerator({
          ...(path === null ? {} : { binPath: path }),
          env: runtimeEnv,
          id,
          ...(account.upstreamProvider === undefined
            ? {}
            : { upstreamProvider: account.upstreamProvider }),
        });
      };
      const baseTextGenerator: TextGenerator = {
        generate: (request) => resolveGenerator().generate(request),
        generateObject: (request) => resolveGenerator().generateObject(request),
      };
      const textGenerator = createCatalogTextGenerator(
        baseTextGenerator,
        models,
        defaults?.text
      );
      const provider = Object.assign(
        hermesProvider({
          config: {
            available: path !== null && models.length > 0,
            ...(path === null ? {} : { binPath: path }),
            ...(account.upstreamProvider === undefined
              ? {}
              : { upstreamProvider: account.upstreamProvider }),
          },
          env: account.env,
          id,
          models: [...models],
          ...(defaults ? { defaults } : {}),
        }),
        { textGenerator }
      );
      return {
        execution: {
          ...(account.apiKey === undefined ? {} : { apiKey: account.apiKey }),
          ...(path === null ? {} : { bin: path }),
          driver: createHermesGuestDriver({
            ...(account.upstreamProvider === undefined
              ? {}
              : { upstreamProvider: account.upstreamProvider }),
          }),
          env: account.env,
          guest: createHermesGuestDescriptor({
            ...(account.apiKeyEnvVar === undefined
              ? {}
              : { envKey: account.apiKeyEnvVar }),
            ...(settings.hermesHome === undefined
              ? {}
              : { refuseAmbientEnv: true }),
            ...(account.upstreamProvider === undefined
              ? {}
              : { upstreamProvider: account.upstreamProvider }),
          }),
          harness: "hermes",
          localDriver: createLocalHermesDriver({
            ...(account.apiKey === undefined ? {} : { apiKey: account.apiKey }),
            ...(account.apiKeyEnvVar === undefined
              ? {}
              : { apiKeyEnvVar: account.apiKeyEnvVar }),
            binPath: path,
            ...(settings.hermesHome === undefined
              ? {}
              : { hermesHome: settings.hermesHome }),
            ...(settings.mcpTransport === undefined
              ? {}
              : { mcpTransport: settings.mcpTransport }),
            ...(account.upstreamProvider === undefined
              ? {}
              : { upstreamProvider: account.upstreamProvider }),
          }),
        },
        provider,
        textGenerator,
        ...(account.apiKey ? { usage: meteredAccount({ name: id }) } : {}),
      };
    },
    detect: ({ env }) => (resolveHermesBinary({}, env) === null ? null : {}),
    diagnose: ({ env }) =>
      resolveHermesBinary({}, env) === null
        ? "hermes-acp or hermes not on PATH"
        : undefined,
    id: "hermes",
    label: "Hermes",
    list: async ({ env: host, settings, signal }) => {
      const binPath = resolveHermesBinary(settings, host);
      if (binPath === null) {
        return [];
      }
      const account = resolveHermesAccount(host, settings);
      const runtimeEnv = localHermesEnvironment(host, {
        ...(account.apiKey === undefined ? {} : { apiKey: account.apiKey }),
        ...(account.apiKeyEnvVar === undefined
          ? {}
          : { apiKeyEnvVar: account.apiKeyEnvVar }),
        ...(settings.hermesHome === undefined
          ? {}
          : { hermesHome: settings.hermesHome }),
      });
      return await hermesModels({ binPath, env: runtimeEnv, signal });
    },
    secrets: ["apiKey"],
    settings: SETTINGS,
    usesProcessEnvironment: (settings) => !settings.apiKey,
  },
  { [DEFAULT_PROVIDER]: { value: true } }
);

// biome-ignore lint/performance/noBarrelFile: Public provider subpath re-exports its model provider factory.
export { hermesProvider } from "@foundry/models/providers/hermes";
