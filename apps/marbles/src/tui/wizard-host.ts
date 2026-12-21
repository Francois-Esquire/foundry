import type { WorkspaceConnection } from "~/model/connection";
import { starterFor } from "~/setup/starters";
import type { SetupSection, SetupSnapshot } from "~/setup/types";
import type { WizardHost } from "~/tui/views/guided-dashboard";
import type { SetupHubActions } from "~/tui/views/setup";
import { connectionAssistant } from "~/wizard/assistant";
import type { WizardKnowledgeSource } from "~/wizard/knowledge";
import type { WizardEffects } from "~/wizard/proposals";

export interface WizardSetupAccess {
  readonly hub: SetupHubActions;
  readonly openSetup: (section: SetupSection) => void;
  readonly refresh: () => Promise<void>;
  readonly setup: () => SetupSnapshot;
}

function setupEffects({
  hub,
  openSetup,
  refresh,
}: WizardSetupAccess): WizardEffects {
  const thenRefresh = async (work: Promise<string>) => {
    const message = await work;
    await refresh();
    return message;
  };
  return {
    createStarter: (kind) =>
      thenRefresh(hub.scaffoldWorkspace(starterFor(kind).draft, kind)),
    enableProviders: (scope, providers) =>
      thenRefresh(hub.applyDetectedProviders(scope, providers)),
    installSkill: (scope) => thenRefresh(hub.installSkill(scope)),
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
      async launch(name) {
        const { runId } = await connection.dispatchWorkflow(name, {});
        return `Started ${name} · run ${runId}`;
      },
      ...(access === undefined ? {} : setupEffects(access)),
    },
    knowledge,
    ...(access === undefined ? {} : { setup: access.setup }),
  };
}
