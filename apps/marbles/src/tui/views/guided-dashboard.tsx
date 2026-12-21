import { useKeyboard } from "@opentui/react";
import { type ComponentProps, useCallback, useMemo, useState } from "react";
import type { SetupSection, SetupSnapshot } from "~/setup/types";
import { type WizardOpener, wizardContextFor } from "~/tui/state/wizard";
import { DashboardView } from "~/tui/views/dashboard";
import { WizardOverlay } from "~/tui/views/wizard";
import type { WizardContext } from "~/wizard/context";
import type { WizardKnowledgeSource } from "~/wizard/knowledge";
import type { WizardEffects } from "~/wizard/proposals";

export interface WizardHost {
  readonly effects: WizardEffects;
  readonly knowledge: WizardKnowledgeSource;
  readonly setup?: SetupSnapshot;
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

export function GuidedDashboard({
  wizard: host,
  ...props
}: GuidedDashboardProps) {
  const [context, setContext] = useState<WizardContext>();
  const close = useCallback(() => setContext(undefined), []);
  const effects = useMemo(
    () => host && closingFirst(host.effects, close),
    [host, close]
  );
  useKeyboard((key) => {
    if (context !== undefined && key.ctrl && key.name === "c") {
      key.preventDefault();
      close();
    }
  });
  const open: WizardOpener | undefined =
    host &&
    ((request) =>
      setContext(
        wizardContextFor(request, {
          ...(props.hosted === undefined ? {} : { hosted: props.hosted }),
          ...(host.setup === undefined ? {} : { setup: host.setup }),
          snapshot: props.snapshot,
        })
      ));
  return (
    <>
      <DashboardView
        {...props}
        onOpenWizard={open}
        paused={context !== undefined}
      />
      {context !== undefined && host !== undefined && (
        <WizardOverlay
          context={context}
          effects={effects}
          knowledge={host.knowledge}
          onClose={close}
        />
      )}
    </>
  );
}
