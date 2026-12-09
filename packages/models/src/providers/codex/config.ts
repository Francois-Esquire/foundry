import { existsSync, readFileSync } from "node:fs";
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

export function privateConfig(sourceHome?: string) {
  let config: TomlTable = {};
  const file = sourceHome && join(sourceHome, "config.toml");
  if (file && existsSync(file)) {
    const contents = readFileSync(file, "utf8");
    try {
      config = parse(contents);
    } catch (error) {
      // biome-ignore lint/style/useErrorCause: TOML errors contain the source line, which can include credentials.
      throw new Error(
        "Invalid TOML in the selected Codex home’s config.toml.",
        {
          cause:
            error instanceof TomlError
              ? `Line ${error.line}, column ${error.column}`
              : undefined,
        }
      );
    }
  }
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
  const id = config.model_provider;
  if (
    typeof id === "string" &&
    providers &&
    typeof providers === "object" &&
    Object.hasOwn(providers, id)
  ) {
    const provider = (providers as TomlTable)[id];
    if (provider && typeof provider === "object") {
      const route = Object.entries(provider);
      if (route.some(([name]) => !ROUTE_SETTINGS.has(name))) {
        throw new Error(
          "The selected Codex model provider has settings that cannot be carried into an ephemeral API login."
        );
      }
      selected.model_providers = { [id]: Object.fromEntries(route) };
    }
  }
  return stringify(selected);
}
