import {
  buildHermesNeutralizationDotenv,
  HERMES_STRIPPED_ACCOUNT_ENV_KEYS,
  HERMES_UPSTREAM_ENV_KEY_LIST,
  HERMES_UPSTREAM_ENV_KEYS,
  type HermesUpstreamEnvKey,
  type HermesUpstreamProvider,
} from "@foundry/models/providers/hermes";
import { DEFAULT_SANDBOX_WORKING_DIRECTORY } from "@foundry/sandbox";
import { guestSpawn } from "~/host/guest/drivers";
import {
  GUEST_SECURITY_ENVIRONMENT,
  type GuestAuthOptions,
  type GuestDescriptor,
  TRUSTED_PREPARE_ENVIRONMENT,
} from "~/lib/managers/cli-harnesses";
import type { GuestDriver } from "~/lib/sandbox";

export const HERMES_PREBAKED_EXECUTABLE = "/opt/foundry/bin/hermes-acp";

export const HERMES_RESERVED_ENVIRONMENT: readonly string[] = [
  ...new Set([
    ...HERMES_STRIPPED_ACCOUNT_ENV_KEYS,
    ...GUEST_SECURITY_ENVIRONMENT,
  ]),
];

const MISSING_KEY_ERROR =
  "Hermes sandbox sessions require an explicit API key (OPENROUTER_API_KEY or configured upstream provider key); host HERMES_HOME and .env files are not mounted or forwarded.";

export interface HermesGuestAuth {
  readonly apiKey: string;
  readonly envKey: HermesUpstreamEnvKey;
  readonly kind: "apiKey";
}

export interface HermesGuestDescriptorOptions {
  readonly envKey?: HermesUpstreamEnvKey;
  readonly refuseAmbientEnv?: boolean;
  readonly upstreamProvider?: HermesUpstreamProvider;
}

function preferredEnvKey(
  options: HermesGuestDescriptorOptions
): HermesUpstreamEnvKey | undefined {
  if (options.envKey !== undefined) {
    return options.envKey;
  }
  return options.upstreamProvider === undefined
    ? undefined
    : HERMES_UPSTREAM_ENV_KEYS[options.upstreamProvider];
}

function authenticateHermesGuest(
  descriptorOptions: HermesGuestDescriptorOptions,
  authOptions: GuestAuthOptions
): HermesGuestAuth {
  if (authOptions.oauthToken !== undefined) {
    throw new Error(
      "Hermes sandbox sessions do not support oauthToken; supply an explicit API key."
    );
  }
  const configuredKey = preferredEnvKey(descriptorOptions);
  if (authOptions.apiKey !== undefined) {
    const trimmed = authOptions.apiKey.trim();
    if (trimmed.length === 0) {
      throw new Error(MISSING_KEY_ERROR);
    }
    return {
      apiKey: trimmed,
      envKey: configuredKey ?? "OPENROUTER_API_KEY",
      kind: "apiKey",
    };
  }
  if (descriptorOptions.refuseAmbientEnv) {
    throw new Error(MISSING_KEY_ERROR);
  }
  const env = authOptions.env ?? {};
  const candidates: readonly HermesUpstreamEnvKey[] =
    configuredKey === undefined
      ? HERMES_UPSTREAM_ENV_KEY_LIST
      : [configuredKey];
  for (const keyName of candidates) {
    const value = env[keyName]?.trim();
    if (value) {
      return { apiKey: value, envKey: keyName, kind: "apiKey" };
    }
  }
  throw new Error(MISSING_KEY_ERROR);
}

export function createHermesGuestDescriptor(
  options: HermesGuestDescriptorOptions = {}
): GuestDescriptor<HermesGuestAuth> {
  return {
    authenticate: async (authOptions) =>
      authenticateHermesGuest(options, authOptions),
    env: (state, auth) => ({
      [auth.envKey]: auth.apiKey,
      HERMES_ACCEPT_HOOKS: "0",
      HERMES_HOME: `${state}/hermes`,
    }),
    prebakedExecutable: HERMES_PREBAKED_EXECUTABLE,
    async prepare({ auth, container, signal, state }) {
      const envPath = `${state}/hermes/.env`;
      await container.files.copyIn({
        [envPath]: new TextEncoder().encode(
          buildHermesNeutralizationDotenv(auth.envKey)
        ),
      });
      const chmodResult = await container.commands.exec(
        ["chmod", "600", envPath],
        { environment: TRUSTED_PREPARE_ENVIRONMENT, signal }
      );
      if (chmodResult.exitCode !== 0) {
        throw new Error(
          `Failed to secure guest Hermes .env file (exit ${chmodResult.exitCode}).`
        );
      }
    },
    provisioning: "prebaked",
    reservedEnvironment: HERMES_RESERVED_ENVIRONMENT,
    stateDir: "hermes",
  };
}

export function createHermesGuestDriver(options?: {
  readonly upstreamProvider?: HermesUpstreamProvider;
}): GuestDriver<HermesGuestAuth> {
  return async ({ guest, settings }) => {
    const { createHermesDriver } = await import(
      "@foundry/models/providers/hermes"
    );
    return createHermesDriver({
      agentId: settings.agentId,
      binPath: guest.executable,
      cwd: DEFAULT_SANDBOX_WORKING_DIRECTORY,
      env: guest.environment,
      instructions: settings.instructions,
      mcpTransport: "acp",
      modelId: settings.modelId,
      spawn: guestSpawn(settings, guest.environment),
      ...(options?.upstreamProvider === undefined
        ? {}
        : { upstreamProvider: options.upstreamProvider }),
    });
  };
}
