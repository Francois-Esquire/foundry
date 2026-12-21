import { createCliRenderer } from "@opentui/core";
import { createRoot } from "@opentui/react";
import {
  createElement,
  type ReactNode,
  useState,
  useSyncExternalStore,
} from "react";
import { theme } from "~/components/ui/theme";
import type { SettingsChange } from "~/model/settings";
import type { SetupSnapshot } from "~/setup/types";
import type { ProviderUsageLoader } from "~/tui/hooks/use-provider-usage";
import type { DashboardSnapshot } from "~/tui/state/dashboard-model";
import type { Launcher, RunActions } from "~/tui/state/run-actions";
import { summarizeConfig } from "~/tui/state/splash-model";
import type { HostedWorkspace } from "~/tui/state/use-dashboard";
import type { AnswerHandler } from "~/tui/state/use-feed";
import { ConfigErrorView } from "~/tui/views/config-error";
import { DashboardView } from "~/tui/views/dashboard";
import { OnboardingView } from "~/tui/views/onboarding";
import {
  ProviderOnboarding,
  WorkspaceWelcome,
} from "~/tui/views/onboarding-intro";
import {
  type OnboardingResult,
  OnboardingWizardView,
} from "~/tui/views/onboarding-wizard";
import { type SetupHubActions, SetupHubView } from "~/tui/views/setup";
import { SplashView } from "~/tui/views/splash";
import type { discoverProviderSetup } from "~/workspace/provider-setup";
import type { SetupDraft } from "~/workspace/templates";
import type { ThreadMedia } from "./hooks/use-thread-images";
import type { InventoryLoader } from "./state/control-room/inventory";
import type { ActivityHistory } from "./state/control-room/use-activity";

const ROUTINE_STATUS = new Set([
  "Ready · no triggers configured",
  "Watching triggers",
]);

interface HostActions {
  readonly answer: AnswerHandler;
  readonly inventory?: InventoryLoader;
  readonly launch: Launcher;
  readonly media?: ThreadMedia;
  readonly providerUsage?: ProviderUsageLoader;
  readonly rollSchedule?: (key: string) => Promise<void>;
  readonly runs: RunActions;
  readonly settings?: (changes: SettingsChange) => Promise<void>;
  readonly switchWorkspace?: (id: string) => void;
}

interface FailureContext {
  readonly setup?: SetupSnapshot;
  readonly workspace?: string;
}

interface Screen {
  readonly entered: boolean;
  readonly error?: string;
  readonly failure?: FailureContext;
  readonly hasConfig: boolean;
  readonly host?: HostActions;
  readonly hosted?: HostedWorkspace;
  readonly setup?: ReactNode;
  readonly snapshot?: DashboardSnapshot;
}
interface ScreenStore {
  getSnapshot(): Screen;
  subscribe(listener: () => void): () => void;
}

function DashboardApp({
  store,
  workspace,
  onEnter,
  onClose,
}: {
  readonly store: ScreenStore;
  readonly workspace: string;
  readonly onEnter: () => void;
  readonly onClose: () => void;
}) {
  const { entered, snapshot, setup, error, failure, hasConfig, host, hosted } =
    useSyncExternalStore(store.subscribe, store.getSnapshot);
  const [activityHistory] = useState<ActivityHistory>(() => new Map());
  const [workspaceRail, setWorkspaceRail] = useState(false);
  if (error) {
    return <ConfigErrorView message={error} onClose={onClose} {...failure} />;
  }
  if (setup) {
    return setup;
  }
  if (entered && snapshot) {
    return (
      <DashboardView
        actions={host?.runs}
        activityHistory={activityHistory}
        hosted={hosted}
        inventory={host?.inventory}
        key={snapshot.workspaceId ?? snapshot.workspace}
        media={host?.media}
        onAnswer={host?.answer}
        onClose={onClose}
        onLaunch={host?.launch}
        onProviderUsage={host?.providerUsage}
        onRollSchedule={host?.rollSchedule}
        onSettings={host?.settings}
        onSwitchWorkspace={host?.switchWorkspace}
        onWorkspaceRail={setWorkspaceRail}
        snapshot={snapshot}
        toolbar={
          ROUTINE_STATUS.has(snapshot.status) ? undefined : (
            <text fg={theme.colors.mutedForeground} wrapMode="none">
              {snapshot.status}
            </text>
          )
        }
        workspaceRail={workspaceRail}
      />
    );
  }
  return (
    <SplashView
      onClose={onClose}
      onEnter={onEnter}
      state={
        snapshot
          ? { counts: summarizeConfig(snapshot), hasConfig, status: "ready" }
          : { status: "loading" }
      }
      workspace={snapshot?.workspace ?? workspace}
    />
  );
}

export async function openDashboard(
  workspace: string,
  controller: AbortController
) {
  const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    exitSignals: [],
  });
  const listeners = new Set<() => void>();
  let screen: Screen = { entered: false, hasConfig: false };
  const store: ScreenStore = {
    getSnapshot: () => screen,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  function publish(next: Screen) {
    if (controller.signal.aborted) {
      return;
    }
    screen = next;
    for (const listener of listeners) {
      listener();
    }
  }
  let finish: (entered: boolean) => void = () => undefined;
  const entry = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  let closed = false;
  const actions = {
    close() {
      if (closed) {
        return;
      }
      closed = true;
      controller.abort();
      finish(false);
      renderer.destroy();
    },
    enter() {
      if (!screen.snapshot || controller.signal.aborted) {
        return;
      }
      publish({ ...screen, entered: true });
      finish(true);
    },
  };
  controller.signal.addEventListener("abort", actions.close, { once: true });
  renderer.once("destroy", () => {
    controller.signal.removeEventListener("abort", actions.close);
    controller.abort();
    finish(false);
    listeners.clear();
  });
  createRoot(renderer).render(
    <DashboardApp
      onClose={actions.close}
      onEnter={actions.enter}
      store={store}
      workspace={workspace}
    />
  );
  function showSetup(
    render: (finish: (completed: boolean) => void) => ReactNode
  ): Promise<boolean> {
    if (controller.signal.aborted) {
      return Promise.resolve(false);
    }
    return new Promise((resolve) => {
      const abort = () => resolve(false);
      controller.signal.addEventListener("abort", abort, { once: true });
      const finishSetup = (completed: boolean) => {
        controller.signal.removeEventListener("abort", abort);
        publish({ ...screen, setup: undefined });
        resolve(completed);
      };
      publish({ ...screen, setup: render(finishSetup) });
    });
  }
  return {
    close: actions.close,
    connect(host: HostActions) {
      publish({ ...screen, host });
    },
    entry,
    async failure(error: unknown, context?: FailureContext) {
      publish({
        ...screen,
        error: String(error),
        ...(context === undefined ? {} : { failure: context }),
        setup: undefined,
      });
      if (!controller.signal.aborted) {
        await new Promise<void>((resolve) =>
          controller.signal.addEventListener("abort", () => resolve(), {
            once: true,
          })
        );
      }
    },
    onboard(
      path: string,
      root: string,
      create: (draft: SetupDraft) => Promise<void>
    ): Promise<boolean> {
      return showSetup((finishSetup) =>
        createElement(OnboardingView, {
          onClose: actions.close,
          onCreate: async (draft: SetupDraft) => {
            await create(draft);
            finishSetup(true);
          },
          onSkip: () => finishSetup(false),
          path,
          workspace: root,
        })
      );
    },
    onboardWizard(options: {
      readonly actions: SetupHubActions;
      readonly initialSnapshot: SetupSnapshot;
    }): Promise<{ readonly completed: boolean } & OnboardingResult> {
      let outcome: OnboardingResult = {};
      return showSetup((finishSetup) =>
        createElement(OnboardingWizardView, {
          actions: options.actions,
          initialSnapshot: options.initialSnapshot,
          onClose: actions.close,
          onDone: (result: OnboardingResult) => {
            outcome = result;
            finishSetup(true);
          },
        })
      ).then((completed) => ({ completed, ...outcome }));
    },
    reviewProviders(
      root: string,
      review: Awaited<ReturnType<typeof discoverProviderSetup>>,
      confirm: (useDetected: boolean) => Promise<void>
    ): Promise<boolean> {
      return showSetup((finishSetup) =>
        createElement(ProviderOnboarding, {
          onClose: actions.close,
          onContinue: async (useDetected: boolean) => {
            await confirm(useDetected);
            finishSetup(true);
          },
          review,
          workspace: root,
        })
      );
    },
    setupHub(options: {
      readonly actions: SetupHubActions;
      readonly initialSnapshot: SetupSnapshot;
      readonly mode: "onboarding" | "standalone";
    }): Promise<{
      readonly completed: boolean;
      readonly createdDraft?: SetupDraft;
    }> {
      let createdDraft: SetupDraft | undefined;
      return showSetup((finishSetup) =>
        createElement(SetupHubView, {
          actions: options.actions,
          initialSnapshot: options.initialSnapshot,
          mode: options.mode,
          onClose: actions.close,
          onDone: (result: { readonly createdDraft?: SetupDraft }) => {
            ({ createdDraft } = result);
            finishSetup(true);
          },
        })
      ).then((completed) => ({
        completed,
        ...(createdDraft === undefined ? {} : { createdDraft }),
      }));
    },
    update(
      snapshot: DashboardSnapshot,
      hasConfig: boolean,
      hosted?: HostedWorkspace
    ) {
      publish({ ...screen, hasConfig, hosted, snapshot });
    },
    welcome(path: string, root: string): Promise<boolean> {
      return showSetup((finishSetup) =>
        createElement(WorkspaceWelcome, {
          onClose: actions.close,
          onContinue: async () => finishSetup(true),
          path,
          workspace: root,
        })
      );
    },
  };
}
