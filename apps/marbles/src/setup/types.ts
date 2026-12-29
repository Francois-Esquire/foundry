import type { ProviderPlugin, ProviderScope } from "~/lib/providers/plugins";
import type { SetupDraft } from "~/workspace/templates";

export type SetupScope = "global" | "local";

export type SetupSection = "providers" | "workspace" | "mcp" | "skills";

export function toProviderScope(scope: SetupScope): ProviderScope {
  return scope === "global" ? "machine" : "workspace";
}

export interface SetupCommandResult {
  readonly code: number;
  readonly stderr: string;
  readonly stdout: string;
}

export type SetupCommandRunner = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly signal?: AbortSignal }
) => Promise<SetupCommandResult>;

export interface SetupProviderItem {
  readonly default?: boolean;
  readonly enabled: boolean;
  readonly id: string;
  readonly label: string;
  readonly plugin: string;
  readonly scope: SetupScope;
  readonly workspace?: string;
}

export interface SetupDetectedProvider {
  readonly id: string;
  readonly label: string;
  readonly plugin: string;
  readonly scope: SetupScope;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly taken?: string;
}

export interface SetupUnavailableProvider {
  readonly id: string;
  readonly label: string;
  readonly reason: string;
}

export interface ProvidersSetupState {
  readonly activeScope: "global" | "local" | "none";
  readonly configured: boolean;
  readonly detected: readonly SetupDetectedProvider[];
  readonly dismissedOffers: readonly string[];
  readonly global: readonly SetupProviderItem[];
  readonly hasActiveProvider: boolean;
  readonly hasUnreviewedDetected: boolean;
  readonly local: readonly SetupProviderItem[];
  readonly setupComplete: boolean;
  readonly unavailable: readonly SetupUnavailableProvider[];
}

export interface WorkspaceSetupState {
  readonly configPath: string;
  readonly files: readonly string[];
  readonly hasIndex: boolean;
  readonly hasSource: boolean;
  readonly recorded: boolean;
  readonly recordedConfig: string | null;
  readonly root: string;
  readonly workspaceId: string;
}

export interface McpTargetState {
  readonly detected: boolean;
  readonly error?: string;
  readonly format: "json" | "toml";
  readonly id: string;
  readonly installed: boolean;
  readonly label: string;
  readonly path: string;
  readonly scope: SetupScope;
}

export interface McpSetupState {
  readonly global: readonly McpTargetState[];
  readonly local: McpTargetState;
}

interface SkillLocationState {
  readonly installed: boolean;
  readonly paths: readonly string[];
  readonly scope: SetupScope;
}

export interface SkillsSetupState {
  readonly command: readonly string[];
  readonly global: SkillLocationState;
  readonly installed: boolean;
  readonly local: SkillLocationState;
}

export interface SetupSnapshot {
  readonly mcp: McpSetupState;
  readonly providers: ProvidersSetupState;
  readonly settingsPath: string;
  readonly settingsProblem?: string;
  readonly skills: SkillsSetupState;
  readonly state: string;
  readonly workspace: WorkspaceSetupState;
}

export interface InspectSetupOptions {
  readonly config: string;
  readonly directory: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly homeDir?: string;
  readonly plugins?: readonly ProviderPlugin[];
  readonly state: string;
}

export interface WorkspaceScaffoldResult {
  readonly created: boolean;
  readonly file?: string;
  readonly message: string;
}

export interface McpMutationResult {
  readonly action: "installed" | "removed" | "unchanged";
  readonly message: string;
  readonly path: string;
  readonly targetId: string;
}

export interface SkillInstallResult {
  readonly args: readonly string[];
  readonly command: string;
  readonly installed: boolean;
  readonly message: string;
  readonly scope: SetupScope;
  readonly stderr: string;
  readonly stdout: string;
}

export interface NonInteractiveSetupOptions extends InspectSetupOptions {
  readonly draft?: SetupDraft;
  readonly installMcp?: boolean;
  readonly installSkills?: boolean;
  readonly runner?: SetupCommandRunner;
  readonly scope?: SetupScope;
}

export interface NonInteractiveSetupResult {
  readonly mcp?: McpMutationResult;
  readonly mcpTargets?: readonly McpMutationResult[];
  readonly providers: {
    readonly added: readonly string[];
    readonly conflict: boolean;
    readonly message: string;
    readonly scope: SetupScope;
  };
  readonly skills?: SkillInstallResult;
  readonly snapshot: SetupSnapshot;
  readonly workspace: WorkspaceScaffoldResult;
}
