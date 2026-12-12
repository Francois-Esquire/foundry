import {
  type HarnessPermissionResult,
  RUNTIME_MODES,
  type RuntimeMode,
  resolveRuntimeMode,
} from "@foundry/core/agents";
import { isDeepEqualData } from "ai";
import type { JsonRpcId } from "../harness/json-rpc";
import { nonEmpty, record } from "../harness/payload";
import type { DriverRun, ReportTool } from "../harness/tool-report";
import type { AcpConnection } from "./rpc";
import type {
  AcpConfigOptionValue,
  AcpDriverOptions,
  AcpPermissionOption,
  AcpPermissionToolCall,
  AcpSessionMetaContext,
} from "./types";

const HERMES_PREFIX_PATTERN = /^editor_([a-z0-9_]+)_[0-9a-f]{8}$/i;
const MCP_QUALIFIED_PATTERN = /^mcp__(.+?)__(.+)$/i;
const NATIVE_TOOL_KINDS = new Set([
  "delete",
  "edit",
  "execute",
  "fetch",
  "move",
  "read",
  "search",
]);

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
  const hasApprovalRequiredMapping =
    options.modeConfigOption?.values["approval-required"] !== undefined ||
    options.runtimeModeMap?.["approval-required"] !== undefined;
  if (!hasApprovalRequiredMapping) {
    return ["approval-required"];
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
  options: Pick<
    AcpDriverOptions,
    "modeConfigOption" | "resolveRuntimeModeId" | "runtimeModeMap"
  >,
  previousMode?: RuntimeMode | "unknown"
): Promise<string | undefined> {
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
    return undefined;
  }
  const modes = record(sessionResponse.modes);
  const mappedModeId =
    options.resolveRuntimeModeId?.(mode, modes) ??
    options.runtimeModeMap?.[mode];
  if (mappedModeId !== undefined) {
    if (modes.currentModeId === mappedModeId) {
      return mappedModeId;
    }
    await connection.request("session/set_mode", {
      modeId: mappedModeId,
      sessionId,
    });
    return mappedModeId;
  }
  if (previousMode !== undefined && previousMode !== mode) {
    throw new Error(
      `Cannot switch ACP session from "${previousMode}" to unmapped runtime mode "${mode}".`
    );
  }
  return undefined;
}

function extractAcpConfigOptions(
  payload: unknown
): readonly Record<string, unknown>[] {
  const raw = record(payload).configOptions;
  return Array.isArray(raw) ? raw.map((entry) => record(entry)) : [];
}

export function resolveAcpSessionMeta(
  sessionMeta: AcpDriverOptions["sessionMeta"],
  context: AcpSessionMetaContext
): Readonly<Record<string, unknown>> | undefined {
  if (sessionMeta === undefined) {
    return undefined;
  }
  const resolved =
    typeof sessionMeta === "function" ? sessionMeta(context) : sessionMeta;
  if (resolved === undefined || Object.keys(resolved).length === 0) {
    return undefined;
  }
  return resolved;
}

export async function applyAcpModelSelection(
  connection: AcpConnection,
  sessionId: string,
  modelId: string | undefined,
  sessionResponse: Record<string, unknown>,
  modelConfigId?: string
): Promise<readonly Record<string, unknown>[]> {
  const configOptions = extractAcpConfigOptions(sessionResponse);
  if (!modelId) {
    return configOptions;
  }
  const matchedOption = configOptions.find((entry) =>
    modelConfigId === undefined
      ? entry.category === "model" || entry.id === "model"
      : entry.id === modelConfigId
  );
  const targetConfigId = nonEmpty(matchedOption?.id) ?? nonEmpty(modelConfigId);
  if (targetConfigId !== undefined) {
    if (matchedOption?.currentValue !== modelId) {
      const result = await connection.request("session/set_config_option", {
        configId: targetConfigId,
        sessionId,
        value: modelId,
      });
      const refreshed = extractAcpConfigOptions(result);
      return refreshed.length > 0 ? refreshed : configOptions;
    }
    return configOptions;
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
  return configOptions;
}

function extractSelectOptionValues(rawOptions: unknown): readonly string[] {
  if (!Array.isArray(rawOptions)) {
    return [];
  }
  const values: string[] = [];
  for (const candidate of rawOptions) {
    const item = record(candidate);
    const value = nonEmpty(item.value);
    if (value !== undefined) {
      values.push(value);
      continue;
    }
    if (Array.isArray(item.options)) {
      values.push(...extractSelectOptionValues(item.options));
    }
  }
  return values;
}

function resolveConfigOptionTarget(
  entry: AcpConfigOptionValue,
  currentOptions: readonly Record<string, unknown>[],
  restrictedId: string | undefined
): {
  readonly matched: Record<string, unknown> | undefined;
  readonly targetConfigId: string | undefined;
} {
  const explicitId = nonEmpty(entry.configId);
  const category = nonEmpty(entry.category);
  let matched: Record<string, unknown> | undefined;
  if (explicitId !== undefined) {
    matched = currentOptions.find((option) => option.id === explicitId);
  } else if (category !== undefined) {
    matched = currentOptions.find((option) => option.category === category);
  }
  const targetConfigId = nonEmpty(matched?.id) ?? explicitId;
  const isRestrictedMode =
    category === "mode" ||
    matched?.category === "mode" ||
    (restrictedId !== undefined &&
      (explicitId === restrictedId || targetConfigId === restrictedId));
  if (isRestrictedMode) {
    throw new Error(
      `ACP configOptions cannot override runtime mode control (${targetConfigId ?? explicitId ?? category}).`
    );
  }
  return { matched, targetConfigId };
}

function shouldSkipConfigOption(
  entry: AcpConfigOptionValue,
  matched: Record<string, unknown> | undefined
): boolean {
  if (matched?.currentValue === entry.value) {
    return true;
  }
  if (!entry.validateOptions || matched?.type !== "select") {
    return false;
  }
  const allowed = extractSelectOptionValues(matched.options);
  return !allowed.includes(entry.value);
}

export async function applyAcpConfigOptions(
  connection: AcpConnection,
  sessionId: string,
  desired: readonly AcpConfigOptionValue[] | undefined,
  initialOptions: readonly Record<string, unknown>[],
  onAfterRequest?: () => void,
  restrictedModeConfigId?: string
): Promise<readonly Record<string, unknown>[]> {
  if (!desired || desired.length === 0) {
    return initialOptions;
  }
  const restrictedId = nonEmpty(restrictedModeConfigId);
  let currentOptions = initialOptions;
  for (const entry of desired) {
    const { matched, targetConfigId } = resolveConfigOptionTarget(
      entry,
      currentOptions,
      restrictedId
    );
    if (
      targetConfigId === undefined ||
      shouldSkipConfigOption(entry, matched)
    ) {
      continue;
    }
    const result = await connection.request("session/set_config_option", {
      configId: targetConfigId,
      sessionId,
      value: entry.value,
    });
    onAfterRequest?.();
    const refreshed = extractAcpConfigOptions(result);
    if (refreshed.length > 0) {
      currentOptions = refreshed;
    }
  }
  return currentOptions;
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

function canonicalizeServerToken(
  candidate: string,
  serverName: string
): string {
  return matchesFoundryServer(candidate, serverName)
    ? normalizeServerToken(serverName)
    : normalizeServerToken(candidate);
}

function extractMcpQualifiedParts(
  candidate: string | undefined
): { readonly server: string; readonly tool: string } | undefined {
  if (candidate === undefined) {
    return undefined;
  }
  const match = MCP_QUALIFIED_PATTERN.exec(candidate.trim());
  if (match?.[1] === undefined || match[2] === undefined) {
    return undefined;
  }
  return { server: match[1], tool: match[2] };
}

function assertedServerCandidates(
  toolCall: AcpPermissionToolCall
): readonly (string | undefined)[] {
  const meta = record(toolCall._meta);
  const rawInput = record(toolCall.rawInput);
  const kiro = record(meta.kiro);
  const gooseToolCall = record(record(meta.goose).toolCall);
  const nameQualified = extractMcpQualifiedParts(nonEmpty(toolCall.name));
  const metaToolQualified = extractMcpQualifiedParts(nonEmpty(meta.toolName));
  return [
    nameQualified?.server,
    metaToolQualified?.server,
    nonEmpty(meta.serverId),
    nonEmpty(meta.mcpServer),
    nonEmpty(meta.serverName),
    nonEmpty(meta.server),
    nonEmpty(kiro.serverName),
    nonEmpty(gooseToolCall.extensionName),
    nonEmpty(rawInput.ServerName),
    ...(meta.is_mcp_tool_call === true ? [nonEmpty(rawInput.server)] : []),
  ];
}

export function assertedServerTokens(
  toolCall: AcpPermissionToolCall,
  serverName: string
): readonly string[] {
  return assertedServerCandidates(toolCall)
    .filter((entry): entry is string => entry !== undefined)
    .map((candidate) => canonicalizeServerToken(candidate, serverName));
}

function rawInputServerTokens(
  rawInput: unknown,
  meta: Record<string, unknown> | undefined,
  serverName: string
): readonly string[] {
  const inputRecord = record(rawInput);
  const metaRecord = record(meta);
  return [
    nonEmpty(inputRecord.ServerName),
    ...(metaRecord.is_mcp_tool_call === true
      ? [nonEmpty(inputRecord.server)]
      : []),
  ]
    .filter((entry): entry is string => entry !== undefined)
    .map((candidate) => canonicalizeServerToken(candidate, serverName));
}

export function hasRawInputServerProvenanceDrop(
  previous: AcpPermissionToolCall,
  incoming: AcpPermissionToolCall,
  serverName: string
): boolean {
  if (incoming.rawInput === undefined) {
    return false;
  }
  const previousTokens = rawInputServerTokens(
    previous.rawInput,
    previous._meta,
    serverName
  );
  if (previousTokens.length === 0) {
    return false;
  }
  const effectiveMeta =
    previous._meta !== undefined || incoming._meta !== undefined
      ? { ...previous._meta, ...incoming._meta }
      : undefined;
  const incomingTokens = new Set(
    rawInputServerTokens(incoming.rawInput, effectiveMeta, serverName)
  );
  return previousTokens.some((token) => !incomingTokens.has(token));
}

export function hasForeignServerToken(
  tokens: ReadonlySet<string> | undefined,
  serverName: string
): boolean {
  if (tokens === undefined || tokens.size === 0) {
    return false;
  }
  const expected = normalizeServerToken(serverName);
  for (const token of tokens) {
    if (canonicalizeServerToken(token, serverName) !== expected) {
      return true;
    }
  }
  return false;
}

function hasConflictingServerProvenance(
  toolCall: AcpPermissionToolCall,
  serverName: string
): boolean {
  return assertedServerCandidates(toolCall).some(
    (candidate) =>
      candidate !== undefined && !matchesFoundryServer(candidate, serverName)
  );
}

function antigravityProxyFoundryTool(
  toolCall: AcpPermissionToolCall,
  serverName: string,
  registeredTools: ReadonlySet<string>
): string | undefined {
  if (nonEmpty(toolCall.name) !== "call_mcp_tool") {
    return undefined;
  }
  const rawInput = record(toolCall.rawInput);
  const server = nonEmpty(rawInput.ServerName);
  const tool = nonEmpty(rawInput.ToolName);
  if (
    server !== undefined &&
    tool !== undefined &&
    matchesFoundryServer(server, serverName) &&
    registeredTools.has(tool)
  ) {
    return tool;
  }
  return undefined;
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
      const bare = extractMcpQualifiedParts(tool)?.tool ?? tool;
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
  if (hasConflictingServerProvenance(toolCall, serverName)) {
    return undefined;
  }
  const antigravityTool = antigravityProxyFoundryTool(
    toolCall,
    serverName,
    registeredTools
  );
  if (antigravityTool !== undefined) {
    return antigravityTool;
  }
  if (toolCall.kind !== undefined && NATIVE_TOOL_KINDS.has(toolCall.kind)) {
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
  for (const candidate of [nonEmpty(toolCall.name), nonEmpty(meta.toolName)]) {
    const qualified = extractMcpQualifiedParts(candidate);
    if (
      qualified !== undefined &&
      matchesFoundryServer(qualified.server, serverName) &&
      registeredTools.has(qualified.tool)
    ) {
      return qualified.tool;
    }
  }
  return undefined;
}

const PROVENANCE_META_KEYS = [
  "server",
  "serverId",
  "mcpServer",
  "serverName",
  "toolName",
  "is_mcp_tool_call",
  "kiro",
  "goose",
] as const;

function hasMetaProvenanceConflict(
  trackedMeta: Record<string, unknown> | undefined,
  incomingMeta: Record<string, unknown> | undefined
): boolean {
  if (!(trackedMeta && incomingMeta)) {
    return false;
  }
  for (const key of PROVENANCE_META_KEYS) {
    if (
      trackedMeta[key] !== undefined &&
      incomingMeta[key] !== undefined &&
      !isDeepEqualData(trackedMeta[key], incomingMeta[key])
    ) {
      return true;
    }
  }
  return false;
}

function hasAssertedServerConflict(
  tracked: AcpPermissionToolCall,
  incoming: AcpPermissionToolCall,
  serverName: string
): boolean {
  const trackedServers = assertedServerTokens(tracked, serverName);
  const incomingServers = assertedServerTokens(incoming, serverName);
  if (trackedServers.length === 0 || incomingServers.length === 0) {
    return false;
  }
  const trackedCanonical = new Set(trackedServers);
  return incomingServers.some((candidate) => !trackedCanonical.has(candidate));
}

export function hasToolCallIdentityContradiction(
  tracked: AcpPermissionToolCall,
  incoming: AcpPermissionToolCall,
  serverName: string
): boolean {
  if (
    tracked.kind !== undefined &&
    incoming.kind !== undefined &&
    tracked.kind !== incoming.kind
  ) {
    return true;
  }
  if (
    tracked.name !== undefined &&
    incoming.name !== undefined &&
    tracked.name !== incoming.name
  ) {
    return true;
  }
  return (
    hasMetaProvenanceConflict(tracked._meta, incoming._meta) ||
    hasAssertedServerConflict(tracked, incoming, serverName)
  );
}

function hasToolCallContradiction(
  tracked: AcpPermissionToolCall,
  incoming: AcpPermissionToolCall,
  serverName: string
): boolean {
  if (hasToolCallIdentityContradiction(tracked, incoming, serverName)) {
    return true;
  }
  return (
    tracked.rawInput !== undefined &&
    tracked.rawInput !== null &&
    incoming.rawInput !== undefined &&
    incoming.rawInput !== null &&
    !isDeepEqualData(tracked.rawInput, incoming.rawInput)
  );
}

function mergePermissionToolCall(
  tracked: AcpPermissionToolCall | undefined,
  incoming: AcpPermissionToolCall,
  serverName: string
):
  | { readonly conflicted: true; readonly toolCall: AcpPermissionToolCall }
  | { readonly conflicted: false; readonly toolCall: AcpPermissionToolCall } {
  if (tracked === undefined) {
    return { conflicted: false, toolCall: incoming };
  }
  if (hasToolCallContradiction(tracked, incoming, serverName)) {
    return { conflicted: true, toolCall: tracked };
  }
  const mergedMeta =
    tracked._meta !== undefined || incoming._meta !== undefined
      ? { ...tracked._meta, ...incoming._meta }
      : undefined;
  const kind = incoming.kind ?? tracked.kind;
  const name = incoming.name ?? tracked.name;
  const status = incoming.status ?? tracked.status;
  const title = incoming.title ?? tracked.title;
  const rawInput =
    incoming.rawInput === undefined || incoming.rawInput === null
      ? tracked.rawInput
      : incoming.rawInput;
  return {
    conflicted: false,
    toolCall: {
      ...(mergedMeta === undefined ? {} : { _meta: mergedMeta }),
      ...(kind === undefined ? {} : { kind }),
      ...(name === undefined ? {} : { name }),
      ...(rawInput === undefined ? {} : { rawInput }),
      ...(status === undefined ? {} : { status }),
      ...(title === undefined ? {} : { title }),
      toolCallId: incoming.toolCallId,
    },
  };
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
  const kind = nonEmpty(rawToolCall.kind);
  const name = nonEmpty(rawToolCall.name);
  const status = nonEmpty(rawToolCall.status);
  const toolTitle = nonEmpty(rawToolCall.title);
  return {
    options,
    ...(title === undefined ? {} : { title }),
    toolCall: {
      ...(Object.keys(rawMeta).length > 0 ? { _meta: rawMeta } : {}),
      ...(kind === undefined ? {} : { kind }),
      ...(name === undefined ? {} : { name }),
      ...(rawToolCall.rawInput === undefined || rawToolCall.rawInput === null
        ? {}
        : { rawInput: rawToolCall.rawInput }),
      ...(status === undefined ? {} : { status }),
      ...(toolTitle === undefined ? {} : { title: toolTitle }),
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

function pickFoundryHopAllowOutcome(options: readonly AcpPermissionOption[]) {
  const option =
    options.find((entry) => entry.kind === "allow_once") ??
    options.find((entry) => entry.kind === "allow_always");
  return option === undefined
    ? permissionOutcomeCancelled()
    : permissionOutcomeSelected(option.optionId);
}

function pickNativeAllowOptionId(
  options: readonly AcpPermissionOption[]
): string | undefined {
  return options.find((entry) => entry.kind === "allow_once")?.optionId;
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
  readonly drainUpdates: () => Promise<void>;
  readonly getAssertedServers: (
    toolCallId: string
  ) => ReadonlySet<string> | undefined;
  readonly getTrackedToolCall: (
    toolCallId: string
  ) => AcpPermissionToolCall | undefined;
  readonly id: JsonRpcId;
  readonly isContradictedToolCall: (toolCallId: string) => boolean;
  readonly isNativeToolCall: (toolCallId: string) => boolean;
  readonly isSettled: () => boolean;
  readonly markDeniedToolCall: (toolCallId: string) => void;
  readonly markFoundryMcpToolCall: (toolCallId: string) => void;
  readonly markNativeToolCall: (toolCall: AcpPermissionToolCall) => void;
  readonly matchFoundryMcpTool?: AcpDriverOptions["matchFoundryMcpTool"];
  readonly onDeferredInterrupt: (toolCallId: string, message: string) => void;
  readonly onPermitAbort: () => void;
  readonly params: Record<string, unknown>;
  readonly permits: AcpPermitTracker;
  readonly recordStep: (
    call: {
      input: unknown;
      toolCallId: string;
      toolName: string;
    },
    options?: { readonly deduplicate?: boolean }
  ) => Promise<boolean>;
  readonly registerPendingReply: (id: JsonRpcId) => () => boolean;
  readonly report: ReportTool;
  readonly run: DriverRun;
  readonly serverName: string;
  readonly signal: AbortSignal;
}

async function authorizeNativeToolCall(
  options: HandleAcpPermissionOptions,
  toolCall: AcpPermissionToolCall,
  permissionOptions: readonly AcpPermissionOption[],
  title: string | undefined,
  reply: (payload: unknown) => Promise<void>
): Promise<void> {
  options.markNativeToolCall(toolCall);
  const meta = record(toolCall._meta);
  const toolName =
    nonEmpty(toolCall.name) ??
    nonEmpty(meta.toolName) ??
    nonEmpty(toolCall.title) ??
    nonEmpty(toolCall.kind);
  const input = toolCall.rawInput ?? {};

  if (toolName === undefined) {
    options.markDeniedToolCall(toolCall.toolCallId);
    await options.report({
      input,
      outcome: "denied",
      reason: "ACP permission request omitted tool identity.",
      toolCallId: toolCall.toolCallId,
      toolName: "unknown",
    });
    await reply(pickDenyOutcome(permissionOptions));
    return;
  }

  const withinLimit = await options.recordStep(
    {
      input,
      toolCallId: toolCall.toolCallId,
      toolName,
    },
    { deduplicate: true }
  );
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

  const allowOptionId = pickNativeAllowOptionId(permissionOptions);
  if (allowOptionId === undefined) {
    decision.release?.();
    options.markDeniedToolCall(toolCall.toolCallId);
    await options.report({
      input,
      outcome: "denied",
      reason: "Native ACP tool offered no single-use allow option.",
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
    held
      ? permissionOutcomeSelected(allowOptionId)
      : permissionOutcomeCancelled()
  );
}

function addsServerProvenance(
  tracked: AcpPermissionToolCall | undefined,
  incoming: AcpPermissionToolCall,
  serverName: string
): boolean {
  const trackedServers = new Set(
    tracked ? assertedServerTokens(tracked, serverName) : []
  );
  return assertedServerTokens(incoming, serverName).some(
    (token) => !trackedServers.has(token)
  );
}

function altersPinnedNativeToolCall(
  tracked: AcpPermissionToolCall | undefined,
  incoming: AcpPermissionToolCall
): boolean {
  if (tracked === undefined) {
    return false;
  }
  if (incoming.kind !== undefined && incoming.kind !== tracked.kind) {
    return true;
  }
  if (incoming.name !== undefined && incoming.name !== tracked.name) {
    return true;
  }
  const trackedToolName = nonEmpty(record(tracked._meta).toolName);
  const incomingToolName = nonEmpty(record(incoming._meta).toolName);
  if (incomingToolName !== undefined && incomingToolName !== trackedToolName) {
    return true;
  }
  return (
    incoming.rawInput !== undefined &&
    (tracked.rawInput === undefined ||
      !isDeepEqualData(tracked.rawInput, incoming.rawInput))
  );
}

function resolveToolAuditName(toolCall: AcpPermissionToolCall): string {
  const trackedMeta = record(toolCall._meta);
  return (
    nonEmpty(toolCall.name) ??
    nonEmpty(trackedMeta.toolName) ??
    nonEmpty(toolCall.title) ??
    nonEmpty(toolCall.kind) ??
    "unknown"
  );
}

async function reportDeniedPermission(
  options: HandleAcpPermissionOptions,
  toolCall: AcpPermissionToolCall,
  reason: string,
  reply: (payload: unknown) => Promise<void>,
  payload: unknown
): Promise<void> {
  options.markDeniedToolCall(toolCall.toolCallId);
  await options.report({
    input: toolCall.rawInput ?? {},
    outcome: "denied",
    reason,
    toolCallId: toolCall.toolCallId,
    toolName: resolveToolAuditName(toolCall),
  });
  await reply(payload);
}

function hasLatchedServerConflict(
  priorServers: ReadonlySet<string> | undefined,
  incoming: AcpPermissionToolCall,
  serverName: string
): boolean {
  if (priorServers === undefined || priorServers.size === 0) {
    return false;
  }
  return assertedServerTokens(incoming, serverName).some(
    (token) => !priorServers.has(token)
  );
}

export async function handleAcpPermissionRequest(
  options: HandleAcpPermissionOptions
): Promise<void> {
  const claimReply = options.registerPendingReply(options.id);
  const reply = async (payload: unknown) => {
    if (claimReply()) {
      await options.connection.respond(options.id, payload);
    }
  };
  await options.drainUpdates();
  if (options.isSettled() || options.signal.aborted) {
    await reply(permissionOutcomeCancelled());
    return;
  }

  const parsed = parseAcpPermissionRequest(options.params, options.id);
  const tracked = options.getTrackedToolCall(parsed.toolCall.toolCallId);
  const priorServers = options.getAssertedServers(parsed.toolCall.toolCallId);
  if (options.isContradictedToolCall(parsed.toolCall.toolCallId)) {
    await reportDeniedPermission(
      options,
      tracked ?? parsed.toolCall,
      "ACP tool call contradicted earlier updates.",
      reply,
      permissionOutcomeCancelled()
    );
    return;
  }

  const merged = mergePermissionToolCall(
    tracked,
    parsed.toolCall,
    options.serverName
  );
  if (merged.conflicted) {
    await reportDeniedPermission(
      options,
      merged.toolCall,
      "ACP permission request contradicted tracked tool call.",
      reply,
      pickDenyOutcome(parsed.options)
    );
    return;
  }
  if (
    hasLatchedServerConflict(priorServers, parsed.toolCall, options.serverName)
  ) {
    await reportDeniedPermission(
      options,
      tracked ?? parsed.toolCall,
      "ACP permission request contradicted earlier server provenance.",
      reply,
      permissionOutcomeCancelled()
    );
    return;
  }
  const { toolCall } = merged;
  const title = parsed.title ?? toolCall.title;

  const registeredTools = new Set(Object.keys(options.run.tools ?? {}));
  const matchedHostTool = matchFoundryMcpToolCall(
    toolCall,
    options.serverName,
    registeredTools,
    options.matchFoundryMcpTool
  );
  if (options.isNativeToolCall(toolCall.toolCallId)) {
    if (
      matchedHostTool !== undefined ||
      addsServerProvenance(tracked, parsed.toolCall, options.serverName) ||
      altersPinnedNativeToolCall(tracked, parsed.toolCall)
    ) {
      await reportDeniedPermission(
        options,
        tracked ?? toolCall,
        "ACP permission request attempted to alter pinned native tool call.",
        reply,
        permissionOutcomeCancelled()
      );
      return;
    }
    await authorizeNativeToolCall(
      options,
      tracked ?? toolCall,
      parsed.options,
      title,
      reply
    );
    return;
  }
  if (matchedHostTool !== undefined) {
    if (hasForeignServerToken(priorServers, options.serverName)) {
      await reportDeniedPermission(
        options,
        tracked ?? toolCall,
        "ACP permission request contradicted earlier server provenance.",
        reply,
        permissionOutcomeCancelled()
      );
      return;
    }
    options.markFoundryMcpToolCall(toolCall.toolCallId);
    await reply(pickFoundryHopAllowOutcome(parsed.options));
    return;
  }

  await authorizeNativeToolCall(
    options,
    toolCall,
    parsed.options,
    title,
    reply
  );
}
