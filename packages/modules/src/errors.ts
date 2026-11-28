import { DomainError, type DomainErrorOptions } from "@foundry/core/errors";
import type { InstallationId, ModuleId } from "./domain";

export const MODULE_ERROR_CODES = [
  "access_denied",
  "activation_refused",
  "conflict",
  "cross_store",
  "invalid_state",
  "not_found",
  "package_invalid",
  "project_invalid",
  "revision_conflict",
  "settings_invalid",
  "source_admission",
  "template_composition",
  "validation",
] as const;

export type ModuleErrorCode = (typeof MODULE_ERROR_CODES)[number];

export class ModuleError extends DomainError<ModuleErrorCode> {}

export class ModuleStoreConflictError extends ModuleError {
  constructor(message: string, options?: DomainErrorOptions) {
    super("conflict", message, options);
  }
}

export class ModuleStoreNotFoundError extends ModuleError {
  readonly installationId: InstallationId;

  constructor(installationId: InstallationId, options?: DomainErrorOptions) {
    super("not_found", `Installation ${installationId} was not found`, {
      ...options,
      details: { ...options?.details, installationId },
    });
    this.installationId = installationId;
  }
}

export class ModuleNotFoundError extends ModuleError {
  readonly moduleId: ModuleId;

  constructor(moduleId: ModuleId, options?: DomainErrorOptions) {
    super("not_found", `Module ${moduleId} is not registered`, {
      ...options,
      details: { ...options?.details, moduleId },
    });
    this.moduleId = moduleId;
  }
}
