import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isTheme, type ThemeName } from "~/model/settings";
import { isRecord, writeJson } from "~/state/json";

export interface Settings {
  readonly dismissedProviderOffers?: readonly string[];
  readonly providerSetupComplete?: true;
  readonly theme: ThemeName;
  readonly usageAccess?: boolean;
}

export const DEFAULT_SETTINGS: Settings = { theme: "dark" };

export function isUsageAccessEnabled(
  settings: Pick<Settings, "usageAccess">
): boolean {
  return settings.usageAccess !== false;
}

export interface LoadedSettings {
  readonly path: string;
  readonly problem?: string;
  readonly settings: Settings;
  readonly usageAccessBlocked?: true;
}

export function isUsageAccessAllowed(loaded: LoadedSettings): boolean {
  return !loaded.usageAccessBlocked && isUsageAccessEnabled(loaded.settings);
}

export function settingsPath(stateRoot: string): string {
  return join(resolve(stateRoot), "settings.json");
}

type Parsed =
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly problem: string }
  | { readonly kind: "read"; readonly value: Record<string, unknown> };

function parse(path: string): Parsed {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { kind: "missing" };
    }
    return {
      kind: "invalid",
      problem: `could not be read (${String((error as NodeJS.ErrnoException).code ?? error)})`,
    };
  }
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value)
      ? { kind: "read", value }
      : { kind: "invalid", problem: "is not a JSON object" };
  } catch {
    return { kind: "invalid", problem: "is not valid JSON" };
  }
}

export function readUsageAccessSetting(
  stateRoot: string
): "allowed" | "blocked" | "unset" {
  const parsed = parse(settingsPath(stateRoot));
  if (parsed.kind === "missing") {
    return "unset";
  }
  if (parsed.kind === "invalid") {
    return "blocked";
  }
  const { usageAccess } = parsed.value;
  if (usageAccess === undefined) {
    return "unset";
  }
  return usageAccess === true ? "allowed" : "blocked";
}

export function loadSettings(path: string): LoadedSettings {
  const parsed = parse(path);
  if (parsed.kind === "missing") {
    return { path, settings: DEFAULT_SETTINGS };
  }
  if (parsed.kind === "invalid") {
    return {
      path,
      problem: `Settings file ${parsed.problem}; using defaults`,
      settings: DEFAULT_SETTINGS,
      usageAccessBlocked: true,
    };
  }
  const { dismissedProviderOffers, providerSetupComplete, theme, usageAccess } =
    parsed.value;
  const problems: string[] = [];
  const invalidUsageAccess =
    usageAccess !== undefined && typeof usageAccess !== "boolean";
  if (invalidUsageAccess) {
    problems.push(
      `unknown usageAccess ${JSON.stringify(usageAccess)}; disabling usageAccess`
    );
  }
  const setup = {
    ...(providerSetupComplete === true
      ? { providerSetupComplete: true as const }
      : {}),
    ...(Array.isArray(dismissedProviderOffers) &&
    dismissedProviderOffers.every((id) => typeof id === "string")
      ? { dismissedProviderOffers }
      : {}),
    ...(typeof usageAccess === "boolean" ? { usageAccess } : {}),
  };
  let resolvedTheme = DEFAULT_SETTINGS.theme;
  if (theme === undefined || isTheme(theme)) {
    resolvedTheme = theme ?? DEFAULT_SETTINGS.theme;
  } else {
    problems.push(
      `unknown theme ${JSON.stringify(theme)}; using ${DEFAULT_SETTINGS.theme}`
    );
  }
  return {
    path,
    ...(problems.length > 0 ? { problem: problems.join("; ") } : {}),
    settings: { ...setup, theme: resolvedTheme },
    ...(invalidUsageAccess ? { usageAccessBlocked: true as const } : {}),
  };
}

export function saveSettings(
  path: string,
  changes: Partial<Settings>
): Settings {
  const parsed = parse(path);
  if (parsed.kind === "invalid") {
    throw new Error(
      `${path} ${parsed.problem}; fix or remove it to save settings`
    );
  }
  if (changes.theme !== undefined && !isTheme(changes.theme)) {
    throw new Error(`unknown theme ${JSON.stringify(changes.theme)}`);
  }
  if (
    changes.usageAccess !== undefined &&
    typeof changes.usageAccess !== "boolean"
  ) {
    throw new Error(
      `invalid usageAccess ${JSON.stringify(changes.usageAccess)}`
    );
  }
  const current = parsed.kind === "read" ? parsed.value : {};
  const next = { ...current, ...changes };
  writeJson(path, next);
  return loadSettings(path).settings;
}
