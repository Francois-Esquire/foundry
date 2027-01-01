import type { WorkspaceConnection } from "~/model/connection";
import type { SetupSection, SetupSnapshot } from "~/setup/types";
import type { WizardHost } from "~/tui/views/guided-dashboard";
import type { SetupHubActions } from "~/tui/views/setup";
import { connectionAssistant } from "~/wizard/assistant";
import type { WizardKnowledgeSource } from "~/wizard/knowledge";
import type { WizardEffects } from "~/wizard/proposals";

export interface WizardSetupAccess {
  readonly hub: Pick<
    SetupHubActions,
    "applyDetectedProviders" | "startClaudeSandboxLogin"
  >;
  readonly openSetup: (section: SetupSection) => void;
  readonly refresh: () => Promise<void>;
  readonly setup: () => SetupSnapshot;
}

function setupEffects({
  hub,
  openSetup,
  refresh,
}: WizardSetupAccess): WizardEffects {
  return {
    async enableProviders(scope, providers) {
      const message = await hub.applyDetectedProviders(scope, providers);
      await refresh();
      return message;
    },
    openSetup,
  };
}

export function wizardHost(
  connection: Pick<
    WorkspaceConnection,
    "cancelRun" | "dispatchAgent" | "dispatchWorkflow" | "getRun"
  >,
  knowledge: WizardKnowledgeSource,
  access?: WizardSetupAccess
): WizardHost {
  return {
    effects: {
      askAgent: connectionAssistant(connection, { knowledge }),
      async launch(name, input) {
        const { runId } = await connection.dispatchWorkflow(
          name,
          input === undefined ? {} : input
        );
        return `Started ${name} · run ${runId}`;
      },
      ...(access === undefined ? {} : setupEffects(access)),
    },
    knowledge,
    ...(access === undefined
      ? {}
      : {
          refreshSetup: access.refresh,
          setup: access.setup,
          ...(access.hub.startClaudeSandboxLogin === undefined
            ? {}
            : { startClaudeSandboxLogin: access.hub.startClaudeSandboxLogin }),
        }),
  };
}
