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

export type SettingsScope = "global" | "workspace";

export type WorkspacePolicyState = "off" | "on" | "custom";

export interface WorkspaceConfigSnapshot {
  readonly configPath: string;
  readonly indexPath: string | null;
  readonly pools: readonly string[];
  readonly profile: "default" | "custom";
  readonly sandbox: WorkspacePolicyState;
  readonly workspaceName: string;
  readonly worktree: WorkspacePolicyState;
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

export interface SettingsSnapshot {
  readonly path: string;
  readonly problem?: string;
  readonly providers?: readonly ProviderSettingSnapshot[];
  readonly theme: ThemeName;
  readonly workspaceConfig?: WorkspaceConfigSnapshot;
}

export interface SettingsChange {
  readonly providerAction?: ProviderSettingAction;
  readonly theme?: ThemeName;
}
