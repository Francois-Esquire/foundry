import {
  type AntigravityAuthMethod,
  buildAntigravityEnvironment,
  isAntigravityOAuthMethod,
} from "@foundry/models/drivers/antigravity";
import { isolatedAccountDir, localSpawn } from "~/host/local/drivers";
import type { LocalDriver } from "~/lib/providers/plugins";

export interface LocalAntigravityDriverOptions {
  readonly authMethod?: AntigravityAuthMethod;
  readonly binPath: string | null;
  readonly geminiHome?: string;
  readonly thoughtLevel?: string;
}

function resolveLocalAuthMethod(
  configured: AntigravityAuthMethod | undefined,
  env: Readonly<Record<string, string | undefined>>
): AntigravityAuthMethod {
  if (configured !== undefined) {
    return configured;
  }
  if (env.GEMINI_API_KEY?.trim()) {
    return "gemini-api-key";
  }
  if (env.GOOGLE_API_KEY?.trim()) {
    return "agent-platform";
  }
  return "oauth-personal";
}

function scopedApiKey(
  authMethod: AntigravityAuthMethod,
  env: Readonly<Record<string, string | undefined>>
): string | undefined {
  if (authMethod === "gemini-api-key") {
    return env.GEMINI_API_KEY?.trim() || undefined;
  }
  if (authMethod === "agent-platform") {
    return env.GOOGLE_API_KEY?.trim() || undefined;
  }
  return undefined;
}

export function createLocalAntigravityDriver(
  options: LocalAntigravityDriverOptions
): LocalDriver {
  return async (input) => {
    const { createAntigravityDriver, resolveAntigravityGeminiHome } =
      await import("@foundry/models/providers/antigravity");
    const authMethod = resolveLocalAuthMethod(options.authMethod, input.env);
    const apiKey = scopedApiKey(authMethod, input.env);
    const geminiHome =
      !isAntigravityOAuthMethod(authMethod) && apiKey !== undefined
        ? isolatedAccountDir(
            "antigravity",
            `${authMethod}:${apiKey}`,
            input.env
          )
        : resolveAntigravityGeminiHome(options.geminiHome, input.env);
    const agyEnv = buildAntigravityEnvironment(input.env, {
      ...(apiKey === undefined ? {} : { apiKey }),
      authMethodId: authMethod,
      geminiHome,
    });
    return createAntigravityDriver({
      agentId: input.agentId,
      authMethodId: authMethod,
      binPath: options.binPath ?? "agy",
      cwd: input.cwd,
      env: agyEnv,
      geminiHome,
      instructions: input.instructions,
      mcpTransport: "http",
      modelId: input.modelId,
      spawn: localSpawn(agyEnv),
      ...(options.thoughtLevel === undefined
        ? {}
        : { thoughtLevel: options.thoughtLevel }),
    });
  };
}
