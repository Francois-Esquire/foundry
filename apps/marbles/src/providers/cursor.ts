import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  cursorProvider as baseCursorProvider,
  type CursorProviderOptions,
  createCursorTextGenerator,
  cursorApiKey,
  cursorModels,
  defaultCursorCredentialsPath,
  resolveCursorApiKey,
} from "@foundry/models/providers/cursor";
import { grok as grokDialect } from "@foundry/prompts/providers/grok";
import { cursor as cursorUsage } from "@foundry/usage/providers/cursor";
import { z } from "zod";
import {
  createLocalCursorDriver,
  cursorWorkerCommand,
} from "~/host/local/cursor";
import {
  createSandboxCursorDescriptor,
  createSandboxCursorDriver,
} from "~/host/sandbox/cursor";
import { DEFAULT_PROVIDER } from "~/lib/definitions/handles";
import { configurableProvider } from "~/lib/providers/plugins";
import {
  createCatalogTextGenerator,
  credentialReference,
  withoutVariables,
} from "~/providers/cli";
import { credential } from "~/providers/credential";
import { providerInstalled } from "~/providers/installed";

const SETTINGS = z.strictObject({
  apiEndpoint: z.httpUrl().optional(),
  apiKey: credentialReference.optional(),
  authToken: credentialReference.optional(),
  backendUrl: z.httpUrl().optional(),
  credentialsPath: z
    .string()
    .refine(isAbsolute, "credentialsPath must be absolute")
    .optional(),
  workerPath: z
    .string()
    .refine(isAbsolute, "workerPath must be absolute")
    .optional(),
});

type CursorSettings = z.infer<typeof SETTINGS>;

function cursorEnvironment(
  host: Readonly<Record<string, string>>,
  settings: CursorSettings
): Readonly<Record<string, string>> {
  if (!(settings.apiKey || settings.backendUrl || settings.apiEndpoint)) {
    return host;
  }
  const base = settings.apiKey
    ? withoutVariables(host, [
        "CURSOR_API_KEY",
        "CURSOR_AUTH_TOKEN",
        "GROK_BUILD_API_KEY",
      ])
    : host;
  return {
    ...base,
    ...(settings.apiKey
      ? { CURSOR_API_KEY: credential(host, settings.apiKey) }
      : {}),
    ...(settings.backendUrl ? { CURSOR_BACKEND_URL: settings.backendUrl } : {}),
    ...(settings.apiEndpoint
      ? { CURSOR_API_ENDPOINT: settings.apiEndpoint }
      : {}),
  };
}

function hasLocalCursorAuth(env: Readonly<Record<string, string>>): boolean {
  return (
    cursorApiKey(env) !== undefined ||
    existsSync(defaultCursorCredentialsPath(env))
  );
}

export const cursor = configurableProvider<CursorSettings>(
  {
    accountEnv: ["HOME", "CURSOR_*", "GROK_BUILD_*"],
    catalog: () => [],
    create: ({ defaults, env: host, id, models, settings }) => {
      const env = cursorEnvironment(host, settings);
      const explicitApiKey = settings.apiKey
        ? credential(host, settings.apiKey)
        : undefined;
      const explicitAuthToken = settings.authToken
        ? credential(host, settings.authToken)
        : undefined;
      const sdkInstalled = providerInstalled("@cursor/sdk");
      const workerCommand = cursorWorkerCommand(settings.workerPath);
      const textGenerator = createCatalogTextGenerator(
        createCursorTextGenerator({
          ...(explicitApiKey === undefined ? {} : { apiKey: explicitApiKey }),
          ...(settings.credentialsPath === undefined
            ? {}
            : { credentialsPath: settings.credentialsPath }),
          env,
          ...workerCommand,
        }),
        models,
        defaults?.text
      );
      const provider = Object.assign(
        cursorProvider({
          config: {
            ...(explicitApiKey === undefined ? {} : { apiKey: explicitApiKey }),
            available: sdkInstalled && models.length > 0,
            ...(settings.credentialsPath === undefined
              ? {}
              : { credentialsPath: settings.credentialsPath }),
            ...workerCommand,
          },
          env,
          id,
          models: [...models],
          ...(defaults ? { defaults } : {}),
        }),
        { textGenerator }
      );
      return {
        dialect: grokDialect,
        execution: {
          ...(explicitApiKey === undefined ? {} : { apiKey: explicitApiKey }),
          env,
          harness: "cursor",
          localDriver: createLocalCursorDriver({
            ...(explicitApiKey === undefined ? {} : { apiKey: explicitApiKey }),
            ...(settings.credentialsPath === undefined
              ? {}
              : { credentialsPath: settings.credentialsPath }),
            ...(settings.workerPath === undefined
              ? {}
              : { workerPath: settings.workerPath }),
          }),
          sandbox: createSandboxCursorDescriptor({
            ...(explicitApiKey === undefined ? {} : { apiKey: explicitApiKey }),
            ...(settings.credentialsPath === undefined
              ? {}
              : { credentialsPath: settings.credentialsPath }),
          }),
          sandboxDriver: createSandboxCursorDriver(),
        },
        provider,
        textGenerator,
        usage: cursorUsage({
          ...(settings.apiEndpoint === undefined
            ? {}
            : { apiEndpoint: settings.apiEndpoint }),
          ...(explicitApiKey === undefined ? {} : { apiKey: explicitApiKey }),
          ...(explicitAuthToken === undefined
            ? {}
            : { authToken: explicitAuthToken }),
          env,
          name: id,
        }),
      };
    },
    detect: ({ env }) =>
      providerInstalled("@cursor/sdk") && hasLocalCursorAuth(env) ? {} : null,
    diagnose: ({ env }) => {
      const missing: string[] = [];
      if (!providerInstalled("@cursor/sdk")) {
        missing.push("@cursor/sdk not installed");
      }
      if (!hasLocalCursorAuth(env)) {
        missing.push("CURSOR_API_KEY not set and no Grok Build login found");
      }
      return missing.length > 0 ? missing.join("; ") : undefined;
    },
    id: "cursor",
    label: "Grok Build",
    list: async ({ env: host, settings, signal }) => {
      if (!providerInstalled("@cursor/sdk")) {
        return [];
      }
      const env = cursorEnvironment(host, settings);
      const explicitApiKey = settings.apiKey
        ? credential(host, settings.apiKey)
        : undefined;
      if (explicitApiKey === undefined) {
        const resolved = await resolveCursorApiKey({
          ...(settings.credentialsPath === undefined
            ? {}
            : { credentialsPath: settings.credentialsPath }),
          env,
        });
        if (resolved === undefined) {
          return [];
        }
      }
      return await cursorModels({
        ...(explicitApiKey === undefined ? {} : { apiKey: explicitApiKey }),
        ...(settings.backendUrl === undefined
          ? {}
          : { backendUrl: settings.backendUrl }),
        ...(settings.credentialsPath === undefined
          ? {}
          : { credentialsPath: settings.credentialsPath }),
        env,
        signal,
      });
    },
    secrets: ["apiKey", "authToken"],
    settings: SETTINGS,
  },
  { [DEFAULT_PROVIDER]: { value: true } }
);

export function cursorProvider(options: CursorProviderOptions) {
  const config = options.config ?? {};
  return baseCursorProvider({
    ...options,
    config:
      config.executable === undefined
        ? { ...cursorWorkerCommand(), ...config }
        : config,
  });
}
