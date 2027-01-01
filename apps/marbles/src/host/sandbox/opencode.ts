import {
  buildOpencodeEnvironment,
  OPENCODE_STRIPPED_ACCOUNT_ENV_KEYS,
  OPENCODE_UPSTREAM_ENV_KEY_LIST,
  OPENCODE_UPSTREAM_ENV_KEYS,
  type OpencodeUpstreamEnvKey,
  type OpencodeUpstreamProvider,
  withOpencodePermissionConfig,
} from "@foundry/models/providers/opencode";
import { DEFAULT_SANDBOX_WORKING_DIRECTORY } from "@foundry/sandbox";
import { sandboxSpawn } from "~/host/sandbox/drivers";
import {
  SANDBOX_SECURITY_ENVIRONMENT,
  type SandboxAuthOptions,
  type SandboxDescriptor,
  TRUSTED_PREPARE_ENVIRONMENT,
} from "~/lib/managers/cli-harnesses";
import type { SandboxDriver } from "~/lib/sandbox";

export const OPENCODE_PREBAKED_EXECUTABLE = "/opt/foundry/bin/opencode";

const OPENCODE_RESERVED_ENVIRONMENT: readonly string[] = [
  ...new Set([
    ...OPENCODE_STRIPPED_ACCOUNT_ENV_KEYS,
    ...SANDBOX_SECURITY_ENVIRONMENT,
  ]),
];

const MISSING_KEY_ERROR =
  "OpenCode sandbox sessions require an explicit API key (OPENCODE_API_KEY or configured upstream provider key); host auth.json and config files are not mounted or forwarded.";

export interface OpencodeSandboxAuth {
  readonly apiKey: string;
  readonly envKey: OpencodeUpstreamEnvKey;
  readonly kind: "apiKey";
}

export interface OpencodeSandboxDescriptorOptions {
  readonly envKey?: OpencodeUpstreamEnvKey;
  readonly refuseAmbientEnv?: boolean;
  readonly upstreamProvider?: OpencodeUpstreamProvider;
}

function preferredEnvKey(
  options: OpencodeSandboxDescriptorOptions
): OpencodeUpstreamEnvKey | undefined {
  if (options.envKey !== undefined) {
    return options.envKey;
  }
  return options.upstreamProvider === undefined
    ? undefined
    : OPENCODE_UPSTREAM_ENV_KEYS[options.upstreamProvider];
}

function authenticateSandboxOpencode(
  descriptorOptions: OpencodeSandboxDescriptorOptions,
  authOptions: SandboxAuthOptions
): OpencodeSandboxAuth {
  if (authOptions.oauthToken !== undefined) {
    throw new Error(
      "OpenCode sandbox sessions do not support oauthToken; supply an explicit API key."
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
      envKey: configuredKey ?? "OPENCODE_API_KEY",
      kind: "apiKey",
    };
  }
  if (descriptorOptions.refuseAmbientEnv) {
    throw new Error(MISSING_KEY_ERROR);
  }
  const env = authOptions.env ?? {};
  const candidates: readonly OpencodeUpstreamEnvKey[] =
    configuredKey === undefined
      ? OPENCODE_UPSTREAM_ENV_KEY_LIST
      : [configuredKey];
  for (const keyName of candidates) {
    const value = env[keyName]?.trim();
    if (value) {
      return { apiKey: value, envKey: keyName, kind: "apiKey" };
    }
  }
  throw new Error(MISSING_KEY_ERROR);
}

export function createSandboxOpencodeDescriptor(
  options: OpencodeSandboxDescriptorOptions = {}
): SandboxDescriptor<OpencodeSandboxAuth> {
  return {
    authenticate: async (authOptions) =>
      authenticateSandboxOpencode(options, authOptions),
    env: (state, auth) =>
      withOpencodePermissionConfig(
        buildOpencodeEnvironment(
          { [auth.envKey]: auth.apiKey },
          {
            cacheDir: `${state}/opencode/cache`,
            configDir: `${state}/opencode/config`,
            dataDir: `${state}/opencode/data`,
            disableProjectConfig: true,
            stateDir: `${state}/opencode/state`,
          }
        )
      ),
    prebakedExecutable: OPENCODE_PREBAKED_EXECUTABLE,
    async prepare({ container, signal, state }) {
      const root = `${state}/opencode`;
      const result = await container.commands.exec(
        [
          "mkdir",
          "-p",
          "-m",
          "700",
          `${root}/data`,
          `${root}/config`,
          `${root}/cache`,
          `${root}/state`,
        ],
        { environment: TRUSTED_PREPARE_ENVIRONMENT, signal }
      );
      if (result.exitCode !== 0) {
        throw new Error(
          `Failed to prepare sandbox OpenCode state directories (exit ${result.exitCode}).`
        );
      }
    },
    provisioning: "prebaked",
    reservedEnvironment: OPENCODE_RESERVED_ENVIRONMENT,
    stateDir: "opencode",
  };
}

export function createSandboxOpencodeDriver(options?: {
  readonly agent?: string;
  readonly upstreamProvider?: OpencodeUpstreamProvider;
}): SandboxDriver<OpencodeSandboxAuth> {
  return async ({ sandbox, settings }) => {
    const { createOpencodeDriver } = await import(
      "@foundry/models/providers/opencode"
    );
    const environment = withOpencodePermissionConfig(sandbox.environment);
    return createOpencodeDriver({
      ...(options?.agent === undefined ? {} : { agent: options.agent }),
      agentId: settings.agentId,
      binPath: sandbox.executable,
      cwd: DEFAULT_SANDBOX_WORKING_DIRECTORY,
      env: environment,
      instructions: settings.instructions,
      mcpTransport: "acp",
      modelId: settings.modelId,
      spawn: sandboxSpawn(settings, environment),
      ...(options?.upstreamProvider === undefined
        ? {}
        : { upstreamProvider: options.upstreamProvider }),
    });
  };
}
