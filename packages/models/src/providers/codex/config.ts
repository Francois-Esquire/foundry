import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify, TomlError, type TomlTable } from "smol-toml";

const ROUTE_SETTINGS = new Set([
  "name",
  "base_url",
  "wire_api",
  "env_key",
  "env_key_instructions",
  "env_http_headers",
  "requires_openai_auth",
  "supports_websockets",
  "request_max_retries",
  "stream_max_retries",
  "stream_idle_timeout_ms",
]);

type Environment = Readonly<Record<string, string | undefined>>;

function readConfig(env?: Environment): TomlTable {
  const home = env?.CODEX_HOME || (env?.HOME && join(env.HOME, ".codex"));
  if (!home) {
    return {};
  }
  let contents: string;
  try {
    contents = readFileSync(join(home, "config.toml"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
  try {
    return parse(contents);
  } catch (error) {
    // biome-ignore lint/style/useErrorCause: TOML errors can include credentials from the source line.
    throw new Error("Invalid TOML in the selected Codex home’s config.toml.", {
      cause:
        error instanceof TomlError
          ? `Line ${error.line}, column ${error.column}`
          : undefined,
    });
  }
}

function openaiEndpoint(config: TomlTable, env?: Environment) {
  const value = config.openai_base_url;
  const configured =
    typeof value === "string" ? value.trim() || undefined : value;
  return configured === undefined
    ? {
        baseURL: env?.OPENAI_BASE_URL?.trim() || undefined,
        baseURLSource: "OPENAI_BASE_URL",
      }
    : { baseURL: configured, baseURLSource: "openai_base_url" };
}

export function codexRoute(env: Environment) {
  const config = readConfig(env);
  return {
    ...openaiEndpoint(config, env),
    overridesOpenAI: Boolean(
      config.model_providers &&
        typeof config.model_providers === "object" &&
        Object.hasOwn(config.model_providers, "openai")
    ),
    provider: config.model_provider ?? "openai",
  };
}

export function privateConfig(source?: Environment) {
  const config = readConfig(source);
  const env: Record<string, string> = {};
  const selected: TomlTable = { cli_auth_credentials_store: "ephemeral" };
  for (const name of [
    "model",
    "model_provider",
    "model_reasoning_effort",
    "approval_policy",
    "sandbox_mode",
    "sandbox_workspace_write",
  ]) {
    if (config[name] !== undefined) {
      selected[name] = config[name];
    }
  }
  const providers = config.model_providers;
  const id = config.model_provider ?? "openai";
  const { baseURL } = openaiEndpoint(
    config,
    id === "openai" ? source : undefined
  );
  if (baseURL !== undefined) {
    selected.openai_base_url = baseURL;
  }
  if (
    typeof id === "string" &&
    providers &&
    typeof providers === "object" &&
    Object.hasOwn(providers, id)
  ) {
    const provider = (providers as TomlTable)[id];
    if (provider && typeof provider === "object") {
      selected.model_providers = { [id]: privateRoute(provider, source, env) };
    }
  }
  return { env, toml: stringify(selected) };
}

function privateRoute(
  provider: object,
  source: Environment | undefined,
  env: Record<string, string>
) {
  function childReference(reference: unknown) {
    if (reference !== "OPENAI_API_KEY" && reference !== "CODEX_API_KEY") {
      return reference;
    }
    const value = source?.[reference]?.trim();
    if (!value) {
      return;
    }
    const name = `FOUNDRY_CODEX_${randomUUID().replaceAll("-", "")}`;
    env[name] = value;
    return name;
  }
  const route = Object.entries(provider);
  if (route.some(([name]) => !ROUTE_SETTINGS.has(name))) {
    throw new Error(
      "The selected Codex model provider has settings that cannot be carried into an ephemeral API login."
    );
  }
  const copy = Object.fromEntries(route);
  if (copy.env_key) {
    const key = childReference(copy.env_key);
    if (key === undefined) {
      throw new Error(`The selected Codex route requires ${copy.env_key}.`);
    }
    copy.env_key = key;
  }
  if (copy.env_http_headers && typeof copy.env_http_headers === "object") {
    copy.env_http_headers = Object.fromEntries(
      Object.entries(copy.env_http_headers).flatMap(([name, ref]) => {
        const header = childReference(ref);
        return header === undefined ? [] : [[name, header]];
      })
    );
  }
  return copy;
}
