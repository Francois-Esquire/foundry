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

export type WorkspaceSourceKind = "directory" | "file";

export interface WorkspaceConfigSnapshot {
  readonly configPath: string;
  readonly defaultsFile?: string;
  readonly indexPath: string | null;
  readonly pools: readonly string[];
  readonly profile: "default" | "custom";
  readonly sandbox: WorkspacePolicyState;
  readonly sourceKind: WorkspaceSourceKind;
  readonly workspaceName: string;
  readonly worktree: WorkspacePolicyState;
}

export interface ProviderSettingSnapshot {
  readonly enabled: boolean;
  readonly id: string;
  readonly label: string;
  readonly status: "configured" | "detected";
}

export type ProviderSettingEntry =
  | {
      readonly id: string;
      readonly kind: "configured";
      readonly provider: ProviderSettingSnapshot;
    }
  | {
      readonly id: "detected";
      readonly kind: "detected";
      readonly providers: readonly ProviderSettingSnapshot[];
    };

export function providerSettingEntries(
  providers: readonly ProviderSettingSnapshot[]
): readonly ProviderSettingEntry[] {
  const configured: ProviderSettingEntry[] = [];
  const detected: ProviderSettingSnapshot[] = [];
  for (const provider of providers) {
    if (provider.status === "configured") {
      configured.push({ id: provider.id, kind: "configured", provider });
    } else {
      detected.push(provider);
    }
  }
  return detected.length > 0
    ? [...configured, { id: "detected", kind: "detected", providers: detected }]
    : configured;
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
