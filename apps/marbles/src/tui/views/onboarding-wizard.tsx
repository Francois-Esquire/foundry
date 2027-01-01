import { useKeyboard } from "@opentui/react";
import { useCallback, useMemo, useState } from "react";
import { ClaudeSandboxLoginDialog } from "~/components/blocks/claude-login-dialog";
import { QuitDialog } from "~/components/blocks/quit-dialog";
import { SetupFlow } from "~/components/layouts/setup-flow";
import { theme } from "~/components/ui/theme";
import { type StarterKind, starterFor } from "~/setup/starters";
import type { SetupScope, SetupSection, SetupSnapshot } from "~/setup/types";
import { useQuitGuard } from "~/tui/hooks/use-quit-guard";
import { type SetupHubActions, SetupHubView } from "~/tui/views/setup";
import { WizardView } from "~/tui/views/wizard";
import type { WizardEffects } from "~/wizard/proposals";
import type { SetupDraft } from "~/workspace/templates";

export interface OnboardingResult {
  readonly createdDraft?: SetupDraft;
  readonly firstRun?: string;
}

export function OnboardingWizardView({
  actions,
  initialSnapshot,
  onClose,
  onDone,
}: {
  readonly actions: SetupHubActions;
  readonly initialSnapshot: SetupSnapshot;
  readonly onClose: () => void;
  readonly onDone: (result: OnboardingResult) => void;
}) {
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [manual, setManual] = useState<{ readonly section?: SetupSection }>();
  const [pendingClaudeLogin, setPendingClaudeLogin] = useState<{
    readonly providerId?: string;
    readonly reject: (error: Error) => void;
    readonly resolve: (message: string) => void;
  }>();
  const quit = useQuitGuard(onClose);
  const openManual = useCallback(
    (section?: SetupSection) =>
      setManual(section === undefined ? {} : { section }),
    []
  );
  const startAsItIs = useCallback(() => onDone({}), [onDone]);
  const refreshAfter = useCallback(
    async (work: () => Promise<string>) => {
      const message = await work();
      setSnapshot(await actions.refresh());
      return message;
    },
    [actions]
  );
  const effects = useMemo<WizardEffects>(
    () => ({
      async createStarter(kind: StarterKind) {
        const { draft } = starterFor(kind);
        const message = await actions.scaffoldWorkspace(draft, kind);
        onDone({
          ...(kind === "agent" ? { createdDraft: draft } : {}),
          firstRun: draft.name,
        });
        return message;
      },
      enableProviders: (scope: SetupScope, providers: readonly string[]) =>
        refreshAfter(() => actions.applyDetectedProviders(scope, providers)),
      installSkill: (scope: SetupScope) =>
        refreshAfter(() => actions.installSkill(scope)),
      ...(actions.startClaudeSandboxLogin === undefined
        ? {}
        : {
            loginClaudeSandbox: (providerId?: string) =>
              new Promise<string>((resolve, reject) => {
                setPendingClaudeLogin({
                  ...(providerId === undefined ? {} : { providerId }),
                  reject,
                  resolve,
                });
              }),
          }),
      openSetup: openManual,
    }),
    [actions, onDone, openManual, refreshAfter]
  );
  const handleClaudeLoginComplete = useCallback(
    (message: string) => {
      const current = pendingClaudeLogin;
      setPendingClaudeLogin(undefined);
      actions.refresh().then(
        (next) => {
          setSnapshot(next);
          current?.resolve(message);
        },
        () => current?.resolve(message)
      );
    },
    [actions, pendingClaudeLogin]
  );
  const handleClaudeLoginCancel = useCallback(() => {
    const current = pendingClaudeLogin;
    setPendingClaudeLogin(undefined);
    current?.reject(new Error("Claude Code sandbox sign-in was cancelled."));
  }, [pendingClaudeLogin]);
  const context = useMemo(
    () => ({ kind: "onboarding" as const, setup: snapshot }),
    [snapshot]
  );
  useKeyboard((key) => {
    if (
      pendingClaudeLogin !== undefined ||
      manual !== undefined ||
      quit.handleKey(key)
    ) {
      return;
    }
    if (key.name === "q") {
      quit.ask();
    }
    if (key.name === "m") {
      openManual();
    }
  });
  if (manual !== undefined) {
    return (
      <SetupHubView
        actions={actions}
        {...(manual.section === undefined
          ? {}
          : { initialSection: manual.section })}
        initialSnapshot={snapshot}
        mode="onboarding"
        onClose={onClose}
        onDone={onDone}
      />
    );
  }
  return (
    <SetupFlow
      footer={
        <text fg={theme.colors.mutedForeground}>
          Esc · start Marbles as it is · m · manual setup · q · quit
        </text>
      }
      overlay={
        pendingClaudeLogin !== undefined &&
        actions.startClaudeSandboxLogin !== undefined ? (
          <ClaudeSandboxLoginDialog
            onCancel={handleClaudeLoginCancel}
            onComplete={handleClaudeLoginComplete}
            {...(pendingClaudeLogin.providerId === undefined
              ? {}
              : { providerId: pendingClaudeLogin.providerId })}
            startLogin={actions.startClaudeSandboxLogin}
          />
        ) : (
          quit.quitting && (
            <QuitDialog onCancel={quit.cancel} onConfirm={onClose} />
          )
        )
      }
      title="Welcome"
    >
      <WizardView
        active={!(quit.quitting || pendingClaudeLogin !== undefined)}
        context={context}
        effects={effects}
        onClose={startAsItIs}
      />
    </SetupFlow>
  );
}
