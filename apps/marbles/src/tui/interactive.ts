import { basename } from "node:path";
import type { GlobalFlags } from "~/cli/context";
import { loadSettings, saveSettings, settingsPath } from "~/cli/settings";
import { openMedia, readImage } from "~/host/media";
import { layout } from "~/layout";
import type { WorkspaceConnection, WorkspaceSummary } from "~/model/connection";
import type { DashboardSnapshot } from "~/model/dashboard";
import type { LogEntry } from "~/model/log";
import { isActive } from "~/model/run-status";
import type { ProviderSettingSnapshot, SettingsChange } from "~/model/settings";
import { reconnectProcess } from "~/process/access";
import { connect, type MarblesClient } from "~/process/client";
import { inspectSetup, recordProviderSetupDismissed } from "~/setup/index";
import { installMcpTarget, removeMcpTarget } from "~/setup/mcp";
import { needsAutoSetup } from "~/setup/needs";
import { applyDetectedProviders, toggleSetupProvider } from "~/setup/providers";
import { installMarblesSkill } from "~/setup/skills";
import type { SetupSection, SetupSnapshot } from "~/setup/types";
import { scaffoldWorkspace } from "~/setup/workspace";
import { workspaceAt } from "~/state/workspace";
import { openDashboard } from "~/tui/app";
import type { HostedWorkspace } from "~/tui/state/use-dashboard";
import { applyTheme } from "~/tui/theme";
import type { SetupHubActions } from "~/tui/views/setup";
import { bundledKnowledge } from "~/wizard/bundled-knowledge";
import { startFirstRun } from "~/wizard/onboarding";
import { envSecrets, redact } from "~/wizard/redact";
import { Diagnostics } from "~/workspace/diagnostics";
import { findWorkspace } from "~/workspace/open";
import {
  applyProviderSettingAction,
  loadProviderSettings,
} from "~/workspace/provider-setup";
import type { SetupDraft } from "~/workspace/templates";
import { clientInventory } from "./client-inventory";
import { type WizardSetupAccess, wizardHost } from "./wizard-host";

const ACTIVE_REFRESH_MS = 500;
const IDLE_REFRESH_MS = 2000;
const WORKSPACES_REFRESH_MS = 3000;
const OFFLINE_STATUS = "daemon offline — reconnecting...";

type Terminal = Awaited<ReturnType<typeof openDashboard>>;
type WizardAccess = (own: boolean) => WizardSetupAccess | undefined;

function setupHubActionsFor(
  args: GlobalFlags,
  signal: AbortSignal
): SetupHubActions {
  const currentWorkspace = () => {
    const found = findWorkspace(args);
    return {
      configPath: found.configPath,
      providerWorkspace: workspaceAt(
        args.state,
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
        scope,
        state: args.state,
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
    refresh() {
      return inspectSetup({
        config: args.config,
        directory: args.directory,
        state: args.state,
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
    async toggleProvider(id, enabled, scope) {
      const { providerWorkspace } = currentWorkspace();
      const result = await toggleSetupProvider({
        enabled,
        id,
        scope,
        state: args.state,
        workspace: providerWorkspace,
      });
      return result.message;
    },
  };
}

export async function runSetupHub(args: GlobalFlags): Promise<void> {
  const controller = new AbortController();
  const loaded = loadSettings(settingsPath(args.state));
  applyTheme(loaded.settings.theme);
  const snapshot = await inspectSetup({
    config: args.config,
    directory: args.directory,
    state: args.state,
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

export async function runInteractive(args: GlobalFlags): Promise<void> {
  const controller = new AbortController();
  const local = localState(args);
  const snapshot = await inspectSetup({
    config: args.config,
    directory: args.directory,
    state: args.state,
  });
  const terminal = await openDashboard(
    basename(snapshot.workspace.root),
    controller
  );
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await runRemote(terminal, controller, local, args, snapshot);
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

interface LocalState {
  readonly decorate: (snapshot: DashboardSnapshot) => DashboardSnapshot;
  readonly refreshProviders: () => Promise<void>;
  readonly report: (line: string, level?: LogEntry["level"]) => void;
  readonly save: (changes: SettingsChange) => Promise<void>;
}

function localState(args: GlobalFlags): LocalState {
  let loaded = loadSettings(settingsPath(args.state));
  let providers: readonly ProviderSettingSnapshot[] | undefined;
  applyTheme(loaded.settings.theme);
  const diagnostics = new Diagnostics();
  if (loaded.problem) {
    diagnostics.add(`[settings] ${loaded.problem} (${loaded.path})`, "warn");
  }
  const refreshProviders = async (): Promise<void> => {
    try {
      providers = await loadProviderSettings({ state: args.state });
    } catch (error) {
      diagnostics.add(
        `[settings] could not load providers: ${String(error)}`,
        "warn"
      );
    }
  };
  return {
    decorate: (snapshot) => ({
      ...snapshot,
      diagnostics: [
        ...(snapshot.diagnostics ?? []),
        ...diagnostics.entries.map((entry) => ({
          ...entry,
          id: `dashboard:${entry.id}`,
        })),
      ],
      settings: {
        path: loaded.path,
        ...(loaded.problem ? { problem: loaded.problem } : {}),
        ...(providers === undefined ? {} : { providers }),
        theme: loaded.settings.theme,
        ...(snapshot.workspaceConfig === undefined
          ? {}
          : { workspaceConfig: snapshot.workspaceConfig }),
      },
    }),
    refreshProviders,
    report: (line, level) => diagnostics.add(line, level),
    async save(changes: SettingsChange) {
      if (changes.theme !== undefined) {
        const saved = saveSettings(loaded.path, { theme: changes.theme });
        loaded = { path: loaded.path, settings: saved };
        applyTheme(saved.theme);
        diagnostics.add(`[settings] theme ${saved.theme}`);
      }
      if (changes.providerAction !== undefined) {
        try {
          const message = await applyProviderSettingAction({
            action: changes.providerAction,
            state: args.state,
          });
          diagnostics.add(`[settings] ${message}`);
        } finally {
          await refreshProviders();
        }
      }
    },
  };
}

async function rollSchedule(
  connection: Pick<WorkspaceConnection, "roll">,
  key: string
): Promise<void> {
  const { skipped } = await connection.roll(key);
  if (skipped !== undefined) {
    throw new Error(`Schedule ${key} skipped: ${skipped}`);
  }
}

async function runAutoSetup(
  terminal: Terminal,
  controller: AbortController,
  local: LocalState,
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
    state: args.state,
  });
  if (!(after.providers.hasActiveProvider || after.providers.configured)) {
    try {
      recordProviderSetupDismissed(
        args.state,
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

async function handOffFirstRun(
  connection: WorkspaceConnection,
  name: string,
  local: LocalState,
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

function wizardAccess(
  terminal: Terminal,
  local: LocalState,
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

async function runRemote(
  terminal: Terminal,
  controller: AbortController,
  local: LocalState,
  args: GlobalFlags,
  initialSetup: SetupSnapshot
): Promise<void> {
  const exactSource = args.sourceExplicit === true;
  const autoSetup = await runAutoSetup(
    terminal,
    controller,
    local,
    args,
    initialSetup
  );
  if (autoSetup.aborted || controller.signal.aborted) {
    return;
  }
  const { configPath, root } = autoSetup.snapshot.workspace;
  const setup = autoSetup.draft;
  let client = await connect({ layout: layout() });
  let session: ReturnType<typeof remoteSession> | undefined;
  try {
    if (controller.signal.aborted) {
      return;
    }
    const attached = await client.attach(configPath, {
      ...(exactSource ? { exactSource: true } : {}),
      root,
      setup,
    });
    if (controller.signal.aborted) {
      return;
    }
    await local.refreshProviders();
    session = remoteSession(
      client,
      attached,
      terminal,
      local,
      wizardAccess(terminal, local, args, controller.signal, autoSetup.snapshot)
    );
    await session.refresh();
    if (!(await terminal.entry)) {
      return;
    }
    if (autoSetup.firstRun !== undefined) {
      const runId = await handOffFirstRun(
        client.workspace(attached),
        autoSetup.firstRun,
        local,
        session.refresh
      );
      if (runId !== undefined) {
        terminal.showRun(runId);
      }
    }
    const aborted = new Promise<"quit">((resolve) =>
      controller.signal.addEventListener("abort", () => resolve("quit"), {
        once: true,
      })
    );
    for (;;) {
      session.startTimers();
      const outcome = await Promise.race([
        aborted,
        client.closed.then(() => "gone" as const),
      ]);
      if (outcome === "quit" || controller.signal.aborted) {
        return;
      }
      session.setOffline();
      client.close();
      const reconnected = await reconnectProcess(
        configPath,
        root,
        controller.signal,
        exactSource ? { exactSource: true } : {}
      );
      if (reconnected === undefined) {
        return;
      }
      ({ client } = reconnected);
      session.reconnect(client, reconnected.attached);
      await session.refresh();
      await session.refreshList().catch(() => undefined);
    }
  } finally {
    session?.close();
    client.close();
  }
}

function describeState(summary: WorkspaceSummary): string {
  return summary.error === undefined
    ? `workspace ${summary.state}`
    : `workspace ${summary.state}: ${summary.error}`;
}

interface SessionSnapshot extends DashboardSnapshot {
  readonly placeholder?: boolean;
}

function placeholderSnapshot(
  summary: WorkspaceSummary,
  feed: DashboardSnapshot["feed"]
): SessionSnapshot {
  return {
    definitions: [],
    feed,
    mode: "live",
    placeholder: true,
    runs: [],
    status: describeState(summary),
    triggers: [],
    workspace: basename(summary.root),
    workspaceId: summary.id,
  };
}

function remoteSession(
  initialClient: MarblesClient,
  attached: WorkspaceSummary,
  terminal: Terminal,
  local: LocalState,
  wizardSetup: WizardAccess
) {
  const knowledge = bundledKnowledge();
  let client = initialClient;
  let offline = false;
  let workspaces: readonly WorkspaceSummary[] = [attached];
  let currentId = attached.id;
  let connection: WorkspaceConnection = client.workspace(attached);
  let lastSnapshot: SessionSnapshot | undefined;
  const subscriptions = new Map<string, () => void>();
  let gone: WorkspaceSummary | undefined;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let listTimer: ReturnType<typeof setInterval> | undefined;
  let refreshing = false;
  let refreshQueued = false;
  let listing = false;

  const current = (): WorkspaceSummary =>
    workspaces.find((summary) => summary.id === currentId) ?? gone ?? attached;

  const hosted = (): HostedWorkspace => {
    const summary = current();
    return {
      ...(summary.error === undefined ? {} : { error: summary.error }),
      loading: lastSnapshot?.placeholder,
      state: summary.state,
      workspaces,
    };
  };

  const render = (snapshot: DashboardSnapshot): void => {
    terminal.update(
      local.decorate(snapshot),
      current().config !== null,
      hosted()
    );
  };

  const publish = (snapshot: DashboardSnapshot): void => {
    lastSnapshot = snapshot;
    render(snapshot);
  };

  const republish = (): void => {
    const summary = current();
    if (offline) {
      render({
        ...(lastSnapshot ?? placeholderSnapshot(summary, [])),
        status: OFFLINE_STATUS,
      });
      return;
    }
    if (summary.state === "reloading" && lastSnapshot !== undefined) {
      render({ ...lastSnapshot, status: describeState(summary) });
      return;
    }
    publish(
      summary.state === "ready" && lastSnapshot !== undefined
        ? lastSnapshot
        : placeholderSnapshot(summary, lastSnapshot?.feed ?? [])
    );
  };

  const armFallback = (): void => {
    clearTimeout(fallbackTimer);
    fallbackTimer = undefined;
    if (listTimer === undefined || offline) {
      return;
    }
    const ms = lastSnapshot?.runs.some((run) => isActive(run.status))
      ? ACTIVE_REFRESH_MS
      : IDLE_REFRESH_MS;
    fallbackTimer = setTimeout(() => {
      fallbackTimer = undefined;
      refresh().catch(() => undefined);
    }, ms);
  };

  const upsert = (summary: WorkspaceSummary): void => {
    const index = workspaces.findIndex((item) => item.id === summary.id);
    workspaces =
      index === -1 ? [...workspaces, summary] : workspaces.with(index, summary);
  };

  const remember = (summary: WorkspaceSummary): void => {
    upsert(summary);
    if (summary.id === currentId) {
      republish();
      refresh().catch(() => undefined);
    }
  };

  const follow = (summary: WorkspaceSummary): void => {
    if (subscriptions.has(summary.id)) {
      return;
    }
    subscriptions.set(
      summary.id,
      client.subscribe(summary.id, {
        changed: () => {
          if (summary.id === currentId) {
            refresh().catch(() => undefined);
          }
        },
        generation: () => {
          if (summary.id === currentId) {
            refresh().catch(() => undefined);
            refreshList().catch(() => undefined);
          }
        },
        workspace: remember,
      })
    );
  };
  follow(attached);

  const settings = async (changes: SettingsChange): Promise<void> => {
    await local.save(changes);
    republish();
  };

  const connectActions = (): void => {
    const bound = connection;
    terminal.connect({
      inventory: clientInventory(client, currentId),
      media: { open: openMedia, readImage },
      ...bound.actions,
      providerUsage: (options) => bound.providerUsage(options),
      rollSchedule: (key) => rollSchedule(bound, key),
      settings,
      switchWorkspace,
      wizard: wizardHost(
        bound,
        knowledge,
        wizardSetup(currentId === attached.id)
      ),
    });
  };

  const show = (summary: WorkspaceSummary): void => {
    currentId = summary.id;
    connection = client.workspace(summary);
    lastSnapshot = undefined;
    connectActions();
    republish();
  };

  function switchWorkspace(id: string): void {
    if (offline) {
      return;
    }
    const next = workspaces.find((item) => item.id === id);
    if (next && next.id !== currentId) {
      show(next);
      refresh().catch((error: unknown) => local.report(String(error), "error"));
    }
  }
  connectActions();

  const close = (): void => {
    refreshQueued = false;
    clearTimeout(fallbackTimer);
    clearInterval(listTimer);
    fallbackTimer = undefined;
    listTimer = undefined;
    for (const unsubscribe of subscriptions.values()) {
      unsubscribe();
    }
    subscriptions.clear();
  };

  async function refreshList(): Promise<void> {
    if (offline || listing) {
      return;
    }
    listing = true;
    try {
      const listed = await client.workspaces();
      if (offline) {
        return;
      }
      gone =
        listed.length === 0
          ? (gone ?? { ...current(), error: NO_WORKSPACE, state: "stopped" })
          : undefined;
      workspaces = listed;
      const listedIds = new Set(listed.map(({ id }) => id));
      for (const [id, unsubscribe] of subscriptions) {
        if (!listedIds.has(id)) {
          unsubscribe();
          subscriptions.delete(id);
        }
      }
      for (const summary of listed) {
        follow(summary);
      }
      const [first] = listed;
      if (first && !listed.some((summary) => summary.id === currentId)) {
        show(first);
        return;
      }
      republish();
    } finally {
      listing = false;
    }
  }

  async function pollSnapshot(): Promise<void> {
    const summary = current();
    if (summary.state !== "ready") {
      republish();
      return;
    }
    const polled = connection;
    try {
      const snapshot = await polled.snapshot();
      if (polled === connection && !offline) {
        publish(snapshot);
      }
    } catch (error) {
      if (polled !== connection || offline) {
        return;
      }
      publish({
        ...(lastSnapshot ?? placeholderSnapshot(summary, [])),
        status: String(error instanceof Error ? error.message : error),
      });
      await refreshList().catch(() => undefined);
    }
  }

  async function refresh(): Promise<void> {
    if (offline) {
      return;
    }
    if (refreshing) {
      refreshQueued = true;
      return;
    }
    refreshing = true;
    try {
      await pollSnapshot();
    } finally {
      refreshing = false;
      if (refreshQueued && !offline) {
        refreshQueued = false;
        refresh().catch(() => undefined);
      }
      armFallback();
    }
  }

  return {
    close,
    reconnect(nextClient: MarblesClient, summary: WorkspaceSummary): void {
      client = nextClient;
      offline = false;
      gone = undefined;
      upsert(summary);
      if (!workspaces.some((item) => item.id === currentId)) {
        currentId = summary.id;
      }
      connection = client.workspace(current());
      follow(current());
      connectActions();
    },
    refresh,
    refreshList,
    setOffline(): void {
      offline = true;
      close();
      republish();
    },
    startTimers(): void {
      listTimer ??= setInterval(() => {
        refreshList().catch(() => undefined);
      }, WORKSPACES_REFRESH_MS);
      armFallback();
    },
  };
}

const NO_WORKSPACE = "no workspace is attached to the Marbles process";
