import { useKeyboard } from "@opentui/react";
import {
  type ComponentProps,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import {
  ClaudeSandboxLoginDialog,
  type StartClaudeLogin,
} from "~/components/blocks/claude-login-dialog";
import type { JsonValue } from "~/model/json";
import type { SettingsChange } from "~/model/settings";
import type { SetupScope, SetupSection, SetupSnapshot } from "~/setup/types";
import { type WizardRequest, wizardOpening } from "~/tui/state/wizard";
import { DashboardView } from "~/tui/views/dashboard";
import { WizardOverlay } from "~/tui/views/wizard";
import type { WizardKnowledgeSource } from "~/wizard/knowledge";
import type { WizardEffects } from "~/wizard/proposals";

export interface WizardHost {
  readonly effects: WizardEffects;
  readonly knowledge: WizardKnowledgeSource;
  readonly refreshSetup?: () => Promise<void>;
  readonly setup?: () => SetupSnapshot;
  readonly startClaudeSandboxLogin?: StartClaudeLogin;
}

type GuidedDashboardProps = ComponentProps<typeof DashboardView> & {
  readonly onClaudeSandboxLoginComplete?: (message: string) => Promise<void>;
  readonly startClaudeSandboxLogin?: StartClaudeLogin;
  readonly wizard?: WizardHost;
};

const NO_EFFECTS: WizardEffects = {};

function hosted(
  effects: WizardEffects,
  close: () => void,
  changed: () => void,
  ready: boolean,
  input: JsonValue | undefined
): WizardEffects {
  const { askAgent, enableProviders, launch, openSetup, ...rest } = effects;
  return {
    ...rest,
    ...(ready && askAgent !== undefined ? { askAgent } : {}),
    ...(ready && launch !== undefined
      ? { launch: (name: string) => launch(name, input) }
      : {}),
    ...(enableProviders === undefined
      ? {}
      : {
          enableProviders: async (scope: SetupScope, providers) => {
            const message = await enableProviders(scope, providers);
            changed();
            return message;
          },
        }),
    ...(openSetup === undefined
      ? {}
      : {
          openSetup: (section: SetupSection) => {
            close();
            openSetup(section);
          },
        }),
  };
}

export function GuidedDashboard({
  onClaudeSandboxLoginComplete,
  startClaudeSandboxLogin: directStartClaudeLogin,
  wizard: host,
  ...props
}: GuidedDashboardProps) {
  const { hosted: workspace, onSettings, snapshot } = props;
  const [request, setRequest] = useState<WizardRequest>();
  const [revision, setRevision] = useState(0);
  const [pendingClaudeLogin, setPendingClaudeLogin] = useState<{
    readonly providerId?: string;
    readonly reject?: (error: Error) => void;
    readonly resolve?: (message: string) => void;
  }>();
  const startClaudeLogin =
    directStartClaudeLogin ?? host?.startClaudeSandboxLogin;
  const close = useCallback(() => setRequest(undefined), []);
  const changed = useCallback(() => setRevision((count) => count + 1), []);
  const handleClaudeLoginComplete = useCallback(
    (message: string) => {
      const current = pendingClaudeLogin;
      setPendingClaudeLogin(undefined);
      const refresh = async () => {
        await onClaudeSandboxLoginComplete?.(message);
        await host?.refreshSetup?.().catch(() => undefined);
        changed();
      };
      refresh().then(
        () => current?.resolve?.(message),
        () => current?.resolve?.(message)
      );
    },
    [changed, host, onClaudeSandboxLoginComplete, pendingClaudeLogin]
  );
  const handleClaudeLoginCancel = useCallback(() => {
    const current = pendingClaudeLogin;
    setPendingClaudeLogin(undefined);
    current?.reject?.(new Error("Claude Code sandbox sign-in was cancelled."));
  }, [pendingClaudeLogin]);
  const wrappedSettings = useMemo(() => {
    if (!onSettings) {
      return;
    }
    return async (changes: SettingsChange): Promise<void> => {
      if (
        changes.providerAction?.kind === "sandbox-login" &&
        startClaudeLogin !== undefined
      ) {
        const providerId = changes.providerAction.id;
        await new Promise<string>((resolve, reject) => {
          setPendingClaudeLogin({ providerId, reject, resolve });
        }).catch(() => undefined);
        return;
      }
      await onSettings(changes);
    };
  }, [onSettings, startClaudeLogin]);
  const setup = useMemo(
    () => host?.setup?.(),
    [host, request, revision, snapshot.settings]
  );
  const opening = useMemo(
    () =>
      request &&
      wizardOpening(request, {
        ...(workspace === undefined ? {} : { hosted: workspace }),
        ...(setup === undefined ? {} : { setup }),
        snapshot,
      }),
    [request, setup, snapshot, workspace]
  );
  const controlled = opening?.controlled === true;
  const ready = workspace === undefined || workspace.state === "ready";
  const input = opening?.input;
  const effects = useMemo(() => {
    if (!(host && controlled)) {
      return NO_EFFECTS;
    }
    const base = hosted(host.effects, close, changed, ready, input);
    if (startClaudeLogin === undefined) {
      return base;
    }
    return {
      ...base,
      loginClaudeSandbox: (providerId?: string) =>
        new Promise<string>((resolve, reject) => {
          setPendingClaudeLogin({
            ...(providerId === undefined ? {} : { providerId }),
            reject,
            resolve,
          });
        }),
    };
  }, [host, controlled, close, changed, ready, input, startClaudeLogin]);
  useEffect(() => {
    if (request === undefined || !controlled || !host?.refreshSetup) {
      return;
    }
    let live = true;
    host.refreshSetup().then(
      () => {
        if (live) {
          changed();
        }
      },
      () => undefined
    );
    return () => {
      live = false;
    };
  }, [host, request, controlled, changed]);
  useKeyboard((key) => {
    if (
      pendingClaudeLogin === undefined &&
      request !== undefined &&
      key.ctrl &&
      key.name === "c"
    ) {
      key.preventDefault();
      close();
    }
  });
  return (
    <>
      <DashboardView
        {...props}
        onOpenWizard={host && setRequest}
        onSettings={wrappedSettings}
        paused={request !== undefined || pendingClaudeLogin !== undefined}
      />
      {opening !== undefined && host !== undefined && (
        <WizardOverlay
          active={pendingClaudeLogin === undefined}
          context={opening.context}
          effects={effects}
          knowledge={host.knowledge}
          onClose={close}
        />
      )}
      {pendingClaudeLogin !== undefined && startClaudeLogin !== undefined && (
        <ClaudeSandboxLoginDialog
          onCancel={handleClaudeLoginCancel}
          onComplete={handleClaudeLoginComplete}
          {...(pendingClaudeLogin.providerId === undefined
            ? {}
            : { providerId: pendingClaudeLogin.providerId })}
          startLogin={startClaudeLogin}
        />
      )}
    </>
  );
}
