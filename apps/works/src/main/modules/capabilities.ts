import {
  createModuleCapabilityCatalog,
  type ModuleCapabilityCatalog,
  type ModuleCapabilityProvider,
} from "@foundry/modules/gateway";
import type { ModuleAi } from "~/main/ai/service";
import {
  createUnavailableDesktopBridge,
  type DesktopBridge,
} from "~/main/desktop/bridge";
import {
  type ExecutionHost,
  executionCapabilities,
} from "~/main/execution/capabilities";
import type { WorkflowRegistry } from "~/main/execution/workflows";
import { type AgentsHost, agentCapabilities } from "~/main/gateway/agents";
import { aiCapabilities } from "~/main/gateway/ai";
import { desktopCapabilities } from "~/main/gateway/desktop";
import type { WorksCapability } from "~/main/gateway/provider-kit";
import type { ThemeFeed } from "./theme-capability";

export interface WorksCapabilityServices {
  readonly agents?: AgentsHost;
  readonly ai?: ModuleAi;
  readonly desktop?: DesktopBridge;
  readonly execution: ExecutionHost;
  readonly theme?: ThemeFeed;
  readonly workflows?: WorkflowRegistry;
}

export function worksCapabilities(
  services: WorksCapabilityServices
): readonly WorksCapability[] {
  const bridge = services.desktop ?? createUnavailableDesktopBridge();
  return [
    ...desktopCapabilities(
      bridge,
      services.theme === undefined ? {} : { theme: services.theme }
    ),
    ...(services.ai === undefined ? [] : aiCapabilities(services.ai)),
    ...(services.agents === undefined
      ? []
      : agentCapabilities(services.agents)),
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
