import type { HarnessCapabilities, RuntimeMode } from "@foundry/core/agents";
import type { CliSpawn } from "../harness/cli-process";
import type { DriverRun, ReportTool } from "../harness/tool-report";

export type AcpMcpTransportMode = "auto" | "acp" | "http" | "stdio";

export interface AcpProtocolCapabilities {
  readonly loadSession: boolean;
  readonly mcpAcp: boolean;
  readonly mcpHttp: boolean;
  readonly mcpSse: boolean;
  readonly mcpStdio: boolean;
  readonly promptAudio: boolean;
  readonly promptEmbeddedContext: boolean;
  readonly promptImage: boolean;
  readonly protocolVersion: number;
  readonly resumeSession: boolean;
}

export interface AcpMcpHttpHeader {
  readonly name: string;
  readonly value: string;
}

export interface AcpMcpEnvVariable {
  readonly name: string;
  readonly value: string;
}

export type AcpMcpServerDescriptor =
  | {
      readonly name: string;
      readonly serverId: string;
      readonly type: "acp";
    }
  | {
      readonly headers: readonly AcpMcpHttpHeader[];
      readonly name: string;
      readonly type: "http";
      readonly url: string;
    }
  | {
      readonly args: readonly string[];
      readonly command: string;
      readonly env: readonly AcpMcpEnvVariable[];
      readonly name: string;
      readonly type?: "stdio";
    };

export interface AcpPermissionOption {
  readonly kind: string;
  readonly name: string;
  readonly optionId: string;
}

export interface AcpPermissionToolCall {
  readonly _meta?: Record<string, unknown>;
  readonly kind?: string;
  readonly name?: string;
  readonly rawInput?: unknown;
  readonly status?: string;
  readonly title?: string;
  readonly toolCallId: string;
}

export interface AcpModeConfigOption {
  readonly configId: string;
  readonly values: Partial<Record<RuntimeMode, string>>;
}

export interface AcpClientInfo {
  readonly name: string;
  readonly title?: string;
  readonly version: string;
}

export interface AcpSessionMetaContext {
  readonly initResult: Record<string, unknown>;
  readonly instructions?: string;
}

export interface AcpConfigOptionValue {
  readonly category?: string;
  readonly configId?: string;
  readonly validateOptions?: boolean;
  readonly value: string;
}

export interface AcpMcpBridgeContext {
  readonly agentId: string;
  readonly capabilities: AcpProtocolCapabilities;
  readonly mcpTransport: AcpMcpTransportMode;
  readonly onDeferredInterrupt: (message: string) => void | Promise<void>;
  readonly recordStep: (
    call: {
      input: unknown;
      toolCallId: string;
      toolName: string;
    },
    options?: { readonly deduplicate?: boolean }
  ) => Promise<boolean>;
  readonly report: ReportTool;
  readonly run: DriverRun;
  readonly serverName: string;
}

export interface AcpMcpBridgeSession {
  close(): Promise<void>;
  handleConnect?: (
    params: Record<string, unknown>
  ) => Promise<Record<string, unknown>>;
  handleDisconnect?: (
    params: Record<string, unknown>
  ) => Promise<Record<string, unknown>>;
  handleMessage?: (
    params: Record<string, unknown>,
    isNotification: boolean
  ) => Promise<unknown>;
  readonly mcpServers: readonly AcpMcpServerDescriptor[];
  rebind?: (context: AcpMcpBridgeContext) => Promise<void>;
  readonly serverName: string;
  suspend?: () => void;
}

export type AcpMcpBridgeFactory = (
  context: AcpMcpBridgeContext
) => Promise<AcpMcpBridgeSession>;

export interface AcpToolCallDialect {
  readonly canonicalizeServerToken?: (
    candidate: string,
    serverName: string
  ) => string | undefined;
}

export interface AcpDriverOptions {
  readonly acceptedProtocolVersions?: readonly number[];
  readonly agentId: string;
  readonly allowResumeSession?: boolean;
  readonly argv?: readonly string[];
  readonly authenticateEagerly?: boolean;
  readonly authMethodId?: string;
  readonly binPath: string;
  readonly capabilities?: Partial<
    Omit<HarnessCapabilities, "supportedRuntimeModes">
  > & {
    readonly supportedRuntimeModes?: readonly RuntimeMode[];
  };
  readonly clientInfo?: AcpClientInfo;
  readonly configOptions?: readonly AcpConfigOptionValue[];
  readonly createMcpBridge?: AcpMcpBridgeFactory;
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly gracefulCancelTimeoutMs?: number;
  readonly id?: string;
  readonly initializeTimeoutMs?: number;
  readonly instructions?: string;
  readonly matchFoundryMcpTool?: (
    toolCall: AcpPermissionToolCall,
    serverName: string,
    registeredTools: ReadonlySet<string>
  ) => string | undefined;
  readonly mcpServerName?: string;
  readonly mcpTransport?: AcpMcpTransportMode;
  readonly modeConfigOption?: AcpModeConfigOption;
  readonly modelConfigId?: string;
  readonly modelId?: string;
  readonly postLoadDrainMs?: number;
  readonly postPromptSettleMs?: number;
  readonly preferResumeSession?: boolean;
  readonly protocolVersion?: number;
  readonly resolveRuntimeModeId?: (
    mode: RuntimeMode,
    modes: Record<string, unknown>
  ) => string | undefined;
  readonly runtimeModeMap?: Partial<Record<RuntimeMode, string>>;
  readonly sessionMeta?:
    | Readonly<Record<string, unknown>>
    | ((
        context: AcpSessionMetaContext
      ) => Readonly<Record<string, unknown>> | undefined);
  readonly skipPromptInstructionsWhenMetaApplied?: boolean;
  readonly spawn: CliSpawn;
  readonly toolCallDialect?: AcpToolCallDialect;
}
