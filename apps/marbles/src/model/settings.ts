import termcnThemes from "./termcn-themes.json";

type TermcnThemeName = keyof typeof termcnThemes;
export type ThemeName = "dark" | "light" | TermcnThemeName;

export const THEME_NAMES: readonly ThemeName[] = [
  "dark",
  "light",
  ...(Object.keys(termcnThemes) as TermcnThemeName[]),
];

export function isTheme(value: unknown): value is ThemeName {
  return (
    typeof value === "string" &&
    (value === "dark" ||
      value === "light" ||
      Object.hasOwn(termcnThemes, value))
  );
}

export function themeLabel(name: ThemeName): string {
  if (name === "dark" || name === "light") {
    return name === "dark" ? "Dark" : "Light";
  }
  return termcnThemes[name].label;
}

export interface GlobalDefaults {
  readonly sandbox?: boolean;
  readonly worktree?: boolean;
}

export interface GlobalDefaultsPatch {
  readonly sandbox?: boolean | null;
  readonly worktree?: boolean | null;
}

export type SettingsScope = "global" | "workspace";

export type ConfigProvenance = "workspace" | "global" | "default";

export interface ResolvedBooleanSetting {
  readonly source: ConfigProvenance;
  readonly value: boolean;
}

export interface WorkspaceConfigSnapshot {
  readonly configPath: string;
  readonly editable: boolean;
  readonly editableReason?: string;
  readonly exists: boolean;
  readonly indexPath: string | null;
  readonly sandbox: ResolvedBooleanSetting;
  readonly workspaceName: string;
  readonly worktree: ResolvedBooleanSetting;
}

export interface ProviderSettingSnapshot {
  readonly enabled: boolean;
  readonly id: string;
  readonly label: string;
  readonly status: "configured" | "detected";
}

export type ProviderSettingAction =
  | { readonly id: string; readonly kind: "enable" | "disable" }
  | { readonly kind: "setup-detected" };

interface WorkspaceConfigChange {
  readonly sandbox?: boolean | "inherit";
  readonly worktree?: boolean | "inherit";
}

export interface SettingsSnapshot {
  readonly defaults?: GlobalDefaults;
  readonly path: string;
  readonly problem?: string;
  readonly providers?: readonly ProviderSettingSnapshot[];
  readonly theme: ThemeName;
  readonly workspaceConfig?: WorkspaceConfigSnapshot;
}

export interface SettingsChange {
  readonly defaults?: GlobalDefaultsPatch;
  readonly providerAction?: ProviderSettingAction;
  readonly theme?: ThemeName;
  readonly workspaceConfig?: WorkspaceConfigChange;
}
