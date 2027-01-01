import { basename } from "node:path";
import type { GlobalFlags } from "~/cli/context";
import { loadSettings } from "~/cli/settings";
import {
  clearClaudeSandboxLogin,
  foundryRootFrom,
  startClaudeSandboxLogin,
} from "~/host/claude-sandbox-auth";
import type { WorkspaceConnection } from "~/model/connection";
import type { LogEntry } from "~/model/log";
import { defaultWorkspacesDir, settingsPath } from "~/paths";
import { inspectSetup, recordProviderSetupDismissed } from "~/setup/index";
import { installMcpTarget, removeMcpTarget } from "~/setup/mcp";
import { needsAutoSetup } from "~/setup/needs";
import { applyDetectedProviders, toggleSetupProvider } from "~/setup/providers";
import { installMarblesSkill } from "~/setup/skills";
import type { SetupSection, SetupSnapshot } from "~/setup/types";
import { scaffoldWorkspace } from "~/setup/workspace";
import { workspaceAt } from "~/storage/workspace";
import { openDashboard } from "~/tui/app";
import { applyTheme } from "~/tui/theme";
import type { SetupHubActions } from "~/tui/views/setup";
import { startFirstRun } from "~/wizard/onboarding";
import { envSecrets, redact } from "~/wizard/redact";
import { findWorkspace } from "~/workspace/open";
import type { SetupDraft } from "~/workspace/templates";
import type { WizardSetupAccess } from "./wizard-host";

export type Terminal = Awaited<ReturnType<typeof openDashboard>>;
export type WizardAccess = (own: boolean) => WizardSetupAccess | undefined;

interface HostLog {
  readonly refreshProviders: () => Promise<void>;
  readonly report: (line: string, level?: LogEntry["level"]) => void;
}

function setupHubActionsFor(
  args: GlobalFlags,
  signal: AbortSignal
): SetupHubActions {
  const currentWorkspace = () => {
    const found = findWorkspace(args);
    return {
      configPath: found.configPath,
      providerWorkspace: workspaceAt(
        args.workspacesDir ?? defaultWorkspacesDir(args.marblesDir),
        found.workspace.id,
        found.workspace.root
      ),
      root: found.workspace.root,
    };
  };
  return {
    async applyDetectedProviders(scope, ids) {
      const { providerWorkspace } = currentWorkspace();
      const result = await applyDetectedProviders({
        ...(ids === undefined ? {} : { ids }),
        marblesDir: args.marblesDir,
        scope,
        workspace: providerWorkspace,
      });
      if (result.conflict) {
        throw new Error(result.message);
      }
      return result.message;
    },
    installMcp(targetId) {
      const { root } = currentWorkspace();
      return Promise.resolve(installMcpTarget({ root, targetId }).message);
    },
    async installSkill(scope) {
      const { root } = currentWorkspace();
      const result = await installMarblesSkill({
        root,
        scope,
        signal,
      });
      if (!result.installed) {
        throw new Error(result.message);
      }
      return result.message;
    },
    async logoutClaudeSandbox(providerId) {
      const foundryRoot = foundryRootFrom({ marblesDir: args.marblesDir });
      const cleared = await clearClaudeSandboxLogin(foundryRoot, providerId);
      return cleared
        ? "Cleared Claude Code sandbox sign-in."
        : "Claude Code was not signed in for sandboxes.";
    },
    refresh() {
      return inspectSetup({
        config: args.config,
        directory: args.directory,
        marblesDir: args.marblesDir,
        ...(args.workspacesDir === undefined
          ? {}
          : { workspacesDir: args.workspacesDir }),
      });
    },
    removeMcp(targetId) {
      const { root } = currentWorkspace();
      return Promise.resolve(removeMcpTarget({ root, targetId }).message);
    },
    async scaffoldWorkspace(draft, starter) {
      const { configPath } = currentWorkspace();
      const result = await scaffoldWorkspace({
        configPath,
        draft,
        ...(starter === undefined ? {} : { starter }),
      });
      return result.message;
    },
    startClaudeSandboxLogin({ onState, providerId }) {
      const foundryRoot = foundryRootFrom({ marblesDir: args.marblesDir });
      return startClaudeSandboxLogin({
        foundryRoot,
        onState,
        ...(providerId === undefined ? {} : { providerInstanceId: providerId }),
        signal,
      });
    },
    async toggleProvider(id, enabled, scope) {
      const { providerWorkspace } = currentWorkspace();
      const result = await toggleSetupProvider({
        enabled,
        id,
        marblesDir: args.marblesDir,
        scope,
        workspace: providerWorkspace,
      });
      return result.message;
    },
  };
}

export async function runAutoSetup(
  terminal: Terminal,
  controller: AbortController,
  local: HostLog,
  args: GlobalFlags,
  initialSetup: SetupSnapshot
): Promise<{
  readonly aborted: boolean;
  readonly draft?: SetupDraft;
  readonly firstRun?: string;
  readonly snapshot: SetupSnapshot;
}> {
  if (!needsAutoSetup(initialSetup)) {
    return { aborted: false, snapshot: initialSetup };
  }
  const result = await terminal.onboardWizard({
    actions: setupHubActionsFor(args, controller.signal),
    initialSnapshot: initialSetup,
  });
  if (!result.completed || controller.signal.aborted) {
    return { aborted: true, snapshot: initialSetup };
  }
  const after = await inspectSetup({
    config: args.config,
    directory: args.directory,
    marblesDir: args.marblesDir,
    ...(args.workspacesDir === undefined
      ? {}
      : { workspacesDir: args.workspacesDir }),
  });
  if (!(after.providers.hasActiveProvider || after.providers.configured)) {
    try {
      recordProviderSetupDismissed(
        args.marblesDir,
        initialSetup.providers.detected
          .filter((entry) => entry.taken === undefined)
          .map((entry) => entry.id)
      );
    } catch (error) {
      local.report(
        `[settings] could not record provider setup: ${String(error)}`,
        "warn"
      );
    }
  }
  return {
    aborted: false,
    ...(result.createdDraft === undefined
      ? {}
      : { draft: result.createdDraft }),
    ...(result.firstRun === undefined ? {} : { firstRun: result.firstRun }),
    snapshot: after,
  };
}

export async function handOffFirstRun(
  connection: WorkspaceConnection,
  name: string,
  local: HostLog,
  refresh: () => Promise<void>
): Promise<string | undefined> {
  const handoff = await startFirstRun(connection, name);
  if (handoff.error === undefined) {
    local.report(`[wizard] started ${name} · run ${handoff.runId ?? ""}`);
  } else {
    local.report(
      `[wizard] could not start ${name}: ${redact(handoff.error, envSecrets())}`,
      "warn"
    );
  }
  await refresh().catch(() => undefined);
  return handoff.runId;
}

export function wizardAccess(
  terminal: Terminal,
  local: HostLog,
  args: GlobalFlags,
  signal: AbortSignal,
  initial: SetupSnapshot
): WizardAccess {
  const hub = setupHubActionsFor(args, signal);
  let setup = initial;
  const refresh = async () => {
    await local.refreshProviders();
    setup = await hub.refresh();
  };
  const openSetup = (section: SetupSection) => {
    hub
      .refresh()
      .then((initialSnapshot) =>
        terminal.setupHub({
          actions: hub,
          initialSection: section,
          initialSnapshot,
          mode: "standalone",
        })
      )
      .then(refresh)
      .catch((error: unknown) =>
        local.report(`[wizard] could not open setup: ${String(error)}`, "warn")
      );
  };
  const access = { hub, openSetup, refresh, setup: () => setup };
  return (own) => (own ? access : undefined);
}

export async function runSetupHub(args: GlobalFlags): Promise<void> {
  const controller = new AbortController();
  const loaded = loadSettings(settingsPath(args.marblesDir));
  applyTheme(loaded.settings.theme);
  const snapshot = await inspectSetup({
    config: args.config,
    directory: args.directory,
    marblesDir: args.marblesDir,
    ...(args.workspacesDir === undefined
      ? {}
      : { workspacesDir: args.workspacesDir }),
  });
  const terminal = await openDashboard(
    basename(snapshot.workspace.root),
    controller
  );
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await terminal.setupHub({
      actions: setupHubActionsFor(args, controller.signal),
      initialSnapshot: snapshot,
      mode: "standalone",
    });
  } catch (error) {
    process.exitCode = 1;
    if (!controller.signal.aborted) {
      await terminal.failure(error, {
        setup: snapshot,
        workspace: snapshot.workspace.root,
      });
    }
  } finally {
    stop();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    terminal.close();
  }
}
