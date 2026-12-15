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
import { openDashboard } from "~/tui/app";
import type { HostedWorkspace } from "~/tui/state/use-dashboard";
import { applyTheme } from "~/tui/theme";
import { createStarter } from "~/workspace/create";
import { Diagnostics } from "~/workspace/diagnostics";
import { findWorkspace, recordedWorkspace } from "~/workspace/open";
import {
  applyProviderSettingAction,
  discoverProviderSetup,
  loadProviderSettings,
} from "~/workspace/provider-setup";
import type { SetupDraft } from "~/workspace/templates";
import { clientInventory } from "./client-inventory";

const ACTIVE_REFRESH_MS = 500;
const IDLE_REFRESH_MS = 2000;
const WORKSPACES_REFRESH_MS = 3000;
const OFFLINE_STATUS = "daemon offline — reconnecting...";

type Terminal = Awaited<ReturnType<typeof openDashboard>>;

export async function runInteractive(args: GlobalFlags): Promise<void> {
  const controller = new AbortController();
  const local = localState(args);
  const onboarding = await onboardingFor(args, local);
  const terminal = await openDashboard(basename(onboarding.root), controller);
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await runRemote(terminal, controller, local, onboarding);
  } catch (error) {
    process.exitCode = 1;
    if (!controller.signal.aborted) {
      await terminal.failure(error);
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

async function onboardingFor(args: GlobalFlags, local: LocalState) {
  const { configPath, workspace, config } = findWorkspace(args);
  const path = settingsPath(args.state);
  const { settings, problem } = loadSettings(path);
  const [recorded, providers] = await Promise.all([
    recordedWorkspace(args, workspace.id),
    discoverProviderSetup({
      recheck: true,
      state: args.state,
      workspace,
    }),
  ]);
  const firstSetup =
    providers.offered.some(
      ({ id }) => !settings.dismissedProviderOffers?.includes(id)
    ) || !(providers.configured || settings.providerSetupComplete);
  const failedSettingsWithoutOffers =
    problem !== undefined &&
    recorded !== undefined &&
    providers.offered.length === 0;
  const reviewFirstSetup = firstSetup && !failedSettingsWithoutOffers;
  return {
    async completeProviders(useDetected: boolean) {
      if (useDetected) {
        const result = await providers.save();
        if (result.conflict) {
          throw new Error(result.message);
        }
      } else {
        try {
          saveSettings(path, {
            dismissedProviderOffers: [
              ...new Set([
                ...(settings.dismissedProviderOffers ?? []),
                ...providers.offered.map(({ id }) => id),
              ]),
            ],
            providerSetupComplete: true,
          });
        } catch (error) {
          local.report(
            `[settings] could not record provider setup: ${String(error)}`,
            "warn"
          );
        }
      }
    },
    configPath,
    exactSource: args.sourceExplicit === true,
    hasSource: config !== null,
    providers: reviewFirstSetup ? providers : undefined,
    root: workspace.root,
    workspaceSetup:
      reviewFirstSetup ||
      recorded === undefined ||
      (recorded.config !== null && config === null),
  };
}

async function runRemote(
  terminal: Terminal,
  controller: AbortController,
  local: LocalState,
  onboarding: Awaited<ReturnType<typeof onboardingFor>>
): Promise<void> {
  const {
    configPath,
    exactSource,
    root,
    providers,
    hasSource,
    workspaceSetup,
  } = onboarding;
  if (
    providers &&
    !(await terminal.reviewProviders(
      root,
      providers,
      onboarding.completeProviders
    ))
  ) {
    return;
  }
  let setup: SetupDraft | undefined;
  if (workspaceSetup) {
    if (hasSource) {
      await terminal.welcome(configPath, root);
    } else {
      await terminal.onboard(configPath, root, async (draft) => {
        await createStarter(configPath, draft);
        setup = draft;
      });
    }
  }
  if (controller.signal.aborted) {
    return;
  }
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
    session = remoteSession(client, attached, terminal, local);
    await session.refresh();
    if (!(await terminal.entry)) {
      return;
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
  local: LocalState
) {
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
