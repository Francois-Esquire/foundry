import termcnThemes from "./termcn-themes.json";

type TermcnThemeName = keyof typeof termcnThemes;
const builtInLabels = {
  "classic-dark": "Classic Dark",
  "classic-light": "Classic Light",
  dark: "Dark",
  light: "Light",
} as const;
export type ThemeName = keyof typeof builtInLabels | TermcnThemeName;

export const THEME_NAMES: readonly ThemeName[] = [
  "dark",
  "light",
  "classic-dark",
  "classic-light",
  ...(Object.keys(termcnThemes) as TermcnThemeName[]),
];

export function isTheme(value: unknown): value is ThemeName {
  return (
    typeof value === "string" &&
    (Object.hasOwn(builtInLabels, value) || Object.hasOwn(termcnThemes, value))
  );
}

function isBuiltIn(name: ThemeName): name is keyof typeof builtInLabels {
  return Object.hasOwn(builtInLabels, name);
}
export function themeLabel(name: ThemeName): string {
  return isBuiltIn(name) ? builtInLabels[name] : termcnThemes[name].label;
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
  readonly plugin?: string;
  readonly sandboxSignedIn?: boolean;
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
  | {
      readonly id: string;
      readonly kind: "disable" | "enable" | "sandbox-login" | "sandbox-logout";
    }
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
