import {
  type HarnessPermissionResult,
  RUNTIME_MODES,
  type RuntimeMode,
  resolveRuntimeMode,
} from "@foundry/core/agents";
import type { JsonRpcId } from "../harness/json-rpc";
import { nonEmpty, record } from "../harness/payload";
import type { DriverRun, ReportTool } from "../harness/tool-report";
import type { AcpConnection } from "./rpc";
import type {
  AcpDriverOptions,
  AcpPermissionOption,
  AcpPermissionToolCall,
} from "./types";

const HERMES_PREFIX_PATTERN = /^editor_([a-z0-9_]+)_[0-9a-f]{8}$/i;
const MCP_QUALIFIED_PATTERN = /^mcp__(.+?)__(.+)$/i;
const DELIMITED_QUALIFIED_PATTERN = /^([^:/.\s]+)(?:::|\/|\.)(.+)$/;

interface HeldPermit {
  readonly cleanup: () => void;
  readonly release: () => void;
}

export interface AcpPermitTracker {
  hold(
    toolCallId: string,
    permit: Pick<
      Extract<HarnessPermissionResult, { behavior: "allow" }>,
      "release" | "signal"
    >,
    onAbort: () => void
  ): boolean;
  release(toolCallId: string): void;
  releaseAll(): void;
}

export function createAcpPermitTracker(
  isTurnActive: () => boolean,
  turnSignal: AbortSignal
): AcpPermitTracker {
  const heldPermits = new Map<string, HeldPermit>();

  const release = (toolCallId: string) => {
    const held = heldPermits.get(toolCallId);
    if (!held) {
      return;
    }
    heldPermits.delete(toolCallId);
    held.cleanup();
    held.release();
  };

  const releaseAll = () => {
    for (const toolCallId of [...heldPermits.keys()]) {
      release(toolCallId);
    }
  };

  return {
    hold(toolCallId, permit, onAbort) {
      if (!isTurnActive() || turnSignal.aborted || permit.signal?.aborted) {
        permit.release?.();
        return false;
      }
      release(toolCallId);
      const handleAbort = () => {
        release(toolCallId);
        onAbort();
      };
      permit.signal?.addEventListener("abort", handleAbort, { once: true });
      heldPermits.set(toolCallId, {
        cleanup: () => permit.signal?.removeEventListener("abort", handleAbort),
        release: () => permit.release?.(),
      });
      return true;
    },
    release,
    releaseAll,
  };
}

export function supportedAcpRuntimeModes(
  options: Pick<
    AcpDriverOptions,
    "capabilities" | "modeConfigOption" | "runtimeModeMap"
  >
): readonly RuntimeMode[] {
  if (options.capabilities?.supportedRuntimeModes !== undefined) {
    return [...options.capabilities.supportedRuntimeModes];
  }
  const supported = new Set<RuntimeMode>(["approval-required"]);
  for (const mode of RUNTIME_MODES) {
    if (
      options.modeConfigOption?.values[mode] !== undefined ||
      options.runtimeModeMap?.[mode] !== undefined
    ) {
      supported.add(mode);
    }
  }
  return RUNTIME_MODES.filter((mode) => supported.has(mode));
}

export function resolveAcpRuntimeMode(
  requested: RuntimeMode | undefined,
  supported: readonly RuntimeMode[]
): RuntimeMode {
  return resolveRuntimeMode({
    ...(requested === undefined ? {} : { requested }),
    supported,
  });
}

function currentConfigValue(
  sessionResponse: Record<string, unknown>,
  configId: string
): unknown {
  const { configOptions } = sessionResponse;
  if (!Array.isArray(configOptions)) {
    return undefined;
  }
  for (const entry of configOptions) {
    const option = record(entry);
    if (option.id === configId) {
      return option.currentValue;
    }
  }
  return undefined;
}

export async function applyAcpRuntimeMode(
  connection: AcpConnection,
  sessionId: string,
  mode: RuntimeMode,
  sessionResponse: Record<string, unknown>,
  options: Pick<AcpDriverOptions, "modeConfigOption" | "runtimeModeMap">
): Promise<void> {
  const configOption = options.modeConfigOption;
  const configValue = configOption?.values[mode];
  if (configOption !== undefined && configValue !== undefined) {
    if (
      currentConfigValue(sessionResponse, configOption.configId) !== configValue
    ) {
      await connection.request("session/set_config_option", {
        configId: configOption.configId,
        sessionId,
        value: configValue,
      });
    }
    return;
  }
  const mappedModeId = options.runtimeModeMap?.[mode];
  if (mappedModeId === undefined) {
    return;
  }
  const modes = record(sessionResponse.modes);
  if (modes.currentModeId === mappedModeId) {
    return;
  }
  await connection.request("session/set_mode", {
    modeId: mappedModeId,
    sessionId,
  });
}

export async function applyAcpModelSelection(
  connection: AcpConnection,
  sessionId: string,
  modelId: string | undefined,
  sessionResponse: Record<string, unknown>,
  modelConfigId?: string
): Promise<void> {
  if (!modelId) {
    return;
  }
  const configOptions = Array.isArray(sessionResponse.configOptions)
    ? sessionResponse.configOptions.map((entry) => record(entry))
    : [];
  const matchedOption = configOptions.find((entry) =>
    modelConfigId === undefined
      ? entry.category === "model" || entry.id === "model"
      : entry.id === modelConfigId
  );
  const targetConfigId = nonEmpty(matchedOption?.id) ?? nonEmpty(modelConfigId);
  if (targetConfigId !== undefined) {
    if (matchedOption?.currentValue !== modelId) {
      await connection.request("session/set_config_option", {
        configId: targetConfigId,
        sessionId,
        value: modelId,
      });
    }
    return;
  }
  const models = record(sessionResponse.models);
  if (
    typeof models.currentModelId === "string" &&
    models.currentModelId !== modelId
  ) {
    await connection.request("session/set_model", {
      modelId,
      sessionId,
    });
  }
}

function normalizeServerToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "_");
}

function matchesFoundryServer(candidate: string, serverName: string): boolean {
  const normalizedServer = normalizeServerToken(serverName);
  const normalizedCandidate = normalizeServerToken(candidate);
  if (normalizedCandidate === normalizedServer) {
    return true;
  }
  const hermesMatch = HERMES_PREFIX_PATTERN.exec(candidate.trim());
  return (
    hermesMatch?.[1] !== undefined &&
    normalizeServerToken(hermesMatch[1]) === normalizedServer
  );
}

function explicitForeignServer(
  toolCall: AcpPermissionToolCall,
  serverName: string
): boolean {
  const meta = record(toolCall._meta);
  const rawInput = record(toolCall.rawInput);
  const kiro = record(meta.kiro);
  const gooseToolCall = record(record(meta.goose).toolCall);
  const candidates = [
    nonEmpty(meta.serverId),
    nonEmpty(meta.mcpServer),
    nonEmpty(meta.serverName),
    nonEmpty(kiro.serverName),
    nonEmpty(gooseToolCall.extensionName),
    nonEmpty(rawInput.ServerName),
    ...(meta.is_mcp_tool_call === true ? [nonEmpty(rawInput.server)] : []),
  ];
  return candidates.some(
    (candidate) =>
      candidate !== undefined && !matchesFoundryServer(candidate, serverName)
  );
}

function structuredFoundryToolName(
  toolCall: AcpPermissionToolCall,
  serverName: string,
  registeredTools: ReadonlySet<string>
): string | undefined {
  const meta = record(toolCall._meta);
  const rawInput = record(toolCall.rawInput);
  const pairs: readonly (readonly [string | undefined, string | undefined])[] =
    [
      [nonEmpty(rawInput.ServerName), nonEmpty(rawInput.ToolName)],
      ...(meta.is_mcp_tool_call === true
        ? [[nonEmpty(rawInput.server), nonEmpty(rawInput.tool)] as const]
        : []),
      [
        nonEmpty(meta.serverId) ??
          nonEmpty(meta.mcpServer) ??
          nonEmpty(meta.serverName),
        nonEmpty(meta.toolName) ?? nonEmpty(toolCall.name),
      ],
    ];
  for (const [server, tool] of pairs) {
    if (
      server !== undefined &&
      tool !== undefined &&
      matchesFoundryServer(server, serverName)
    ) {
      const bare = extractBareToolName(tool, serverName) ?? tool;
      if (registeredTools.has(bare)) {
        return bare;
      }
    }
  }
  const kiroServer = nonEmpty(record(meta.kiro).serverName);
  const kiroToolId = nonEmpty(rawInput.tool_id);
  if (
    kiroServer !== undefined &&
    kiroToolId !== undefined &&
    matchesFoundryServer(kiroServer, serverName) &&
    kiroToolId.startsWith(`${kiroServer}::`)
  ) {
    const tool = kiroToolId.slice(kiroServer.length + 2);
    if (registeredTools.has(tool)) {
      return tool;
    }
  }
  return undefined;
}

function extractBareToolName(
  candidate: string,
  serverName: string
): string | undefined {
  const trimmed = candidate.trim();
  const mcpMatch = MCP_QUALIFIED_PATTERN.exec(trimmed);
  if (
    mcpMatch?.[1] !== undefined &&
    mcpMatch[2] !== undefined &&
    matchesFoundryServer(mcpMatch[1], serverName)
  ) {
    return mcpMatch[2];
  }
  const delimitedMatch = DELIMITED_QUALIFIED_PATTERN.exec(trimmed);
  if (
    delimitedMatch?.[1] !== undefined &&
    delimitedMatch[2] !== undefined &&
    matchesFoundryServer(delimitedMatch[1], serverName)
  ) {
    return delimitedMatch[2];
  }
  return undefined;
}

export function matchFoundryMcpToolCall(
  toolCall: AcpPermissionToolCall,
  serverName: string,
  registeredTools: ReadonlySet<string>,
  customMatcher?: AcpDriverOptions["matchFoundryMcpTool"]
): string | undefined {
  if (registeredTools.size === 0) {
    return undefined;
  }
  if (customMatcher !== undefined) {
    const matched = customMatcher(toolCall, serverName, registeredTools);
    return matched !== undefined && registeredTools.has(matched)
      ? matched
      : undefined;
  }
  if (explicitForeignServer(toolCall, serverName)) {
    return undefined;
  }
  const structured = structuredFoundryToolName(
    toolCall,
    serverName,
    registeredTools
  );
  if (structured !== undefined) {
    return structured;
  }
  const meta = record(toolCall._meta);
  const candidates = [
    nonEmpty(toolCall.name),
    nonEmpty(meta.toolName),
    nonEmpty(toolCall.title),
  ];
  for (const candidate of candidates) {
    if (candidate === undefined) {
      continue;
    }
    const bare = extractBareToolName(candidate, serverName);
    if (bare !== undefined && registeredTools.has(bare)) {
      return bare;
    }
  }
  return undefined;
}

function parseAcpPermissionRequest(
  params: Record<string, unknown>,
  fallbackId: JsonRpcId
): {
  readonly options: readonly AcpPermissionOption[];
  readonly title?: string;
  readonly toolCall: AcpPermissionToolCall;
} {
  const rawToolCall = record(params.toolCall);
  const rawMeta = record(rawToolCall._meta);
  const toolCallId = nonEmpty(rawToolCall.toolCallId) ?? String(fallbackId);
  const rawOptions = Array.isArray(params.options) ? params.options : [];
  const options: AcpPermissionOption[] = [];
  for (const entry of rawOptions) {
    const item = record(entry);
    const optionId = nonEmpty(item.optionId);
    if (optionId !== undefined) {
      options.push({
        kind: typeof item.kind === "string" ? item.kind : "other",
        name: typeof item.name === "string" ? item.name : optionId,
        optionId,
      });
    }
  }
  const title = nonEmpty(params.title) ?? nonEmpty(rawToolCall.title);
  return {
    options,
    ...(title === undefined ? {} : { title }),
    toolCall: {
      ...(Object.keys(rawMeta).length > 0 ? { _meta: rawMeta } : {}),
      ...(nonEmpty(rawToolCall.kind) === undefined
        ? {}
        : { kind: nonEmpty(rawToolCall.kind) }),
      ...(nonEmpty(rawToolCall.name) === undefined
        ? {}
        : { name: nonEmpty(rawToolCall.name) }),
      ...(rawToolCall.rawInput === undefined
        ? {}
        : { rawInput: rawToolCall.rawInput }),
      ...(nonEmpty(rawToolCall.status) === undefined
        ? {}
        : { status: nonEmpty(rawToolCall.status) }),
      ...(nonEmpty(rawToolCall.title) === undefined
        ? {}
        : { title: nonEmpty(rawToolCall.title) }),
      toolCallId,
    },
  };
}

function permissionOutcomeSelected(optionId: string) {
  return { outcome: { optionId, outcome: "selected" as const } };
}

export function permissionOutcomeCancelled() {
  return { outcome: { outcome: "cancelled" as const } };
}

function pickAllowOutcome(options: readonly AcpPermissionOption[]) {
  const option =
    options.find((entry) => entry.kind === "allow_once") ??
    options.find((entry) => entry.kind === "allow_always");
  return option === undefined
    ? permissionOutcomeCancelled()
    : permissionOutcomeSelected(option.optionId);
}

function pickDenyOutcome(options: readonly AcpPermissionOption[]) {
  const option =
    options.find((entry) => entry.kind === "reject_once") ??
    options.find((entry) => entry.kind === "reject_always");
  return option === undefined
    ? permissionOutcomeCancelled()
    : permissionOutcomeSelected(option.optionId);
}

export interface HandleAcpPermissionOptions {
  readonly connection: AcpConnection;
  readonly id: JsonRpcId;
  readonly isSettled: () => boolean;
  readonly markDeniedToolCall: (toolCallId: string) => void;
  readonly markFoundryMcpToolCall: (toolCallId: string) => void;
  readonly matchFoundryMcpTool?: AcpDriverOptions["matchFoundryMcpTool"];
  readonly onDeferredInterrupt: (toolCallId: string, message: string) => void;
  readonly onPermitAbort: () => void;
  readonly params: Record<string, unknown>;
  readonly permits: AcpPermitTracker;
  readonly recordStep: (call: {
    input: unknown;
    toolCallId: string;
    toolName: string;
  }) => Promise<boolean>;
  readonly registerPendingReply: (id: JsonRpcId) => () => boolean;
  readonly report: ReportTool;
  readonly run: DriverRun;
  readonly serverName: string;
  readonly signal: AbortSignal;
}

export async function handleAcpPermissionRequest(
  options: HandleAcpPermissionOptions
): Promise<void> {
  const {
    options: permissionOptions,
    title,
    toolCall,
  } = parseAcpPermissionRequest(options.params, options.id);
  const claimReply = options.registerPendingReply(options.id);
  const reply = async (payload: unknown) => {
    if (claimReply()) {
      await options.connection.respond(options.id, payload);
    }
  };
  const registeredTools = new Set(Object.keys(options.run.tools ?? {}));
  const matchedHostTool = matchFoundryMcpToolCall(
    toolCall,
    options.serverName,
    registeredTools,
    options.matchFoundryMcpTool
  );
  if (matchedHostTool !== undefined) {
    options.markFoundryMcpToolCall(toolCall.toolCallId);
    await reply(pickAllowOutcome(permissionOptions));
    return;
  }

  const meta = record(toolCall._meta);
  const toolName =
    nonEmpty(toolCall.name) ??
    nonEmpty(meta.toolName) ??
    nonEmpty(toolCall.title) ??
    nonEmpty(toolCall.kind) ??
    "tool";
  const input = toolCall.rawInput ?? {};

  const withinLimit = await options.recordStep({
    input,
    toolCallId: toolCall.toolCallId,
    toolName,
  });
  if (!withinLimit) {
    await reply(permissionOutcomeCancelled());
    return;
  }

  const decision = await options.run.permission({
    input,
    sessionId: options.run.sessionId,
    signal: options.signal,
    ...(title === undefined ? {} : { title }),
    toolCallId: toolCall.toolCallId,
    toolName,
  });

  if (options.isSettled() || options.signal.aborted) {
    if (decision.behavior === "allow") {
      decision.release?.();
    }
    await reply(permissionOutcomeCancelled());
    return;
  }

  if (decision.behavior === "deny") {
    if (decision.deferred === true && decision.interrupt === true) {
      await reply(permissionOutcomeCancelled());
      options.onDeferredInterrupt(toolCall.toolCallId, decision.message);
      return;
    }
    options.markDeniedToolCall(toolCall.toolCallId);
    await options.report({
      input,
      outcome: "denied",
      reason: decision.message,
      toolCallId: toolCall.toolCallId,
      toolName,
    });
    await reply(pickDenyOutcome(permissionOptions));
    return;
  }

  if (decision.updatedInput !== undefined) {
    decision.release?.();
    options.markDeniedToolCall(toolCall.toolCallId);
    await options.report({
      input,
      outcome: "denied",
      reason: "Native ACP tools cannot replace approved input.",
      toolCallId: toolCall.toolCallId,
      toolName,
    });
    await reply(pickDenyOutcome(permissionOptions));
    return;
  }

  const held = options.permits.hold(
    toolCall.toolCallId,
    decision,
    options.onPermitAbort
  );
  await reply(
    held ? pickAllowOutcome(permissionOptions) : permissionOutcomeCancelled()
  );
}
