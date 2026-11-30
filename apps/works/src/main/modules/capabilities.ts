import {
  createModuleCapabilityCatalog,
  type ModuleCapabilityCatalog,
  type ModuleCapabilityProvider,
} from "@foundry/modules/gateway";
import {
  type ExecutionHost,
  executionCapabilities,
} from "~/main/execution/capabilities";
import type { WorkflowRegistry } from "~/main/execution/workflows";
import { unavailable, type WorksCapability } from "~/main/gateway/provider-kit";
import { type ThemeFeed, themeCapability } from "./theme-capability";

export interface WorksCapabilityServices {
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
  ];
}

export function capabilityProviders(
  capabilities: readonly WorksCapability[]
): ModuleCapabilityProvider[] {
  return capabilities.flatMap(({ provider }) => (provider ? [provider] : []));
}

export function describedCapabilities(): readonly WorksCapability[] {
  return worksCapabilities({
    execution: unavailable("Workflows"),
    theme: unavailable("System theme services"),
  });
}

export function worksCapabilityCatalog(
  providers: readonly ModuleCapabilityProvider[] = capabilityProviders(
    describedCapabilities()
  )
): ModuleCapabilityCatalog {
  return createModuleCapabilityCatalog({
    generation: 1,
    registrations: providers.map((provider) => provider.registration),
  });
}
