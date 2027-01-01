import { loadSettings, saveSettings } from "~/cli/settings";
import { defaultWorkspacesDir, settingsPath } from "~/paths";
import { inspectMcpSetup, installMcpTarget } from "~/setup/mcp";
import {
  applyDetectedProviders,
  inspectProviderSetup,
} from "~/setup/providers";
import { inspectSkillsSetup, installMarblesSkill } from "~/setup/skills";
import type { StarterKind } from "~/setup/starters";
import type {
  InspectSetupOptions,
  McpMutationResult,
  NonInteractiveSetupOptions,
  NonInteractiveSetupResult,
  SetupSnapshot,
  WorkspaceScaffoldResult,
} from "~/setup/types";
import { inspectWorkspaceSetup, scaffoldWorkspace } from "~/setup/workspace";
import { workspaceAt } from "~/storage/workspace";
import type { SetupDraft } from "~/workspace/templates";

export async function inspectSetup(
  options: InspectSetupOptions
): Promise<SetupSnapshot> {
  const workspacesDir =
    options.workspacesDir ?? defaultWorkspacesDir(options.marblesDir);
  const workspace = await inspectWorkspaceSetup({
    config: options.config,
    directory: options.directory,
    marblesDir: options.marblesDir,
    workspacesDir,
  });
  const providerWorkspace = workspaceAt(
    workspacesDir,
    workspace.workspaceId,
    workspace.root
  );
  const providers = await inspectProviderSetup({
    ...(options.env === undefined ? {} : { env: options.env }),
    marblesDir: options.marblesDir,
    ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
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
  const path = settingsPath(options.marblesDir);
  const loadedSettings = loadSettings(path);

  return {
    marblesDir: options.marblesDir,
    mcp,
    providers,
    settingsPath: path,
    ...(loadedSettings.problem === undefined
      ? {}
      : { settingsProblem: loadedSettings.problem }),
    skills,
    workspace,
  };
}

export function recordProviderSetupDismissed(
  marblesDir: string,
  offerIds: readonly string[]
): void {
  const path = settingsPath(marblesDir);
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

function defaultStarter(
  snapshot: SetupSnapshot,
  draft: SetupDraft | undefined
): StarterKind {
  const { providers } = snapshot;
  const reachable =
    providers.hasActiveProvider ||
    providers.configured ||
    providers.detected.some((entry) => entry.taken === undefined);
  return draft !== undefined || reachable ? "agent" : "inventory";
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
        starter: defaultStarter(initial, options.draft),
      });

  const postScaffold = workspace.created
    ? await inspectSetup(options)
    : initial;
  const workspacesDir =
    options.workspacesDir ?? defaultWorkspacesDir(options.marblesDir);
  const providerWorkspace = workspaceAt(
    workspacesDir,
    postScaffold.workspace.workspaceId,
    postScaffold.workspace.root
  );

  const providers = await applyDetectedProviders({
    ...(options.env === undefined ? {} : { env: options.env }),
    marblesDir: options.marblesDir,
    ...(options.plugins === undefined ? {} : { plugins: options.plugins }),
    scope: providerScope,
    workspace: providerWorkspace,
  });

  if (providers.added.length === 0 && !postScaffold.providers.setupComplete) {
    try {
      recordProviderSetupDismissed(options.marblesDir, []);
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
        homeDir: options.homeDir,
        root: postScaffold.workspace.root,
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
