import type { SetupSnapshot } from "~/setup/types";

export function needsAutoSetup(snapshot: SetupSnapshot): boolean {
  const { providers, settingsProblem, workspace } = snapshot;
  const failedSettingsWithoutOffers =
    settingsProblem !== undefined &&
    workspace.recorded &&
    !providers.hasUnreviewedDetected;
  const needsProviderSetup =
    !(
      failedSettingsWithoutOffers ||
      providers.hasActiveProvider ||
      providers.configured
    ) &&
    (!providers.setupComplete || providers.hasUnreviewedDetected);
  const needsWorkspaceSetup =
    !workspace.hasSource &&
    (!workspace.recorded || workspace.recordedConfig !== null);
  return needsProviderSetup || needsWorkspaceSetup;
}
