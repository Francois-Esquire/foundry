import { toTimestamp } from "@foundry/lib/time";
import {
  ensureInstallation,
  type Installation,
  type InstallationId,
  installationIdSchema,
  type ModuleCommands,
  type ModuleVersion,
} from "@foundry/modules";

export function moduleInstallationId(moduleId: string): InstallationId {
  return installationIdSchema.parse(moduleId);
}

export function ensureModuleInstallation(
  store: ModuleCommands,
  version: ModuleVersion,
  now: Date | number
): Promise<Installation> {
  return ensureInstallation({
    installationId: moduleInstallationId(version.moduleId),
    now: toTimestamp(now),
    store,
    version,
  });
}
