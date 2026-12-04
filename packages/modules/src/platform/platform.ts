import type { ArtifactSubstrate } from "@foundry/artifacts";
import type { Authorization } from "@foundry/authorization";
import type { Clock } from "@foundry/lib/time";
import type { ContainerLifetime, Containers, Driver } from "@foundry/sandbox";
import type { WaitUntil } from "../background-tasks";
import type { InstallationId } from "../domain";
import { createModuleGateway } from "../gateway/module-gateway";
import {
  createModuleGatewayRuntimeDispatcher,
  type ModuleLiveApprovalsOptions,
} from "../gateway/runtime-dispatcher";
import type {
  ModuleCapabilityProvider,
  ModuleGatewayInvocationRecord,
} from "../gateway/types";
import { createModuleManagement } from "../management";
import type { ModuleCommands } from "../modules";
import { createModuleVersions } from "../version";
import { mergeContainerLifetime } from "./activation";
import type { CreateContainerModuleProgramRuntimeOptions } from "./container-runtime";
import { createContainerModuleProgramRuntime } from "./container-runtime";
import type { ModuleCheckouts, ModuleInstallationFiles } from "./files";
import type { ModuleOwnershipPolicy } from "./ownership";
import { createModuleProgramSupervisor } from "./program-supervisor";
import { createModuleRuntimeRecovery } from "./runtime-recovery";

export interface CreateModulePlatformOptions {
  readonly artifacts: ArtifactSubstrate;
  readonly authorization?: Authorization;
  readonly checkouts?: ModuleCheckouts;
  /** @deprecated */
  readonly containerRuntime?: Pick<
    Driver,
    "listResources" | "stopResource" | "removeResource"
  >;
  readonly containers: Containers;
  readonly fetch?: CreateContainerModuleProgramRuntimeOptions["fetch"];
  readonly files: ModuleInstallationFiles;
  readonly lifetime?: ContainerLifetime;
  readonly liveApprovals?: boolean | ModuleLiveApprovalsOptions;
  readonly now?: Clock;
  readonly observeInvocation?: (record: ModuleGatewayInvocationRecord) => void;
  readonly onSettledTransition?: (installationId: InstallationId) => void;
  readonly ownership?: ModuleOwnershipPolicy;
  readonly providers: readonly ModuleCapabilityProvider[];
  readonly readiness?: CreateContainerModuleProgramRuntimeOptions["readiness"];
  readonly store: ModuleCommands;
  readonly transport: CreateContainerModuleProgramRuntimeOptions["transport"];
  readonly waitUntil?: WaitUntil;
}

export function createModulePlatform(options: CreateModulePlatformOptions) {
  const { artifacts, containers, store, files } = options;
  const ifRecorded = async (
    id: string,
    act: () => Promise<void>
  ): Promise<void> => {
    if ((await containers.get(id)) !== null) {
      await act();
    }
  };
  const defaultLifetime: ContainerLifetime | undefined =
    options.ownership?.kind === "lease" &&
    containers.capabilities.reconnect === true
      ? { whenReleased: "keep" }
      : undefined;
  const effectiveLifetime = mergeContainerLifetime(
    defaultLifetime,
    options.lifetime
  );
  const versions = createModuleVersions({ artifacts, store });
  const invocations = createModuleGatewayRuntimeDispatcher({
    ...(options.authorization === undefined
      ? {}
      : { authorization: options.authorization }),
    ...(options.liveApprovals === undefined
      ? {}
      : { liveApprovals: options.liveApprovals }),
    ...(options.observeInvocation === undefined
      ? {}
      : { observe: options.observeInvocation }),
    providers: options.providers,
    store,
  });
  const gateway = createModuleGateway({
    runtimeDispatcher: invocations,
    store,
    ...(options.waitUntil === undefined
      ? {}
      : { waitUntil: options.waitUntil }),
  });
  const programs = createModuleProgramSupervisor({
    files,
    gateway,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.ownership === undefined
      ? {}
      : { ownership: options.ownership }),
    removeContainer: (id) => ifRecorded(id, () => containers.delete(id)),
    runtime: createContainerModuleProgramRuntime({
      artifacts,
      ...(options.authorization === undefined
        ? {}
        : { authorization: options.authorization }),
      ...(options.checkouts === undefined
        ? {}
        : { checkouts: options.checkouts }),
      containers,
      ...(effectiveLifetime === undefined
        ? {}
        : { lifetime: effectiveLifetime }),
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.readiness === undefined
        ? {}
        : { readiness: options.readiness }),
      store,
      transport: options.transport,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.waitUntil === undefined
        ? {}
        : { waitUntil: options.waitUntil }),
    }),
    runtimeSupport: {
      capabilities: containers.capabilities,
      storageBytes: false,
    },
    stopRetainedContainer: (id) => ifRecorded(id, () => containers.stop(id)),
    store,
    versions,
    ...(options.onSettledTransition === undefined
      ? {}
      : { onSettledTransition: options.onSettledTransition }),
    ...(options.waitUntil === undefined
      ? {}
      : { waitUntil: options.waitUntil }),
  });
  return Object.freeze({
    gateway,
    invocations,
    modules: createModuleManagement({
      artifacts,
      programs,
      providers: options.providers,
      store,
    }),
    programs,
    recovery: createModuleRuntimeRecovery({
      ...(options.now === undefined ? {} : { now: options.now }),
      store,
      supervisor: programs,
    }),
  });
}

export type ModulePlatform = ReturnType<typeof createModulePlatform>;
