import { useKeyboard } from "@opentui/react";
import { useCallback, useMemo, useState } from "react";
import { SetupFlow } from "~/components/layouts/setup-flow";
import { Action } from "~/components/ui/action";
import { Text } from "~/components/ui/text";
import type { SetupSnapshot } from "~/setup/types";
import { WizardView } from "~/tui/views/wizard";
import type { WizardContext } from "~/wizard/context";
import { redact } from "~/wizard/redact";

const CLOSE_KEYS = new Set(["q", "return", "enter"]);

export function ConfigErrorView({
  message,
  onClose,
  secrets,
  setup,
  workspace,
}: {
  readonly message: string;
  readonly onClose: () => void;
  readonly secrets?: readonly string[];
  readonly setup?: SetupSnapshot;
  readonly workspace?: string;
}) {
  const [guided, setGuided] = useState(true);
  const dismiss = useCallback(() => setGuided(false), []);
  const context = useMemo<WizardContext>(
    () => ({
      kind: "config-error",
      message,
      ...(setup === undefined ? {} : { setup }),
      ...(workspace === undefined ? {} : { workspace }),
    }),
    [message, setup, workspace]
  );
  useKeyboard((key) => {
    if (
      CLOSE_KEYS.has(key.name) ||
      (key.ctrl && key.name === "c") ||
      (!guided && key.name === "escape")
    ) {
      onClose();
    }
  });
  return (
    <SetupFlow
      footer={
        <Action
          label="Enter · Close and fix module"
          onAction={onClose}
          value="close"
        />
      }
      title="Marbles could not load"
    >
      {guided ? (
        <WizardView
          context={context}
          onClose={dismiss}
          {...(secrets === undefined ? {} : { secrets })}
        />
      ) : (
        <Text>{redact(message, secrets)}</Text>
      )}
    </SetupFlow>
  );
}
