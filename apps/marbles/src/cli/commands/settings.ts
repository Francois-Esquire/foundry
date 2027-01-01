import { z } from "zod";
import { defineCommand } from "~/cli/command";
import { UsageError } from "~/cli/errors";
import {
  isUsageAccessAllowed,
  isUsageAccessEnabled,
  loadSettings,
  saveSettings,
} from "~/cli/settings";
import { BUILTIN_PROVIDER_EXPORTS } from "~/lib/providers/builtins";
import { ENV_NAME } from "~/lib/providers/store";
import { isTheme, THEME_NAMES, type ThemeName } from "~/model/settings";
import { settingsPath } from "~/paths";

const SETTING_KEYS = ["theme", "usageAccess"] as const;
type SettingKey = (typeof SETTING_KEYS)[number];

type SettingsArgs =
  | { readonly action: "show" | "themes" }
  | {
      readonly action: "provider";
      readonly plugin: string;
      readonly replaceSettings: boolean;
      readonly id: string;
      readonly settings?: Record<string, unknown>;
      readonly default?: boolean;
    }
  | { readonly action: "get"; readonly key: SettingKey }
  | {
      readonly action: "set";
      readonly key: "theme";
      readonly value: ThemeName;
    }
  | {
      readonly action: "set";
      readonly key: "usageAccess";
      readonly value: boolean;
    };

function parseBooleanSetting(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "on") {
    return true;
  }
  if (normalized === "false" || normalized === "off") {
    return false;
  }
  return undefined;
}

function isSettingKey(value: string): value is SettingKey {
  return (SETTING_KEYS as readonly string[]).includes(value);
}

function checkedKey(action: string, key: string | undefined): SettingKey {
  if (key === undefined) {
    throw new UsageError(
      `settings ${action} takes a key (${SETTING_KEYS.join(", ")})`
    );
  }
  if (!isSettingKey(key)) {
    throw new UsageError(
      `unknown setting "${key}"; valid keys: ${SETTING_KEYS.join(", ")}`
    );
  }
  return key;
}

function providerSettings(
  plugin: string,
  rest: readonly string[]
): SettingsArgs {
  if (rest.includes("--default") && rest.includes("--no-default")) {
    throw new UsageError("Choose one default flag.");
  }
  const names = rest.filter(
    (word) => word !== "--default" && word !== "--no-default"
  );
  const [id, input] = names;
  if (!id || names.length > 2) {
    throw new UsageError(
      "settings <plugin> takes an instance id, optional provider settings, and --default"
    );
  }
  let settings: Record<string, unknown> | undefined;
  if (input?.startsWith("{")) {
    try {
      settings = z.record(z.string(), z.unknown()).parse(JSON.parse(input));
    } catch (cause) {
      throw new UsageError("provider settings must be a JSON object", {
        cause,
      });
    }
  } else if (input !== undefined) {
    if (!ENV_NAME.test(input)) {
      throw new UsageError(
        "the API key setting must name an environment variable"
      );
    }
    settings = { apiKey: input };
  }
  return {
    action: "provider",
    id,
    plugin,
    replaceSettings: input?.startsWith("{") ?? false,
    ...(settings === undefined ? {} : { settings }),
    ...(rest.includes("--default") || rest.includes("--no-default")
      ? { default: rest.includes("--default") }
      : {}),
  };
}

function parseSetArgs(rest: readonly string[]): SettingsArgs {
  const [rawKey, value, ...extra] = rest;
  const key = checkedKey("set", rawKey);
  if (value === undefined || extra.length > 0) {
    throw new UsageError(`settings set ${key} takes one value`);
  }
  if (key === "usageAccess") {
    const parsed = parseBooleanSetting(value);
    if (parsed === undefined) {
      throw new UsageError(
        `invalid usageAccess "${value}"; expected true or false`
      );
    }
    return { action: "set", key, value: parsed };
  }
  if (!isTheme(value)) {
    throw new UsageError(
      `unknown theme "${value}"; marbles settings themes lists them`
    );
  }
  return { action: "set", key, value };
}

export const settingsCommand = defineCommand({
  flags: { switches: new Set(["--default", "--no-default"]) },
  group: "system",
  name: "settings",
  needs: "none",
  parse(positionals: readonly string[]): SettingsArgs {
    const [action, ...rest] = positionals;
    if (action === undefined || action === "list") {
      if (rest.length > 0) {
        throw new UsageError("settings takes no extra arguments");
      }
      return { action: "show" };
    }
    if (action === "themes") {
      if (rest.length > 0) {
        throw new UsageError("settings themes takes no arguments");
      }
      return { action: "themes" };
    }
    if (action === "get") {
      const [key, ...extra] = rest;
      if (extra.length > 0) {
        throw new UsageError("settings get takes one key");
      }
      return { action: "get", key: checkedKey("get", key) };
    }
    if (action === "set") {
      return parseSetArgs(rest);
    }
    if (action === "provider" && rest[0]) {
      return providerSettings(rest[0], rest.slice(1));
    }
    if (rest.length === 0 || !Object.hasOwn(BUILTIN_PROVIDER_EXPORTS, action)) {
      throw new UsageError(
        "settings takes get <key>, set <key> <value>, or themes; use settings provider <plugin> <id> to configure a provider"
      );
    }
    return providerSettings(action, rest);
  },
  async run(ctx, args) {
    if (args.action === "provider") {
      const { configureMachineProvider } = await import(
        "~/workspace/provider-setup"
      );
      const { action: _, replaceSettings, ...entry } = args;
      await configureMachineProvider(
        ctx.flags,
        { ...entry, enabled: true },
        ctx.io.diagnose,
        { replaceSettings }
      );
      ctx.output(
        { provider: args.id },
        ({ provider }) =>
          `Saved ${args.plugin} instance "${provider}" for this machine.`
      );
      return;
    }
    if (args.action === "themes") {
      ctx.output({ themes: THEME_NAMES }, ({ themes }) => themes.join("\n"));
      return;
    }
    const path = settingsPath(ctx.flags.marblesDir);
    if (args.action === "set") {
      try {
        if (args.key === "usageAccess") {
          const saved = isUsageAccessEnabled(
            saveSettings(path, { usageAccess: args.value })
          );
          ctx.output({ key: args.key, value: saved }, ({ value }) =>
            String(value)
          );
        } else {
          const saved = saveSettings(path, { theme: args.value }).theme;
          ctx.output({ key: args.key, value: saved }, ({ value }) => value);
        }
      } catch (error) {
        throw new UsageError(
          error instanceof Error ? error.message : String(error),
          { cause: error }
        );
      }
      return;
    }
    const loaded = loadSettings(path);
    if (loaded.problem) {
      ctx.io.diagnose(`${loaded.problem} (${loaded.path})`);
    }
    if (args.action === "get") {
      const value =
        args.key === "usageAccess"
          ? isUsageAccessAllowed(loaded)
          : loaded.settings.theme;
      ctx.output({ key: args.key, value }, (entry) => String(entry.value));
      return;
    }
    const effectiveUsageAccess = loaded.usageAccessBlocked
      ? false
      : loaded.settings.usageAccess;
    ctx.output(loaded.settings, (settings) =>
      effectiveUsageAccess === undefined
        ? `theme: ${settings.theme}`
        : `theme: ${settings.theme}\nusageAccess: ${String(effectiveUsageAccess)}`
    );
  },
  summary: "read or save Marbles settings",
  usage: [
    { command: "settings", summary: "print saved settings" },
    {
      command: "settings get <key>",
      summary: "print one setting (theme, usageAccess)",
    },
    {
      command: "settings set <key> <value>",
      summary: "save a setting for every workspace (theme, usageAccess)",
    },
    {
      command:
        "settings <plugin> <id> [KEY_ENV | settings-json] [--default | --no-default]",
      summary: "configure a provider instance for every workspace",
    },
    {
      command: "settings provider <plugin> <id> [settings-json]",
      summary: "save a machine-compatible provider for every workspace",
    },
    { command: "settings themes", summary: "list available terminal themes" },
  ],
});
