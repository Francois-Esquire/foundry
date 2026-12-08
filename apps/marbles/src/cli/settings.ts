import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type GlobalDefaults,
  type GlobalDefaultsPatch,
  isTheme,
  type ThemeName,
} from "~/model/settings";
import { isRecord, writeJson } from "~/state/json";

export interface Settings {
  readonly defaults?: GlobalDefaults;
  readonly dismissedProviderOffers?: readonly string[];
  readonly providerSetupComplete?: true;
  readonly theme: ThemeName;
}

export interface SettingsPatch {
  readonly defaults?: GlobalDefaultsPatch;
  readonly dismissedProviderOffers?: readonly string[];
  readonly providerSetupComplete?: true;
  readonly theme?: ThemeName;
}

export const DEFAULT_SETTINGS: Settings = { theme: "dark" };

export interface LoadedSettings {
  readonly path: string;
  readonly problem?: string;
  readonly settings: Settings;
}

export function settingsPath(stateRoot: string): string {
  return join(resolve(stateRoot), "settings.json");
}

export function globalExecutionDefaults(stateRoot: string): GlobalDefaults {
  return loadSettings(settingsPath(stateRoot)).settings.defaults ?? {};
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

interface ParsedDefaults {
  readonly defaults?: GlobalDefaults;
  readonly problems: readonly string[];
}

function parseDefaults(raw: unknown): ParsedDefaults {
  if (raw === undefined) {
    return { problems: [] };
  }
  if (!isRecord(raw)) {
    return {
      problems: [`invalid defaults ${JSON.stringify(raw)}; ignoring`],
    };
  }
  const { sandbox: rawSandbox, worktree: rawWorktree } = raw;
  const problems: string[] = [];
  let sandbox: boolean | undefined;
  let worktree: boolean | undefined;
  if (rawSandbox !== undefined) {
    if (typeof rawSandbox === "boolean") {
      sandbox = rawSandbox;
    } else {
      problems.push(
        `invalid defaults.sandbox ${JSON.stringify(rawSandbox)}; ignoring`
      );
    }
  }
  if (rawWorktree !== undefined) {
    if (typeof rawWorktree === "boolean") {
      worktree = rawWorktree;
    } else {
      problems.push(
        `invalid defaults.worktree ${JSON.stringify(rawWorktree)}; ignoring`
      );
    }
  }
  if (sandbox === undefined && worktree === undefined) {
    return { problems };
  }
  return {
    defaults: {
      ...(sandbox === undefined ? {} : { sandbox }),
      ...(worktree === undefined ? {} : { worktree }),
    },
    problems,
  };
}

function mergeDefaults(
  current: unknown,
  patch: GlobalDefaultsPatch
): Record<string, unknown> | undefined {
  const entries = new Map<string, unknown>(
    isRecord(current) ? Object.entries(current) : []
  );
  for (const key of ["sandbox", "worktree"] as const) {
    if (!Object.hasOwn(patch, key)) {
      continue;
    }
    const value = patch[key];
    if (value === null || value === undefined) {
      entries.delete(key);
    } else if (typeof value === "boolean") {
      entries.set(key, value);
    } else {
      throw new Error(`invalid defaults.${key} ${JSON.stringify(value)}`);
    }
  }
  return entries.size === 0 ? undefined : Object.fromEntries(entries);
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
    };
  }
  const { defaults, dismissedProviderOffers, providerSetupComplete, theme } =
    parsed.value;
  const parsedDefaults = parseDefaults(defaults);
  const problems: string[] = [...parsedDefaults.problems];
  const setup = {
    ...(parsedDefaults.defaults === undefined
      ? {}
      : { defaults: parsedDefaults.defaults }),
    ...(providerSetupComplete === true
      ? { providerSetupComplete: true as const }
      : {}),
    ...(Array.isArray(dismissedProviderOffers) &&
    dismissedProviderOffers.every((id) => typeof id === "string")
      ? { dismissedProviderOffers }
      : {}),
  };
  let resolvedTheme: ThemeName;
  if (theme === undefined || isTheme(theme)) {
    resolvedTheme = theme ?? DEFAULT_SETTINGS.theme;
  } else {
    resolvedTheme = DEFAULT_SETTINGS.theme;
    problems.unshift(
      `unknown theme ${JSON.stringify(theme)}; using ${DEFAULT_SETTINGS.theme}`
    );
  }
  return {
    path,
    ...(problems.length > 0 ? { problem: problems.join("; ") } : {}),
    settings: { ...setup, theme: resolvedTheme },
  };
}

export function saveSettings(path: string, changes: SettingsPatch): Settings {
  const parsed = parse(path);
  if (parsed.kind === "invalid") {
    throw new Error(
      `${path} ${parsed.problem}; fix or remove it to save settings`
    );
  }
  if (changes.theme !== undefined && !isTheme(changes.theme)) {
    throw new Error(`unknown theme ${JSON.stringify(changes.theme)}`);
  }
  const current = parsed.kind === "read" ? parsed.value : {};
  const next: Record<string, unknown> = { ...current };
  if (changes.theme !== undefined) {
    next.theme = changes.theme;
  }
  if (changes.dismissedProviderOffers !== undefined) {
    next.dismissedProviderOffers = changes.dismissedProviderOffers;
  }
  if (changes.providerSetupComplete !== undefined) {
    next.providerSetupComplete = changes.providerSetupComplete;
  }
  if (changes.defaults !== undefined) {
    const merged = mergeDefaults(current.defaults, changes.defaults);
    next.defaults = merged;
  }
  writeJson(path, next);
  return loadSettings(path).settings;
}
