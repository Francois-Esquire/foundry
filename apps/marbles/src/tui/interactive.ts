import { basename } from "node:path";
import type { GlobalFlags } from "~/cli/context";
import { loadSettings, saveSettings, settingsPath } from "~/cli/settings";
import { openMedia, readImage } from "~/host/media";
import { layout } from "~/layout";
import type { WorkspaceConnection, WorkspaceSummary } from "~/model/connection";
import type { DashboardSnapshot } from "~/model/dashboard";
import type { LogEntry } from "~/model/log";
import type { ProviderSettingSnapshot, SettingsChange } from "~/model/settings";
import type { MarblesClient } from "~/process/client";
import { connect } from "~/process/client";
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

const REFRESH_MS = 200;
const WORKSPACES_REFRESH_MS = 3000;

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

function every(
  ms: number,
  signal: AbortSignal,
  work: () => Promise<void>
): () => void {
  let updating = false;
  const timer = setInterval(() => {
    if (updating || signal.aborted) {
      return;
    }
    updating = true;
    work()
      .catch(() => undefined)
      .finally(() => {
        updating = false;
      });
  }, ms);
  return () => clearInterval(timer);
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
  const { configPath, root, providers, hasSource, workspaceSetup } = onboarding;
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
  const client = await connect({
    layout: layout(),
  });
  try {
    if (controller.signal.aborted) {
      return;
    }
    const attached = await client.attach(configPath, { root, setup });
    if (controller.signal.aborted) {
      return;
    }
    await local.refreshProviders();
    const session = remoteSession(client, attached, terminal, local);
    await session.refresh();
    if (!(await terminal.entry)) {
      return;
    }
    const stopRefresh = every(REFRESH_MS, controller.signal, session.refresh);
    const stopListing = every(
      WORKSPACES_REFRESH_MS,
      controller.signal,
      session.refreshList
    );
    try {
      const aborted = new Promise<"quit">((resolve) =>
        controller.signal.addEventListener("abort", () => resolve("quit"), {
          once: true,
        })
      );
      const gone = client.closed.then(() => "gone" as const);
      if ((await Promise.race([aborted, gone])) === "gone") {
        throw new Error(
          "the Marbles process stopped; run marbles to start it again"
        );
      }
    } finally {
      stopRefresh();
      stopListing();
      session.close();
    }
  } finally {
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
  client: MarblesClient,
  attached: WorkspaceSummary,
  terminal: Terminal,
  local: LocalState
) {
  let workspaces: readonly WorkspaceSummary[] = [attached];
  let currentId = attached.id;
  let connection: WorkspaceConnection = client.workspace(attached);
  let lastSnapshot: SessionSnapshot | undefined;
  const subscriptions = new Map<string, () => void>();
  let gone: WorkspaceSummary | undefined;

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

  const publish = (snapshot: DashboardSnapshot): void => {
    lastSnapshot = snapshot;
    terminal.update(
      local.decorate(snapshot),
      current().config !== null,
      hosted()
    );
  };

  const republish = (): void => {
    const summary = current();
    publish(
      summary.state === "ready" && lastSnapshot
        ? lastSnapshot
        : placeholderSnapshot(summary, lastSnapshot?.feed ?? [])
    );
  };

  const remember = (summary: WorkspaceSummary): void => {
    const index = workspaces.findIndex((item) => item.id === summary.id);
    workspaces =
      index === -1 ? [...workspaces, summary] : workspaces.with(index, summary);
    if (summary.id === currentId) {
      republish();
    }
  };

  const follow = (summary: WorkspaceSummary): void => {
    if (subscriptions.has(summary.id)) {
      return;
    }
    subscriptions.set(
      summary.id,
      client.subscribe(summary.id, { workspace: remember })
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
    const next = workspaces.find((item) => item.id === id);
    if (next && next.id !== currentId) {
      show(next);
      refresh().catch((error: unknown) => local.report(String(error), "error"));
    }
  }
  connectActions();

  async function refreshList(): Promise<void> {
    const listed = await client.workspaces();
    if (listed.length === 0) {
      gone ??= { ...current(), error: NO_WORKSPACE, state: "stopped" };
    } else {
      gone = undefined;
    }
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
  }

  async function refresh(): Promise<void> {
    const summary = current();
    if (summary.state !== "ready") {
      republish();
      return;
    }
    const polled = connection;
    try {
      const snapshot = await polled.snapshot();
      if (polled === connection) {
        publish(snapshot);
      }
    } catch (error) {
      if (polled !== connection) {
        return;
      }
      publish({
        ...(lastSnapshot ?? placeholderSnapshot(summary, [])),
        status: String(error instanceof Error ? error.message : error),
      });
      await refreshList();
    }
  }

  return {
    close(): void {
      for (const unsubscribe of subscriptions.values()) {
        unsubscribe();
      }
      subscriptions.clear();
    },
    refresh,
    refreshList,
  };
}

const NO_WORKSPACE = "no workspace is attached to the Marbles process";
