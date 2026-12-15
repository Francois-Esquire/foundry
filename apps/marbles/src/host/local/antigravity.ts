import type { TextGenerator } from "@foundry/models";
import {
  type AntigravityAuthMethod,
  buildAntigravityEnvironment,
  isAntigravityOAuthMethod,
} from "@foundry/models/drivers/antigravity";
import { resolveAntigravityGeminiHome } from "@foundry/models/providers/antigravity";
import { isolatedAccountDir, localSpawn } from "~/host/local/drivers";
import type { LocalDriver } from "~/lib/providers/plugins";
import { credential } from "~/providers/credential";

export interface LocalAntigravitySettings {
  readonly apiKey?: string;
  readonly auth?: AntigravityAuthMethod;
  readonly binPath?: string;
  readonly geminiHome?: string;
  readonly thoughtLevel?: string;
}

export interface ResolvedLocalAntigravityAccount {
  readonly apiKey?: string;
  readonly authMethod: AntigravityAuthMethod;
  readonly env: Readonly<Record<string, string>>;
  readonly explicitGeminiHome?: string;
  readonly usageConfigDir?: string;
}

export interface PreparedLocalAntigravityLaunch {
  readonly authMethod: AntigravityAuthMethod;
  readonly env: Readonly<Record<string, string>>;
  readonly geminiHome: string;
}

export interface LocalAntigravityDriverOptions {
  readonly authMethod?: AntigravityAuthMethod;
  readonly binPath: string | null;
  readonly geminiHome?: string;
  readonly thoughtLevel?: string;
}

export interface LocalAntigravityTextGeneratorOptions {
  readonly apiKey?: string;
  readonly authMethod: AntigravityAuthMethod;
  readonly binPath: string | null;
  readonly env: Readonly<Record<string, string>>;
  readonly explicitGeminiHome?: string;
  readonly thoughtLevel?: string;
}

function envValue(
  env: Readonly<Record<string, string | undefined>>,
  key: string
): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function resolveAuthMethod(
  configured: AntigravityAuthMethod | undefined,
  explicitApiKeyRef: string | undefined,
  env: Readonly<Record<string, string | undefined>>
): AntigravityAuthMethod {
  if (configured !== undefined) {
    return configured;
  }
  if (explicitApiKeyRef !== undefined) {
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

function scopedApiKey(
  authMethod: AntigravityAuthMethod,
  env: Readonly<Record<string, string | undefined>>
): string | undefined {
  if (authMethod === "gemini-api-key") {
    return envValue(env, "GEMINI_API_KEY");
  }
  if (authMethod === "agent-platform") {
    return envValue(env, "GOOGLE_API_KEY");
  }
  return undefined;
}

function quoteBrowserArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function headlessBrowserCommand(): string {
  const separator = process.platform === "win32" ? ";" : ":";
  const executable =
    process.platform === "win32"
      ? process.execPath.replaceAll("\\", "/")
      : process.execPath;
  const command = [executable, "-e", "process.exit(0)", "--", "%s"]
    .map(quoteBrowserArgument)
    .join(" ");
  if (
    command.includes(separator) ||
    executable.includes("\r") ||
    executable.includes("\n") ||
    executable.includes("\0") ||
    executable.includes("%s")
  ) {
    return process.platform === "win32" ? "cmd /c exit 0" : "/usr/bin/true";
  }
  return command;
}

export function resolveLocalAntigravityAccount(
  host: Readonly<Record<string, string>>,
  settings: LocalAntigravitySettings
): ResolvedLocalAntigravityAccount {
  const authMethod = resolveAuthMethod(settings.auth, settings.apiKey, host);
  const apiKey =
    settings.apiKey === undefined
      ? scopedApiKey(authMethod, host)
      : credential(host, settings.apiKey);
  const env = buildAntigravityEnvironment(host, {
    ...(apiKey === undefined ? {} : { apiKey }),
    authMethodId: authMethod,
    ...(settings.geminiHome === undefined
      ? {}
      : { geminiHome: settings.geminiHome }),
  });
  const usageConfigDir = settings.geminiHome ?? envValue(env, "GEMINI_HOME");
  return {
    ...(apiKey === undefined ? {} : { apiKey }),
    authMethod,
    env,
    ...(settings.geminiHome === undefined
      ? {}
      : { explicitGeminiHome: settings.geminiHome }),
    ...(usageConfigDir === undefined ? {} : { usageConfigDir }),
  };
}

export function prepareLocalAntigravityLaunch(options: {
  readonly apiKey?: string;
  readonly authMethod: AntigravityAuthMethod;
  readonly env: Readonly<Record<string, string>>;
  readonly explicitGeminiHome?: string;
  readonly headless?: boolean;
}): PreparedLocalAntigravityLaunch {
  const apiKey =
    options.apiKey ?? scopedApiKey(options.authMethod, options.env);
  const geminiHome =
    options.explicitGeminiHome ??
    (!isAntigravityOAuthMethod(options.authMethod) && apiKey !== undefined
      ? isolatedAccountDir(
          "antigravity",
          `${options.authMethod}:${apiKey}`,
          options.env
        )
      : resolveAntigravityGeminiHome(undefined, options.env));
  const launchEnv = buildAntigravityEnvironment(options.env, {
    ...(apiKey === undefined ? {} : { apiKey }),
    authMethodId: options.authMethod,
    geminiHome,
  });
  if (options.headless) {
    launchEnv.BROWSER = headlessBrowserCommand();
    launchEnv.PYTHONUNBUFFERED = "1";
    if ("electron" in process.versions) {
      launchEnv.ELECTRON_RUN_AS_NODE = "1";
    }
  }
  return {
    authMethod: options.authMethod,
    env: launchEnv,
    geminiHome,
  };
}

export function createLocalAntigravityTextGenerator(
  options: LocalAntigravityTextGeneratorOptions
): TextGenerator {
  const openGenerator = async () => {
    const { createAntigravityTextGenerator } = await import(
      "@foundry/models/providers/antigravity"
    );
    const launch = prepareLocalAntigravityLaunch({
      ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
      authMethod: options.authMethod,
      env: options.env,
      ...(options.explicitGeminiHome === undefined
        ? {}
        : { explicitGeminiHome: options.explicitGeminiHome }),
      headless: true,
    });
    return createAntigravityTextGenerator({
      authMethodId: launch.authMethod,
      ...(options.binPath === null ? {} : { binPath: options.binPath }),
      env: launch.env,
      geminiHome: launch.geminiHome,
      ...(options.thoughtLevel === undefined
        ? {}
        : { thoughtLevel: options.thoughtLevel }),
    });
  };
  return {
    generate: async (request) => (await openGenerator()).generate(request),
    generateObject: async (request) =>
      (await openGenerator()).generateObject(request),
  };
}

export function createLocalAntigravityDriver(
  options: LocalAntigravityDriverOptions
): LocalDriver {
  return async (input) => {
    const { createAntigravityDriver } = await import(
      "@foundry/models/providers/antigravity"
    );
    const authMethod = resolveAuthMethod(
      options.authMethod,
      undefined,
      input.env
    );
    const launch = prepareLocalAntigravityLaunch({
      authMethod,
      env: input.env,
      ...(options.geminiHome === undefined
        ? {}
        : { explicitGeminiHome: options.geminiHome }),
    });
    return createAntigravityDriver({
      agentId: input.agentId,
      authMethodId: launch.authMethod,
      binPath: options.binPath ?? "agy",
      cwd: input.cwd,
      env: launch.env,
      geminiHome: launch.geminiHome,
      ...(input.explicitSkills ? { includeDefaultCustomizations: false } : {}),
      instructions: input.instructions,
      mcpTransport: "http",
      modelId: input.modelId,
      spawn: localSpawn(launch.env),
      ...(options.thoughtLevel === undefined
        ? {}
        : { thoughtLevel: options.thoughtLevel }),
    });
  };
}
