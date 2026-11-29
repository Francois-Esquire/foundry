export type { WaitUntil } from "../background-tasks";
// biome-ignore lint/performance/noBarrelFile: Public platform role entry point for @foundry/modules/platform.
export {
  ModuleActivationRefusedError,
  type ModulePlatformRuntimeSupport,
  mergeContainerLifetime,
  resolveActivationLifetime,
  unsupportedSandboxCapabilities,
  validateModuleActivation,
} from "./activation";
export {
  ModuleRuntimeCleanupError,
  rethrowAfterCleanup,
} from "./container-cleanup";
export {
  type CreateContainerModuleProgramRuntimeOptions,
  createContainerModuleProgramRuntime,
} from "./container-runtime";
export type {
  ModuleActivationInput,
  ModuleProgramLaunch,
  ModuleProgramResources,
  ModuleProgramRuntimeAdapter,
  ModuleProgramRuntimeAttachInput,
  ModuleProgramRuntimeHandle,
  ModuleProgramSupervisor,
} from "./contracts";
export type {
  ModuleCheckouts,
  ModuleFilesPersistence,
  ModuleInstallationFiles,
  ModuleSelectedCheckouts,
  PreparedInstallationFiles,
  PreparedModuleCheckout,
} from "./files";
export {
  type CreateModuleInstallationsOptions,
  createModuleInstallations,
  type ModuleInstallations,
} from "./installations";
export {
  type ModuleOwnershipPolicy,
  type ResolvedModuleOwnership,
  resolveModuleOwnership,
} from "./ownership";
export {
  type CreateModulePlatformOptions,
  createModulePlatform,
  type ModulePlatform,
} from "./platform";
export {
  type CreateModuleProgramRuntimeOptions,
  createModuleProgramRuntime,
  MODULE_FILES_ROOT,
  MODULE_PROGRAM_PORT,
  MODULE_PROGRAM_ROOT,
  type ModuleProgramContainer,
  ModuleProgramRuntimeError,
  type ModuleProgramRuntimeErrorCode,
  type ResolvedProgramEndpoint,
  resolveProgramEndpoint,
} from "./program-runtime";
export {
  type CreateModuleProgramSupervisorOptions,
  createModuleProgramSupervisor,
  ModuleProgramSupervisorError,
  type ModuleProgramSupervisorErrorCode,
} from "./program-supervisor";
export {
  decodeProcessHolder,
  encodeProcessHolder,
} from "./program-teardown";
export {
  type CreateModuleRuntimeRecoveryOptions,
  createModuleRuntimeRecovery,
  type ModuleRecoveryResult,
  type ModuleRuntimeRecovery,
} from "./runtime-recovery";
