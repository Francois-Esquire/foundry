import type { AntigravityAuthMethod } from "@foundry/models/drivers/antigravity";
import { DEFAULT_SANDBOX_WORKING_DIRECTORY } from "@foundry/sandbox";
import { sandboxSpawn } from "~/host/sandbox/drivers";
import {
  SANDBOX_SECURITY_ENVIRONMENT,
  type SandboxAuthOptions,
  type SandboxDescriptor,
} from "~/lib/managers/cli-harnesses";
import type { SandboxDriver } from "~/lib/sandbox";

export interface AntigravitySandboxAuth {
  readonly apiKey: string;
  readonly authMethodId: "gemini-api-key" | "agent-platform";
  readonly kind: "apiKey";
}

export interface AntigravitySandboxDescriptorOptions {
  readonly authMethod?: AntigravityAuthMethod;
}

export const ANTIGRAVITY_RESERVED_ENVIRONMENT = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "GEMINI_HOME",
  "AGY_ACP_CCPA_PROJECT",
  ...SANDBOX_SECURITY_ENVIRONMENT,
] as const;

const SANDBOX_OAUTH_REFUSED_MESSAGE =
  "Antigravity sandbox sessions refuse host OAuth / Keychain forwarding and require an explicit GEMINI_API_KEY or GOOGLE_API_KEY.";

export function authenticateSandboxAntigravity(
  options: SandboxAuthOptions,
  configuredAuthMethod?: AntigravityAuthMethod
): Promise<AntigravitySandboxAuth> {
  if (
    options.oauthToken !== undefined ||
    configuredAuthMethod === "oauth-personal" ||
    configuredAuthMethod === "oauth-business"
  ) {
    return Promise.reject(new Error(SANDBOX_OAUTH_REFUSED_MESSAGE));
  }
  if (options.apiKey !== undefined) {
    const explicitKey = options.apiKey.trim();
    if (!explicitKey) {
      return Promise.reject(new Error(SANDBOX_OAUTH_REFUSED_MESSAGE));
    }
    return Promise.resolve({
      apiKey: explicitKey,
      authMethodId:
        configuredAuthMethod === "agent-platform"
          ? "agent-platform"
          : "gemini-api-key",
      kind: "apiKey",
    });
  }
  const geminiKey = options.env?.GEMINI_API_KEY?.trim();
  const googleKey = options.env?.GOOGLE_API_KEY?.trim();
  if (configuredAuthMethod === "agent-platform") {
    if (!googleKey) {
      return Promise.reject(new Error(SANDBOX_OAUTH_REFUSED_MESSAGE));
    }
    return Promise.resolve({
      apiKey: googleKey,
      authMethodId: "agent-platform",
      kind: "apiKey",
    });
  }
  if (configuredAuthMethod === "gemini-api-key") {
    if (!geminiKey) {
      return Promise.reject(new Error(SANDBOX_OAUTH_REFUSED_MESSAGE));
    }
    return Promise.resolve({
      apiKey: geminiKey,
      authMethodId: "gemini-api-key",
      kind: "apiKey",
    });
  }
  if (geminiKey) {
    return Promise.resolve({
      apiKey: geminiKey,
      authMethodId: "gemini-api-key",
      kind: "apiKey",
    });
  }
  if (googleKey) {
    return Promise.resolve({
      apiKey: googleKey,
      authMethodId: "agent-platform",
      kind: "apiKey",
    });
  }
  return Promise.reject(new Error(SANDBOX_OAUTH_REFUSED_MESSAGE));
}

export function createSandboxAntigravityDescriptor(
  options?: AntigravitySandboxDescriptorOptions
): SandboxDescriptor<AntigravitySandboxAuth> {
  return {
    authenticate: (authOptions) =>
      authenticateSandboxAntigravity(authOptions, options?.authMethod),
    env: (state, auth) => ({
      AGY_ACP_FORCE_FILE_STORAGE: "1",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      GEMINI_HOME: `${state}/gemini`,
      ...(auth.authMethodId === "agent-platform"
        ? { GOOGLE_API_KEY: auth.apiKey }
        : { GEMINI_API_KEY: auth.apiKey }),
    }),
    prebakedExecutable: "/opt/foundry/bin/agy",
    provisioning: "prebaked",
    reservedEnvironment: ANTIGRAVITY_RESERVED_ENVIRONMENT,
    stateDir: "gemini",
  };
}

export function createSandboxAntigravityDriver(options?: {
  readonly thoughtLevel?: string;
}): SandboxDriver<AntigravitySandboxAuth> {
  return async ({ auth, sandbox, settings }) => {
    const { createAntigravityDriver } = await import(
      "@foundry/models/providers/antigravity"
    );
    const geminiHome = sandbox.environment.GEMINI_HOME;
    return createAntigravityDriver({
      agentId: settings.agentId,
      authMethodId: auth.authMethodId,
      binPath: sandbox.executable,
      cwd: DEFAULT_SANDBOX_WORKING_DIRECTORY,
      env: sandbox.environment,
      ...(geminiHome === undefined ? {} : { geminiHome }),
      ...(settings.explicitSkills
        ? { includeDefaultCustomizations: false }
        : {}),
      instructions: settings.instructions,
      mcpTransport: "acp",
      modelId: settings.modelId,
      spawn: sandboxSpawn(settings, sandbox.environment),
      ...(options?.thoughtLevel === undefined
        ? {}
        : { thoughtLevel: options.thoughtLevel }),
    });
  };
}
