import { useKeyboard } from "@opentui/react";
import {
  type ComponentProps,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import type { JsonValue } from "~/model/json";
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
}

type GuidedDashboardProps = ComponentProps<typeof DashboardView> & {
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
  wizard: host,
  ...props
}: GuidedDashboardProps) {
  const { hosted: workspace, snapshot } = props;
  const [request, setRequest] = useState<WizardRequest>();
  const [revision, setRevision] = useState(0);
  const close = useCallback(() => setRequest(undefined), []);
  const changed = useCallback(() => setRevision((count) => count + 1), []);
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
  const effects = useMemo(
    () =>
      host && controlled
        ? hosted(host.effects, close, changed, ready, input)
        : NO_EFFECTS,
    [host, controlled, close, changed, ready, input]
  );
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
    if (request !== undefined && key.ctrl && key.name === "c") {
      key.preventDefault();
      close();
    }
  });
  return (
    <>
      <DashboardView
        {...props}
        onOpenWizard={host && setRequest}
        paused={request !== undefined}
      />
      {opening !== undefined && host !== undefined && (
        <WizardOverlay
          context={opening.context}
          effects={effects}
          knowledge={host.knowledge}
          onClose={close}
        />
      )}
    </>
  );
}
