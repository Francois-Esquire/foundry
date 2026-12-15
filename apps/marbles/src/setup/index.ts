import { loadSettings, saveSettings, settingsPath } from "~/cli/settings";
import { inspectMcpSetup, installMcpTarget } from "~/setup/mcp";
import {
  applyDetectedProviders,
  inspectProviderSetup,
} from "~/setup/providers";
import { inspectSkillsSetup, installMarblesSkill } from "~/setup/skills";
import type {
  InspectSetupOptions,
  McpMutationResult,
  NonInteractiveSetupOptions,
  NonInteractiveSetupResult,
  SetupSnapshot,
  WorkspaceScaffoldResult,
} from "~/setup/types";
import { inspectWorkspaceSetup, scaffoldWorkspace } from "~/setup/workspace";
import { workspaceAt } from "~/state/workspace";

export async function inspectSetup(
  options: InspectSetupOptions
): Promise<SetupSnapshot> {
  const workspace = await inspectWorkspaceSetup({
    config: options.config,
    directory: options.directory,
    state: options.state,
  });
  const providerWorkspace = workspaceAt(
    options.state,
    workspace.workspaceId,
    workspace.root
  );
  const providers = await inspectProviderSetup({
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
    state: options.state,
    workspace: providerWorkspace,
  });
  const mcp = inspectMcpSetup({
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    root: workspace.root,
  });
  const skills = inspectSkillsSetup({
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    root: workspace.root,
  });
  const path = settingsPath(options.state);
  const loadedSettings = loadSettings(path);

  return {
    mcp,
    providers,
    settingsPath: path,
    ...(loadedSettings.problem === undefined
      ? {}
      : { settingsProblem: loadedSettings.problem }),
    skills,
    state: options.state,
    workspace,
  };
}

export function needsAutoSetup(snapshot: SetupSnapshot): boolean {
  const { providers, settingsProblem, workspace } = snapshot;
  const failedSettingsWithoutOffers =
    settingsProblem !== undefined &&
    workspace.recorded &&
    !providers.hasUnreviewedDetected;
  const needsProviderSetup =
    !(
      failedSettingsWithoutOffers ||
      providers.hasActiveProvider ||
      providers.configured
    ) &&
    (!providers.setupComplete || providers.hasUnreviewedDetected);
  const needsWorkspaceSetup =
    !workspace.hasSource &&
    (!workspace.recorded || workspace.recordedConfig !== null);
  return needsProviderSetup || needsWorkspaceSetup;
}

export function recordProviderSetupDismissed(
  state: string,
  offerIds: readonly string[]
): void {
  const path = settingsPath(state);
  const loaded = loadSettings(path);
  const dismissedProviderOffers = [
    ...new Set([
      ...(loaded.settings.dismissedProviderOffers ?? []),
      ...offerIds,
    ]),
  ];
  saveSettings(path, {
    dismissedProviderOffers,
    providerSetupComplete: true,
  });
}

function installNonInteractiveMcp(
  options: NonInteractiveSetupOptions,
  snapshot: SetupSnapshot,
  explicitGlobal: boolean
): {
  readonly mcp?: McpMutationResult;
  readonly mcpTargets?: readonly McpMutationResult[];
} {
  if (options.installMcp === false) {
    return {};
  }
  const base = {
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    root: snapshot.workspace.root,
  };
  if (explicitGlobal) {
    const detectedGlobal = snapshot.mcp.global.filter(
      (target) => target.detected
    );
    const mcpTargets = detectedGlobal.map((target) =>
      installMcpTarget({ ...base, targetId: target.id })
    );
    return { mcpTargets };
  }
  return { mcp: installMcpTarget({ ...base, targetId: "local" }) };
}

export async function runNonInteractiveSetup(
  options: NonInteractiveSetupOptions
): Promise<NonInteractiveSetupResult> {
  const explicitGlobal = options.scope === "global";
  const providerScope = options.scope ?? "global";
  const initial = await inspectSetup(options);

  // Scaffold local workspace BEFORE persisting local providers/MCP/skills so custom --source
  // directories establish their final canonical root & workspaceId first.
  const workspace: WorkspaceScaffoldResult = explicitGlobal
    ? {
        created: false,
        message: "Skipped local workspace scaffold (--global).",
      }
    : await scaffoldWorkspace({
        configPath: initial.workspace.configPath,
        ...(options.draft === undefined ? {} : { draft: options.draft }),
        skipIfExists: true,
      });

  const postScaffold = workspace.created
    ? await inspectSetup(options)
    : initial;
  const providerWorkspace = workspaceAt(
    options.state,
    postScaffold.workspace.workspaceId,
    postScaffold.workspace.root
  );

  const providers = await applyDetectedProviders({
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
    scope: providerScope,
    state: options.state,
    workspace: providerWorkspace,
  });

  if (providers.added.length === 0 && !postScaffold.providers.setupComplete) {
    try {
      recordProviderSetupDismissed(options.state, []);
    } catch {
      // Non-fatal if settings file is unreadable; surfaced via snapshot.settingsProblem.
    }
  }

  const { mcp, mcpTargets } = installNonInteractiveMcp(
    options,
    postScaffold,
    explicitGlobal
  );

  const skills = options.installSkills
    ? await installMarblesSkill({
        root: postScaffold.workspace.root,
        ...(options.runner === undefined ? {} : { runner: options.runner }),
        scope: explicitGlobal ? "global" : "local",
      })
    : undefined;

  const snapshot = await inspectSetup(options);

  return {
    ...(mcp === undefined ? {} : { mcp }),
    ...(mcpTargets === undefined ? {} : { mcpTargets }),
    providers,
    ...(skills === undefined ? {} : { skills }),
    snapshot,
    workspace,
  };
}
