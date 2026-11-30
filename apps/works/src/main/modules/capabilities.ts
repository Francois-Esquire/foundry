import {
  createModuleCapabilityCatalog,
  type ModuleCapabilityCatalog,
  type ModuleCapabilityProvider,
} from "@foundry/modules/gateway";
import {
  createUnavailableDesktopBridge,
  type DesktopBridge,
} from "~/main/desktop/bridge";
import {
  type ExecutionHost,
  executionCapabilities,
} from "~/main/execution/capabilities";
import type { WorkflowRegistry } from "~/main/execution/workflows";
import { desktopCapabilities } from "~/main/gateway/desktop";
import type { WorksCapability } from "~/main/gateway/provider-kit";
import type { ThemeFeed } from "./theme-capability";

export interface WorksCapabilityServices {
  readonly desktop?: DesktopBridge;
  readonly execution: ExecutionHost;
  readonly theme?: ThemeFeed;
  readonly workflows?: WorkflowRegistry;
}

function resolveDesktopBridge(
  services: WorksCapabilityServices
): DesktopBridge {
  if (services.desktop !== undefined) {
    if (services.desktop.theme !== undefined || services.theme === undefined) {
      return services.desktop;
    }
    return { ...services.desktop, theme: services.theme };
  }
  if (services.theme !== undefined) {
    return {
      ...createUnavailableDesktopBridge(),
      available: () => true,
      theme: services.theme,
    };
  }
  return createUnavailableDesktopBridge();
}

export function worksCapabilities(
  services: WorksCapabilityServices
): readonly WorksCapability[] {
  return [
    ...desktopCapabilities(resolveDesktopBridge(services)),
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
