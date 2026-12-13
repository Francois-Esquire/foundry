import type { HarnessTurnDriver } from "@foundry/core/agents";
import { createAcpDriver as createPortableAcpDriver } from "./acp/driver";
import { createNodeAcpMcpBridge } from "./acp/mcp-bridge";
import type { AcpDriverOptions as PortableAcpDriverOptions } from "./acp/types";

// biome-ignore lint/performance/noBarrelFile: Node ACP provider subpath exposes the driver and MCP bridge adapter.
export {
  createNodeAcpMcpBridge,
  type NodeAcpMcpBridgeOptions,
} from "./acp/mcp-bridge";
export {
  type AcpTextGeneratorOptions,
  createAcpTextGenerator,
} from "./acp/text-generator";
export type {
  AcpClientInfo,
  AcpConfigOptionValue,
  AcpMcpBridgeContext,
  AcpMcpBridgeFactory,
  AcpMcpBridgeSession,
  AcpMcpEnvVariable,
  AcpMcpHttpHeader,
  AcpMcpServerDescriptor,
  AcpMcpTransportMode,
  AcpModeConfigOption,
  AcpPermissionOption,
  AcpPermissionToolCall,
  AcpProtocolCapabilities,
  AcpSessionMetaContext,
  AcpToolCallDialect,
} from "./acp/types";
export type { CliProcess, CliSpawn } from "./harness/cli-process";

export interface AcpDriverOptions extends PortableAcpDriverOptions {
  readonly stdioBridgeCommand?: string;
}

export function createAcpDriver(options: AcpDriverOptions): HarnessTurnDriver {
  const { stdioBridgeCommand, ...portableOptions } = options;
  return createPortableAcpDriver({
    ...portableOptions,
    createMcpBridge:
      options.createMcpBridge ??
      createNodeAcpMcpBridge(
        stdioBridgeCommand === undefined ? {} : { stdioBridgeCommand }
      ),
  });
}
