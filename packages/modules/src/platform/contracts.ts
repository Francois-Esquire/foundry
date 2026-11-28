import type { ContentId } from "@foundry/artifacts";
import type { ModuleAccess } from "../access";
import type {
  Installation,
  InstallationId,
  ModuleVersion,
  RuntimeInstanceId,
} from "../domain";
import type {
  ModuleCapabilityProvider,
  ModuleRuntimeIdentity,
  ModuleTransport,
} from "../gateway/types";
import type { ActivationPreflight } from "../preflight";
import type {
  ModuleSandboxLifetime,
  ModuleSandboxLifetimePolicy,
  ModuleSettingsHostPolicy,
  ModuleSettingValues,
} from "../settings";
import type {
  ModuleFilesPersistence,
  ModuleSelectedCheckouts,
  PreparedInstallationFiles,
} from "./files";

export interface ModuleActivationInput {
  readonly installation: Installation;
  readonly launch: ModuleProgramLaunch;
  readonly settings: {
    readonly policy: ModuleSettingsHostPolicy;
    readonly sandbox?: ModuleSandboxLifetimePolicy;
    readonly user: ModuleSettingValues;
  };
  readonly version: ModuleVersion;
}

export interface ModuleProgramResources {
  readonly cpus: number;
  readonly memoryBytes: number;
}

export interface ModuleProgramLaunch {
  readonly files: ModuleFilesPersistence;
  readonly lifetime?: ModuleSandboxLifetime;
  readonly resources: ModuleProgramResources;
}

export interface ModuleProgramSupervisor {
  activate(
    input: ModuleActivationInput & {
      readonly providers: readonly ModuleCapabilityProvider[];
      readonly mode?: "user" | "automatic";
      readonly signal?: AbortSignal;
    }
  ): Promise<{
    readonly preflight: ActivationPreflight;
    readonly runtime: ModuleRuntimeIdentity;
  }>;
  active(installationId: InstallationId): Promise<ModuleRuntimeIdentity | null>;
  attach(input: {
    readonly installationId: InstallationId;
    readonly expectedGeneration?: number;
    readonly signal?: AbortSignal;
  }): Promise<ModuleRuntimeIdentity>;
  delete(input: {
    readonly installationId: InstallationId;
    readonly expectedGeneration: number;
  }): Promise<void>;
  detach(input: {
    readonly installationId: InstallationId;
    readonly expectedGeneration?: number;
    readonly reason: string;
  }): Promise<void>;
  failStart(input: {
    readonly installationId: InstallationId;
    readonly expectedGeneration: number;
  }): Promise<void>;
  release(input: {
    readonly installationId: InstallationId;
    readonly expectedGeneration: number;
    readonly reason: string;
  }): Promise<void>;
  selectVersion(input: {
    readonly installationId: InstallationId;
    readonly expectedGeneration: number;
    readonly contentId: ContentId;
    readonly selection?: {
      readonly access: Pick<ModuleAccess, "requests" | "carryOver">;
      readonly checkouts?: Partial<Pick<ModuleSelectedCheckouts, "select">>;
    };
    readonly signal?: AbortSignal;
  }): Promise<Installation>;
  shutdown(reason: string): Promise<void>;
  start(input: {
    readonly installationId: InstallationId;
    readonly expectedGeneration: number;
    readonly contentId?: ContentId;
    readonly launch: ModuleProgramLaunch;
    readonly mode?: "user" | "automatic";
    readonly signal?: AbortSignal;
  }): Promise<ModuleRuntimeIdentity>;
  stop(input: {
    readonly installationId: InstallationId;
    readonly expectedGeneration?: number;
    readonly reason: string;
  }): Promise<void>;
  viewEndpoint(input: { readonly installationId: InstallationId }): Promise<{
    readonly origin: string;
    readonly generation: number;
    readonly headers?: Readonly<Record<string, string>>;
  } | null>;
}

export interface ModuleProgramRuntimeHandle {
  detach?(reason: string): Promise<void>;
  readonly programHeaders?: Readonly<Record<string, string>>;
  readonly programOrigin?: string;
  readonly runtimeInstanceId: RuntimeInstanceId;
  stop(reason: string): Promise<void>;
  readonly transport: ModuleTransport;
}

export interface ModuleProgramRuntimeAttachInput {
  readonly containerId: string;
  readonly generation: number;
  readonly installationId: InstallationId;
  readonly runtimeInstanceId: RuntimeInstanceId;
  readonly signal?: AbortSignal;
  readonly version: ModuleVersion;
}

export interface ModuleProgramRuntimeAdapter {
  attach?(
    input: ModuleProgramRuntimeAttachInput
  ): Promise<ModuleProgramRuntimeHandle>;
  start(input: {
    readonly installationId: InstallationId;
    readonly generation: number;
    readonly version: ModuleVersion;
    readonly files: PreparedInstallationFiles;
    readonly launch: ModuleProgramLaunch;
    readonly signal?: AbortSignal;
  }): Promise<ModuleProgramRuntimeHandle>;
}
