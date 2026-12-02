import {
  createModuleCapabilityCatalog,
  type ModuleCapabilityCatalog,
  type ModuleCapabilityProvider,
} from "@foundry/modules/gateway";
import type { ArtifactCapabilityHost } from "~/main/artifacts/gateway/host";
import { artifactCapabilities } from "~/main/artifacts/gateway/providers";
import {
  type ExecutionHost,
  executionCapabilities,
} from "~/main/execution/capabilities";
import type { WorkflowRegistry } from "~/main/execution/workflows";
import type { WorksCapability } from "~/main/gateway/provider-kit";
import { type ThemeFeed, themeCapability } from "./theme-capability";

export interface WorksCapabilityServices {
  readonly artifacts?: ArtifactCapabilityHost;
  readonly execution: ExecutionHost;
  readonly theme?: ThemeFeed;
  readonly workflows?: WorkflowRegistry;
}

export function worksCapabilities(
  services: WorksCapabilityServices
): readonly WorksCapability[] {
  return [
    ...(services.theme === undefined ? [] : [themeCapability(services.theme)]),
    ...executionCapabilities(services.execution, services.workflows),
    ...(services.artifacts === undefined
      ? []
      : artifactCapabilities(services.artifacts)),
  ];
}

export function capabilityProviders(
  capabilities: readonly WorksCapability[]
): ModuleCapabilityProvider[] {
  return capabilities.flatMap(({ provider }) => (provider ? [provider] : []));
}

export function worksCapabilityCatalog(
  providers: readonly ModuleCapabilityProvider[]
): ModuleCapabilityCatalog {
  return createModuleCapabilityCatalog({
    generation: 1,
    registrations: providers.map((provider) => provider.registration),
  });
}
