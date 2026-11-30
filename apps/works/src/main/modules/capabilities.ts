import {
  createModuleCapabilityCatalog,
  type ModuleCapabilityCatalog,
  type ModuleCapabilityProvider,
} from "@foundry/modules/gateway";
import type { ModuleMcpHub } from "~/main/ecosystem/mcp-hub";
import type { ModuleBus } from "~/main/ecosystem/module-bus";
import type { SecretProxy } from "~/main/ecosystem/secret-proxy";
import {
  type ExecutionHost,
  executionCapabilities,
} from "~/main/execution/capabilities";
import type { WorkflowRegistry } from "~/main/execution/workflows";
import { mcpCapabilities } from "~/main/gateway/mcp";
import { moduleBusCapabilities } from "~/main/gateway/module-bus";
import type { WorksCapability } from "~/main/gateway/provider-kit";
import { secretCapabilities } from "~/main/gateway/secrets";
import { type ThemeFeed, themeCapability } from "./theme-capability";

export interface WorksCapabilityServices {
  readonly execution: ExecutionHost;
  readonly mcp?: ModuleMcpHub;
  readonly moduleBus?: ModuleBus;
  readonly secrets?: SecretProxy;
  readonly theme?: ThemeFeed;
  readonly workflows?: WorkflowRegistry;
}

export function worksCapabilities(
  services: WorksCapabilityServices
): readonly WorksCapability[] {
  return [
    ...(services.theme === undefined ? [] : [themeCapability(services.theme)]),
    ...(services.mcp === undefined ? [] : mcpCapabilities(services.mcp)),
    ...(services.secrets === undefined
      ? []
      : secretCapabilities(services.secrets)),
    ...(services.moduleBus === undefined
      ? []
      : moduleBusCapabilities(services.moduleBus)),
    ...executionCapabilities(services.execution, services.workflows),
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
