import { defineCommand } from "~/cli/command";
import { UsageError } from "~/cli/errors";
import {
  loadSettings,
  type Settings,
  saveSettings,
  settingsPath,
} from "~/cli/settings";
import { isTheme, THEME_NAMES, type ThemeName } from "~/model/settings";

const SETTING_KEYS = [
  "theme",
  "defaults.sandbox",
  "defaults.worktree",
] as const;
type SettingKey = (typeof SETTING_KEYS)[number];
type DefaultKey = "defaults.sandbox" | "defaults.worktree";

type SettingsArgs =
  | { readonly action: "show" | "themes" }
  | { readonly action: "get"; readonly key: SettingKey }
  | {
      readonly action: "set";
      readonly key: "theme";
      readonly value: ThemeName;
    }
  | {
      readonly action: "set";
      readonly key: DefaultKey;
      readonly value: boolean | null;
    };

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

function parseDefaultValue(key: DefaultKey, value: string): boolean | null {
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  if (value === "unset") {
    return null;
  }
  throw new UsageError(
    `invalid value "${value}" for ${key}; expected true, false, or unset`
  );
}

function defaultField(key: DefaultKey): "sandbox" | "worktree" {
  return key === "defaults.sandbox" ? "sandbox" : "worktree";
}

function formatDefaultValue(value: boolean | null): string {
  return value === null ? "unset" : String(value);
}

function formatSettings(settings: Settings): string {
  const lines = [`theme: ${settings.theme}`];
  if (settings.defaults?.sandbox !== undefined) {
    lines.push(`defaults.sandbox: ${settings.defaults.sandbox}`);
  }
  if (settings.defaults?.worktree !== undefined) {
    lines.push(`defaults.worktree: ${settings.defaults.worktree}`);
  }
  return lines.join("\n");
}

export const settingsCommand = defineCommand({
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
      const [rawKey, value, ...extra] = rest;
      const key = checkedKey("set", rawKey);
      if (value === undefined || extra.length > 0) {
        throw new UsageError(`settings set ${key} takes one value`);
      }
      if (key === "theme") {
        if (!isTheme(value)) {
          throw new UsageError(
            `unknown theme "${value}"; marbles settings themes lists them`
          );
        }
        return { action: "set", key, value };
      }
      return { action: "set", key, value: parseDefaultValue(key, value) };
    }
    throw new UsageError(
      "settings takes get <key>, set <key> <value>, or themes"
    );
  },
  run(ctx, args) {
    if (args.action === "themes") {
      ctx.output({ themes: THEME_NAMES }, ({ themes }) => themes.join("\n"));
      return;
    }
    const path = settingsPath(ctx.flags.state);
    if (args.action === "set") {
      try {
        if (args.key === "theme") {
          const saved = saveSettings(path, { theme: args.value }).theme;
          ctx.output({ key: args.key, value: saved }, ({ value }) => value);
        } else {
          const field = defaultField(args.key);
          const saved = saveSettings(path, {
            defaults: { [field]: args.value },
          });
          const value = saved.defaults?.[field] ?? null;
          ctx.output({ key: args.key, value }, (entry) =>
            formatDefaultValue(entry.value)
          );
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
      if (args.key === "theme") {
        const value = loaded.settings.theme;
        ctx.output({ key: args.key, value }, (entry) => entry.value);
      } else {
        const field = defaultField(args.key);
        const value = loaded.settings.defaults?.[field] ?? null;
        ctx.output({ key: args.key, value }, (entry) =>
          formatDefaultValue(entry.value)
        );
      }
      return;
    }
    ctx.output(loaded.settings, formatSettings);
  },
  summary: "read or save Marbles settings",
  usage: [
    { command: "settings", summary: "print saved settings" },
    {
      command: "settings get <key>",
      summary: "print one setting (theme, defaults.sandbox, defaults.worktree)",
    },
    {
      command: "settings set <key> <value>",
      summary:
        "save a setting for every workspace (e.g. theme, defaults.sandbox, defaults.worktree)",
    },
    { command: "settings themes", summary: "list available terminal themes" },
  ],
});
