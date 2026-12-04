import {
  createModuleCapabilityCatalog,
  type ModuleCapabilityCatalog,
  type ModuleCapabilityProvider,
} from "@foundry/modules/gateway";
import type { ModuleAi } from "~/main/ai/service";
import type { ArtifactCapabilityHost } from "~/main/artifacts/gateway/host";
import { artifactCapabilities } from "~/main/artifacts/gateway/providers";
import {
  createUnavailableDesktopBridge,
  type DesktopBridge,
} from "~/main/desktop/bridge";
import type { ModuleMcpHub } from "~/main/ecosystem/mcp-hub";
import type { ModuleBus } from "~/main/ecosystem/module-bus";
import type { SecretProxy } from "~/main/ecosystem/secret-proxy";
import {
  type ExecutionHost,
  executionCapabilities,
} from "~/main/execution/capabilities";
import type { WorkflowRegistry } from "~/main/execution/workflows";
import { type AgentsHost, agentCapabilities } from "~/main/gateway/agents";
import { aiCapabilities } from "~/main/gateway/ai";
import { desktopCapabilities } from "~/main/gateway/desktop";
import { mcpCapabilities } from "~/main/gateway/mcp";
import { moduleBusCapabilities } from "~/main/gateway/module-bus";
import type { WorksCapability } from "~/main/gateway/provider-kit";
import { secretCapabilities } from "~/main/gateway/secrets";
import type { ThemeFeed } from "./theme-capability";

export interface WorksCapabilityServices {
  readonly agents?: AgentsHost;
  readonly ai?: ModuleAi;
  readonly artifacts?: ArtifactCapabilityHost;
  readonly desktop?: DesktopBridge;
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
    ...(services.mcp === undefined ? [] : mcpCapabilities(services.mcp)),
    ...(services.secrets === undefined
      ? []
      : secretCapabilities(services.secrets)),
    ...(services.moduleBus === undefined
      ? []
      : moduleBusCapabilities(services.moduleBus)),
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
