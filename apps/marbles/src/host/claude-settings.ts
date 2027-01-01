import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

const ALLOWED_EXACT_ENV_KEYS = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "AWS_ACCESS_KEY_ID",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_DEFAULT_REGION",
  "AWS_REGION",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_VERTEX",
]);

function isAllowedSettingsEnvKey(key: string): boolean {
  return ALLOWED_EXACT_ENV_KEYS.has(key);
}

function defaultManagedSettingsPath(platform = process.platform): string {
  if (platform === "darwin") {
    return "/Library/Application Support/ClaudeCode/managed-settings.json";
  }
  if (platform === "win32") {
    return "C:\\Program Files\\ClaudeCode\\managed-settings.json";
  }
  return "/etc/claude-code/managed-settings.json";
}

function trustedUserSettingsPath(
  env: Readonly<Record<string, string | undefined>>
): string | undefined {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim();
  if (configDir) {
    return isAbsolute(configDir) ? join(configDir, "settings.json") : undefined;
  }
  const home = env.HOME?.trim();
  if (home && isAbsolute(home)) {
    return join(home, ".claude", "settings.json");
  }
  return undefined;
}

function trustedManagedSettingsPath(
  env: Readonly<Record<string, string | undefined>>,
  platform = process.platform
): string | undefined {
  const explicit = env.CLAUDE_CODE_MANAGED_SETTINGS_PATH?.trim();
  if (explicit) {
    return isAbsolute(explicit) ? explicit : undefined;
  }
  if (!(env.CLAUDE_CONFIG_DIR?.trim() || env.HOME?.trim())) {
    return undefined;
  }
  return defaultManagedSettingsPath(platform);
}

interface ParsedSettingsFile {
  readonly env: Readonly<Record<string, string>>;
}

async function readSettingsFile(
  path: string | undefined
): Promise<ParsedSettingsFile> {
  if (path === undefined) {
    return { env: {} };
  }
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch {
    return { env: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { env: {} };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { env: {} };
  }
  const record = parsed as Record<string, unknown>;
  const env: Record<string, string> = {};
  if (
    record.env !== null &&
    typeof record.env === "object" &&
    !Array.isArray(record.env)
  ) {
    for (const [key, value] of Object.entries(
      record.env as Record<string, unknown>
    )) {
      if (isAllowedSettingsEnvKey(key) && typeof value === "string") {
        const trimmed = value.trim();
        if (trimmed) {
          env[key] = trimmed;
        }
      }
    }
  }
  return { env };
}

export interface TrustedClaudeHostSettings {
  readonly env: Readonly<Record<string, string>>;
}

export async function loadTrustedClaudeHostSettings(
  env: Readonly<Record<string, string | undefined>> = {},
  platform = process.platform
): Promise<TrustedClaudeHostSettings> {
  const [user, managed] = await Promise.all([
    readSettingsFile(trustedUserSettingsPath(env)),
    readSettingsFile(trustedManagedSettingsPath(env, platform)),
  ]);
  return {
    env: {
      ...user.env,
      ...managed.env,
    },
  };
}
