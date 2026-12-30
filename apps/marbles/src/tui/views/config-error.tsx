import { useKeyboard } from "@opentui/react";
import { useCallback, useMemo, useState } from "react";
import { SetupFlow } from "~/components/layouts/setup-flow";
import { Action } from "~/components/ui/action";
import { Text } from "~/components/ui/text";
import type { SetupSnapshot } from "~/setup/types";
import { WizardView } from "~/tui/views/wizard";
import type { WizardContext } from "~/wizard/context";
import { envSecrets, redact } from "~/wizard/redact";

const CLOSE_KEYS = new Set(["q", "return", "enter"]);
const NO_SECRETS: readonly string[] = [];

export function ConfigErrorView({
  message,
  onClose,
  secrets = NO_SECRETS,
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
  const known = useMemo(() => [...secrets, ...envSecrets()], [secrets]);
  const shown = useMemo(() => redact(message, known), [message, known]);
  const context = useMemo<WizardContext>(
    () => ({
      kind: "config-error",
      message: shown,
      ...(setup === undefined ? {} : { setup }),
      ...(workspace === undefined ? {} : { workspace }),
    }),
    [shown, setup, workspace]
  );
  useKeyboard((key) => {
    if (key.ctrl && key.name === "c") {
      onClose();
      return;
    }
    if (!guided && (CLOSE_KEYS.has(key.name) || key.name === "escape")) {
      onClose();
    }
  });
  return (
    <SetupFlow
      footer={
        guided ? undefined : (
          <Action
            label="Enter · Close and fix module"
            onAction={onClose}
            value="close"
          />
        )
      }
      title="Marbles could not load"
    >
      {guided ? (
        <WizardView context={context} onClose={dismiss} secrets={secrets} />
      ) : (
        <Text>{shown}</Text>
      )}
    </SetupFlow>
  );
}
