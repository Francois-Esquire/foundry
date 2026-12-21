import { useKeyboard } from "@opentui/react";
import { type ComponentProps, useCallback, useMemo, useState } from "react";
import type { SetupSection, SetupSnapshot } from "~/setup/types";
import {
  type WizardOpener,
  type WizardOpening,
  wizardOpening,
} from "~/tui/state/wizard";
import { DashboardView } from "~/tui/views/dashboard";
import { WizardOverlay } from "~/tui/views/wizard";
import type { WizardKnowledgeSource } from "~/wizard/knowledge";
import type { WizardEffects } from "~/wizard/proposals";

export interface WizardHost {
  readonly effects: WizardEffects;
  readonly knowledge: WizardKnowledgeSource;
  readonly setup?: () => SetupSnapshot;
}

type GuidedDashboardProps = ComponentProps<typeof DashboardView> & {
  readonly wizard?: WizardHost;
};

function closingFirst(
  effects: WizardEffects,
  close: () => void
): WizardEffects {
  const { openSetup } = effects;
  return openSetup === undefined
    ? effects
    : {
        ...effects,
        openSetup: (section: SetupSection) => {
          close();
          openSetup(section);
        },
      };
}

function scoped(effects: WizardEffects, controlled: boolean): WizardEffects {
  if (controlled) {
    return effects;
  }
  const { launch: _launch, ...rest } = effects;
  return rest;
}

export function GuidedDashboard({
  wizard: host,
  ...props
}: GuidedDashboardProps) {
  const [opening, setOpening] = useState<WizardOpening>();
  const close = useCallback(() => setOpening(undefined), []);
  const controlled = opening?.controlled ?? true;
  const effects = useMemo(
    () => host && scoped(closingFirst(host.effects, close), controlled),
    [host, close, controlled]
  );
  useKeyboard((key) => {
    if (opening !== undefined && key.ctrl && key.name === "c") {
      key.preventDefault();
      close();
    }
  });
  const open: WizardOpener | undefined =
    host &&
    ((request) => {
      const setup = host.setup?.();
      setOpening(
        wizardOpening(request, {
          ...(props.hosted === undefined ? {} : { hosted: props.hosted }),
          ...(setup === undefined ? {} : { setup }),
          snapshot: props.snapshot,
        })
      );
    });
  return (
    <>
      <DashboardView
        {...props}
        onOpenWizard={open}
        paused={opening !== undefined}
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
