import { DEFAULT_SANDBOX_WORKING_DIRECTORY } from "@foundry/sandbox";
import { sandboxSpawn } from "~/host/sandbox/drivers";
import {
  SANDBOX_SECURITY_ENVIRONMENT,
  type SandboxDescriptor,
} from "~/lib/managers/cli-harnesses";
import type { SandboxDriver } from "~/lib/sandbox";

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
  ...SANDBOX_SECURITY_ENVIRONMENT,
] as const;

export interface CursorSandboxAuth {
  readonly apiKey: string;
  readonly backendUrl?: string;
  readonly kind: "apiKey";
}

export interface CursorSandboxDescriptorOptions {
  readonly apiKey?: string;
  readonly credentialsPath?: string;
  readonly prebakedExecutable?: string;
}

export function createSandboxCursorDescriptor(
  options: CursorSandboxDescriptorOptions = {}
): SandboxDescriptor<CursorSandboxAuth> {
  return {
    async authenticate(authOptions) {
      if (authOptions.oauthToken !== undefined) {
        throw new Error(
          "Sandbox oauthToken override is not supported for Grok Build."
        );
      }
      const explicitApiKey =
        authOptions.apiKey?.trim() || options.apiKey?.trim();
      if (explicitApiKey) {
        return { apiKey: explicitApiKey, kind: "apiKey" };
      }
      const { resolveBoundCursorBackendUrl, resolveCursorApiKey } =
        await import("@foundry/models/providers/cursor");
      const resolved = await resolveCursorApiKey({
        ...(options.credentialsPath === undefined
          ? {}
          : { credentialsPath: options.credentialsPath }),
        ...(authOptions.env === undefined ? {} : { env: authOptions.env }),
      });
      if (resolved === undefined) {
        throw new Error(
          "Grok Build sandbox sessions require CURSOR_API_KEY or a host Grok Build login."
        );
      }
      const backendUrl = resolveBoundCursorBackendUrl(
        resolved,
        authOptions.env
      );
      return {
        apiKey: resolved.apiKey,
        ...(backendUrl === undefined ? {} : { backendUrl }),
        kind: "apiKey",
      };
    },
    env: (state, auth) => ({
      ...(auth.backendUrl === undefined
        ? {}
        : { CURSOR_BACKEND_URL: auth.backendUrl }),
      CURSOR_STATE_DIR: `${state}/cursor`,
    }),
    prebakedExecutable:
      options.prebakedExecutable ?? CURSOR_PREBAKED_EXECUTABLE,
    provisioning: "prebaked",
    reservedEnvironment: CURSOR_RESERVED_ENVIRONMENT,
    stateDir: "cursor",
  };
}

export function createSandboxCursorDriver(): SandboxDriver<CursorSandboxAuth> {
  return async ({ auth, sandbox, settings }) => {
    const { createCursorDriver } = await import(
      "@foundry/models/drivers/cursor"
    );
    return createCursorDriver({
      agentId: settings.agentId,
      apiKey: auth.apiKey,
      cwd: DEFAULT_SANDBOX_WORKING_DIRECTORY,
      env: sandbox.environment,
      executable: sandbox.executable,
      inMicrosandbox: true,
      instructions: settings.instructions,
      modelId: settings.modelId,
      spawn: sandboxSpawn(settings, sandbox.environment),
      ...(sandbox.environment.CURSOR_STATE_DIR === undefined
        ? {}
        : { stateRoot: sandbox.environment.CURSOR_STATE_DIR }),
    });
  };
}
