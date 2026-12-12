import { DEFAULT_SANDBOX_WORKING_DIRECTORY } from "@foundry/sandbox";
import { guestSpawn } from "~/host/guest/drivers";
import {
  type GuestDescriptor,
  TRANSPORT_TRUST_ENVIRONMENT,
} from "~/lib/managers/cli-harnesses";
import type { GuestDriver } from "~/lib/sandbox";

export const CURSOR_PREBAKED_EXECUTABLE =
  "/opt/foundry/bin/foundry-cursor-worker";

export const CURSOR_RESERVED_ENVIRONMENT = [
  "CURSOR_API_KEY",
  "CURSOR_AUTH_TOKEN",
  "CURSOR_API_ENDPOINT",
  "CURSOR_BACKEND_URL",
  "CURSOR_CONFIG_DIR",
  "CURSOR_DATA_DIR",
  "CURSOR_FORCED_SHELL_EGRESS",
  "CURSOR_RIPGREP_PATH",
  "CURSOR_SANDBOX_POLICY_DIR",
  "CURSOR_SDK_SANDBOX_BINARY",
  "CURSOR_TREE_SITTER_VENDOR_DIR",
  "CURSOR_WEBSITE_URL",
  "GROK_BUILD_API_KEY",
  "NODE_OPTIONS",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  ...TRANSPORT_TRUST_ENVIRONMENT,
] as const;

export interface CursorGuestAuth {
  readonly apiKey: string;
  readonly kind: "apiKey";
}

export interface CursorGuestDescriptorOptions {
  readonly apiKey?: string;
  readonly credentialsPath?: string;
  readonly prebakedExecutable?: string;
}

export function createCursorGuestDescriptor(
  options: CursorGuestDescriptorOptions = {}
): GuestDescriptor<CursorGuestAuth> {
  return {
    async authenticate(authOptions) {
      if (authOptions.oauthToken !== undefined) {
        throw new Error(
          "Sandbox oauthToken override is not supported for Grok Build."
        );
      }
      const { resolveCursorApiKey } = await import(
        "@foundry/models/providers/cursor"
      );
      const apiKey =
        authOptions.apiKey?.trim() ||
        options.apiKey?.trim() ||
        (
          await resolveCursorApiKey({
            ...(options.credentialsPath === undefined
              ? {}
              : { credentialsPath: options.credentialsPath }),
            ...(authOptions.env === undefined ? {} : { env: authOptions.env }),
          })
        )?.apiKey;
      if (!apiKey) {
        throw new Error(
          "Grok Build sandbox sessions require CURSOR_API_KEY or a host Grok Build login."
        );
      }
      return { apiKey, kind: "apiKey" };
    },
    env: (state) => ({
      CURSOR_STATE_DIR: `${state}/cursor`,
    }),
    prebakedExecutable:
      options.prebakedExecutable ?? CURSOR_PREBAKED_EXECUTABLE,
    provisioning: "prebaked",
    reservedEnvironment: CURSOR_RESERVED_ENVIRONMENT,
    stateDir: "cursor",
  };
}

export function createCursorGuestDriver(): GuestDriver<CursorGuestAuth> {
  return async ({ auth, guest, settings }) => {
    const { createCursorDriver } = await import(
      "@foundry/models/drivers/cursor"
    );
    return createCursorDriver({
      agentId: settings.agentId,
      apiKey: auth.apiKey,
      cwd: DEFAULT_SANDBOX_WORKING_DIRECTORY,
      env: guest.environment,
      executable: guest.executable,
      inMicrosandbox: true,
      instructions: settings.instructions,
      modelId: settings.modelId,
      spawn: guestSpawn(settings, guest.environment),
      ...(guest.environment.CURSOR_STATE_DIR === undefined
        ? {}
        : { stateRoot: guest.environment.CURSOR_STATE_DIR }),
    });
  };
}
