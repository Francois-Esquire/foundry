import { isDeepEqualData } from "ai";
import { nonEmpty, record } from "../harness/payload";
import type {
  AcpDriverOptions,
  AcpPermissionToolCall,
  AcpToolCallDialect,
} from "./types";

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
const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled"]);

export function isNativeAcpToolKind(kind: string | undefined): boolean {
  return kind !== undefined && NATIVE_TOOL_KINDS.has(kind);
}

export function normalizeAcpServerToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "_");
}

function canonicalizeToken(
  candidate: string,
  serverName: string,
  dialect?: AcpToolCallDialect
): string {
  const expected = normalizeAcpServerToken(serverName);
  const normalized = normalizeAcpServerToken(candidate);
  if (normalized === expected) {
    return expected;
  }
  const dialectToken = dialect?.canonicalizeServerToken?.(
    candidate,
    serverName
  );
  return dialectToken === undefined
    ? normalized
    : normalizeAcpServerToken(dialectToken);
}

export function matchesAcpServerName(
  candidate: string,
  serverName: string,
  dialect?: AcpToolCallDialect
): boolean {
  return (
    canonicalizeToken(candidate, serverName, dialect) ===
    normalizeAcpServerToken(serverName)
  );
}

export function parseAcpToolCall(
  raw: Record<string, unknown>,
  toolCallId: string
): AcpPermissionToolCall {
  const rawMeta = record(raw._meta);
  const kind = nonEmpty(raw.kind);
  const name = nonEmpty(raw.name);
  const status = nonEmpty(raw.status);
  const title = nonEmpty(raw.title);
  return {
    ...(Object.keys(rawMeta).length > 0 ? { _meta: rawMeta } : {}),
    ...(kind === undefined ? {} : { kind }),
    ...(name === undefined ? {} : { name }),
    ...(raw.rawInput === undefined || raw.rawInput === null
      ? {}
      : { rawInput: raw.rawInput }),
    ...(status === undefined ? {} : { status }),
    ...(title === undefined ? {} : { title }),
    toolCallId,
  };
}

export function resolveAcpToolName(
  toolCall: AcpPermissionToolCall
): string | undefined {
  return (
    nonEmpty(toolCall.name) ??
    nonEmpty(record(toolCall._meta).toolName) ??
    nonEmpty(toolCall.title) ??
    nonEmpty(toolCall.kind)
  );
}

function extractMcpQualifiedParts(
  candidate: string | undefined
): { readonly server: string; readonly tool: string } | undefined {
  const match =
    candidate === undefined
      ? null
      : MCP_QUALIFIED_PATTERN.exec(candidate.trim());
  return match?.[1] !== undefined && match[2] !== undefined
    ? { server: match[1], tool: match[2] }
    : undefined;
}

function metaServerCandidates(
  meta: Record<string, unknown>
): readonly (string | undefined)[] {
  return [
    nonEmpty(meta.serverId),
    nonEmpty(meta.mcpServer),
    nonEmpty(meta.serverName),
    nonEmpty(meta.server),
    nonEmpty(record(meta.kiro).serverName),
    nonEmpty(record(record(meta.goose).toolCall).extensionName),
  ];
}

export function hasMatchingAcpMetaServer(
  meta: Record<string, unknown>,
  serverName: string
): boolean {
  return metaServerCandidates(meta).some(
    (candidate) =>
      candidate !== undefined && matchesAcpServerName(candidate, serverName)
  );
}

type AcpToolMatcher = NonNullable<AcpDriverOptions["matchFoundryMcpTool"]>;

const matcherDialects = new WeakMap<AcpToolMatcher, AcpToolCallDialect>();

export function registerAcpToolMatcherDialect(
  matcher: AcpToolMatcher,
  dialect: AcpToolCallDialect
): void {
  matcherDialects.set(matcher, dialect);
}

function rawInputServerTokens(
  rawInput: unknown,
  meta: Record<string, unknown> | undefined,
  serverName: string,
  dialect?: AcpToolCallDialect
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
    .map((candidate) => canonicalizeToken(candidate, serverName, dialect));
}

function assertedServerTokens(
  toolCall: AcpPermissionToolCall,
  serverName: string,
  dialect?: AcpToolCallDialect
): readonly string[] {
  const meta = record(toolCall._meta);
  return [
    extractMcpQualifiedParts(nonEmpty(toolCall.name))?.server,
    extractMcpQualifiedParts(nonEmpty(meta.toolName))?.server,
    ...metaServerCandidates(meta),
  ]
    .filter((entry): entry is string => entry !== undefined)
    .map((candidate) => canonicalizeToken(candidate, serverName, dialect))
    .concat(
      rawInputServerTokens(
        toolCall.rawInput,
        toolCall._meta,
        serverName,
        dialect
      )
    );
}

export function hasConflictingAcpServerProvenance(
  toolCall: AcpPermissionToolCall,
  serverName: string,
  dialect?: AcpToolCallDialect
): boolean {
  const expected = normalizeAcpServerToken(serverName);
  return assertedServerTokens(toolCall, serverName, dialect).some(
    (token) => token !== expected
  );
}

function matchStructuredFoundryTool(
  toolCall: AcpPermissionToolCall,
  serverName: string,
  registeredTools: ReadonlySet<string>,
  dialect?: AcpToolCallDialect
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
      matchesAcpServerName(server, serverName, dialect)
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
    matchesAcpServerName(kiroServer, serverName, dialect) &&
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
  dialect?: AcpToolCallDialect
): string | undefined {
  if (
    registeredTools.size === 0 ||
    hasConflictingAcpServerProvenance(toolCall, serverName, dialect) ||
    isNativeAcpToolKind(toolCall.kind)
  ) {
    return undefined;
  }
  const structured = matchStructuredFoundryTool(
    toolCall,
    serverName,
    registeredTools,
    dialect
  );
  if (structured !== undefined) {
    return structured;
  }
  const meta = record(toolCall._meta);
  for (const candidate of [nonEmpty(toolCall.name), nonEmpty(meta.toolName)]) {
    const qualified = extractMcpQualifiedParts(candidate);
    if (
      qualified !== undefined &&
      matchesAcpServerName(qualified.server, serverName, dialect) &&
      registeredTools.has(qualified.tool)
    ) {
      return qualified.tool;
    }
  }
  return undefined;
}

function mergeToolCallFields(
  previous: AcpPermissionToolCall,
  incoming: AcpPermissionToolCall
): AcpPermissionToolCall {
  const mergedMeta =
    previous._meta !== undefined || incoming._meta !== undefined
      ? { ...previous._meta, ...incoming._meta }
      : undefined;
  const kind = incoming.kind ?? previous.kind;
  const name = incoming.name ?? previous.name;
  const status = incoming.status ?? previous.status;
  const title = incoming.title ?? previous.title;
  const rawInput =
    incoming.rawInput === undefined || incoming.rawInput === null
      ? previous.rawInput
      : incoming.rawInput;
  return {
    ...(mergedMeta === undefined ? {} : { _meta: mergedMeta }),
    ...(kind === undefined ? {} : { kind }),
    ...(name === undefined ? {} : { name }),
    ...(rawInput === undefined ? {} : { rawInput }),
    ...(status === undefined ? {} : { status }),
    ...(title === undefined ? {} : { title }),
    toolCallId: incoming.toolCallId,
  };
}

function altersPinnedNativeToolCall(
  tracked: AcpPermissionToolCall | undefined,
  incoming: AcpPermissionToolCall
): boolean {
  if (tracked === undefined) {
    return false;
  }
  const incomingMetaTool = nonEmpty(record(incoming._meta).toolName);
  return (
    (incoming.kind !== undefined && incoming.kind !== tracked.kind) ||
    (incoming.name !== undefined && incoming.name !== tracked.name) ||
    (incomingMetaTool !== undefined &&
      incomingMetaTool !== nonEmpty(record(tracked._meta).toolName)) ||
    (incoming.rawInput !== undefined &&
      (tracked.rawInput === undefined ||
        !isDeepEqualData(tracked.rawInput, incoming.rawInput)))
  );
}

interface ToolCallEntry {
  readonly assertedServers: Set<string>;
  classification: "unknown" | "native" | "foundry";
  contradicted: boolean;
  deferred: boolean;
  denied: boolean;
  stepCounted: boolean;
  toolCall?: AcpPermissionToolCall;
}

export type AcpPermissionEvaluation =
  | {
      readonly action: "deny";
      readonly outcome: "cancel" | "deny";
      readonly reason: string;
      readonly toolCall: AcpPermissionToolCall;
    }
  | {
      readonly action: "allow-foundry-hop" | "authorize-native";
      readonly toolCall: AcpPermissionToolCall;
    };

export interface AcpToolCallLedgerOptions {
  readonly dialect?: AcpToolCallDialect | undefined;
  readonly matchFoundryMcpTool?:
    | AcpDriverOptions["matchFoundryMcpTool"]
    | undefined;
  readonly serverName: string;
}

export class AcpToolCallLedger {
  private readonly dialect: AcpToolCallDialect | undefined;
  private readonly entries = new Map<string, ToolCallEntry>();
  private limitExceeded: boolean;
  private readonly normalizedServerName: string;
  private readonly options: AcpToolCallLedgerOptions;
  private steps = 0;

  constructor(options: AcpToolCallLedgerOptions) {
    this.options = options;
    this.limitExceeded = false;
    this.dialect =
      options.dialect ??
      (options.matchFoundryMcpTool === undefined
        ? undefined
        : matcherDialects.get(options.matchFoundryMcpTool));
    this.normalizedServerName = normalizeAcpServerToken(options.serverName);
  }

  reset(): void {
    this.entries.clear();
    this.steps = 0;
    this.limitExceeded = false;
  }

  markDenied(toolCallId: string): void {
    this.ensureEntry(toolCallId).denied = true;
  }

  isDenied(toolCallId: string): boolean {
    return this.entries.get(toolCallId)?.denied === true;
  }

  markDeferred(toolCallId: string): void {
    this.ensureEntry(toolCallId).deferred = true;
  }

  isDeferred(toolCallId: string): boolean {
    return this.entries.get(toolCallId)?.deferred === true;
  }

  recordStep(
    toolCallId: string,
    maxSteps: number,
    deduplicate = true
  ): "ok" | "exceeded-now" | "already-exceeded" {
    if (this.limitExceeded) {
      return "already-exceeded";
    }
    const entry =
      deduplicate && toolCallId !== "unknown"
        ? this.ensureEntry(toolCallId)
        : undefined;
    if (!entry?.stepCounted) {
      if (entry !== undefined) {
        entry.stepCounted = true;
      }
      this.steps += 1;
    }
    if (this.steps > maxSteps) {
      this.limitExceeded = true;
      return "exceeded-now";
    }
    return "ok";
  }

  observeUpdate(
    update: Record<string, unknown>,
    context: {
      readonly hasActiveMcpBridge: boolean;
      readonly registeredTools: ReadonlySet<string>;
    }
  ): {
    readonly isFoundryMcp: boolean;
    readonly isTerminal: boolean;
    readonly state: AcpPermissionToolCall;
  } {
    const toolCallId = nonEmpty(update.toolCallId) ?? "unknown";
    const incoming = parseAcpToolCall(update, toolCallId);
    const entry = this.ensureEntry(toolCallId);
    const previous = entry.toolCall;

    if (previous === undefined) {
      entry.toolCall = incoming;
      this.recordServers(entry, incoming);
    } else if (entry.classification === "native") {
      entry.toolCall = {
        ...previous,
        ...(incoming.status === undefined ? {} : { status: incoming.status }),
        toolCallId,
      };
    } else if (
      this.hasIdentityContradiction(previous, incoming) ||
      this.hasServerOutside(entry.assertedServers, incoming) ||
      this.hasRawInputServerDrop(previous, incoming)
    ) {
      entry.contradicted = true;
      this.recordServers(entry, incoming);
      entry.toolCall = {
        ...previous,
        ...(incoming.status === undefined ? {} : { status: incoming.status }),
        toolCallId,
      };
    } else {
      const merged = mergeToolCallFields(previous, incoming);
      entry.toolCall = merged;
      this.recordServers(entry, incoming);
      this.recordServers(entry, merged);
    }

    const state = entry.toolCall;
    let isFoundryMcp = entry.classification === "foundry";
    if (
      !isFoundryMcp &&
      entry.classification !== "native" &&
      !entry.stepCounted &&
      !entry.contradicted &&
      !entry.denied &&
      !this.hasForeignServer(entry) &&
      context.hasActiveMcpBridge &&
      this.matchFoundry(state, context.registeredTools) !== undefined
    ) {
      entry.classification = "foundry";
      isFoundryMcp = true;
    }
    return {
      isFoundryMcp,
      isTerminal:
        state.status !== undefined && TERMINAL_TOOL_STATUSES.has(state.status),
      state,
    };
  }

  evaluatePermission(
    incoming: AcpPermissionToolCall,
    registeredTools: ReadonlySet<string>
  ): AcpPermissionEvaluation {
    const entry = this.entries.get(incoming.toolCallId);
    const tracked = entry?.toolCall;
    const conflict = this.checkPermissionConflict(entry, tracked, incoming);
    if (conflict !== undefined) {
      return conflict;
    }
    const toolCall =
      tracked === undefined ? incoming : mergeToolCallFields(tracked, incoming);
    const matched = this.matchFoundry(toolCall, registeredTools);
    if (entry?.classification === "native") {
      return this.evaluatePinnedNative(tracked, incoming, toolCall, matched);
    }
    if (matched !== undefined) {
      return this.evaluateFoundryHop(entry, tracked, toolCall);
    }
    this.markNative(toolCall);
    return { action: "authorize-native", toolCall };
  }

  private checkPermissionConflict(
    entry: ToolCallEntry | undefined,
    tracked: AcpPermissionToolCall | undefined,
    incoming: AcpPermissionToolCall
  ): AcpPermissionEvaluation | undefined {
    if (entry?.contradicted) {
      return {
        action: "deny",
        outcome: "cancel",
        reason: "ACP tool call contradicted earlier updates.",
        toolCall: tracked ?? incoming,
      };
    }
    const rawInputConflict =
      tracked?.rawInput !== undefined &&
      tracked.rawInput !== null &&
      incoming.rawInput !== undefined &&
      incoming.rawInput !== null &&
      !isDeepEqualData(tracked.rawInput, incoming.rawInput);
    if (
      tracked !== undefined &&
      (this.hasIdentityContradiction(tracked, incoming) || rawInputConflict)
    ) {
      return {
        action: "deny",
        outcome: "deny",
        reason: "ACP permission request contradicted tracked tool call.",
        toolCall: tracked,
      };
    }
    if (entry && this.hasServerOutside(entry.assertedServers, incoming)) {
      return {
        action: "deny",
        outcome: "cancel",
        reason:
          "ACP permission request contradicted earlier server provenance.",
        toolCall: tracked ?? incoming,
      };
    }
    return undefined;
  }

  private evaluatePinnedNative(
    tracked: AcpPermissionToolCall | undefined,
    incoming: AcpPermissionToolCall,
    toolCall: AcpPermissionToolCall,
    matched: string | undefined
  ): AcpPermissionEvaluation {
    const trackedSet = new Set(tracked ? this.tokensOf(tracked) : []);
    if (
      matched !== undefined ||
      this.tokensOf(incoming).some((token) => !trackedSet.has(token)) ||
      altersPinnedNativeToolCall(tracked, incoming)
    ) {
      return {
        action: "deny",
        outcome: "cancel",
        reason:
          "ACP permission request attempted to alter pinned native tool call.",
        toolCall: tracked ?? toolCall,
      };
    }
    const pinned = tracked ?? toolCall;
    this.markNative(pinned);
    return { action: "authorize-native", toolCall: pinned };
  }

  private evaluateFoundryHop(
    entry: ToolCallEntry | undefined,
    tracked: AcpPermissionToolCall | undefined,
    toolCall: AcpPermissionToolCall
  ): AcpPermissionEvaluation {
    if (this.hasForeignServer(entry) || entry?.denied) {
      return {
        action: "deny",
        outcome: "cancel",
        reason:
          "ACP permission request contradicted earlier server provenance.",
        toolCall: tracked ?? toolCall,
      };
    }
    const target = this.ensureEntry(toolCall.toolCallId);
    target.classification = "foundry";
    if (target.stepCounted) {
      target.stepCounted = false;
      this.steps = Math.max(0, this.steps - 1);
    }
    return { action: "allow-foundry-hop", toolCall };
  }

  private ensureEntry(toolCallId: string): ToolCallEntry {
    let entry = this.entries.get(toolCallId);
    if (entry === undefined) {
      entry = {
        assertedServers: new Set(),
        classification: "unknown",
        contradicted: false,
        deferred: false,
        denied: false,
        stepCounted: false,
      };
      this.entries.set(toolCallId, entry);
    }
    return entry;
  }

  private tokensOf(toolCall: AcpPermissionToolCall): readonly string[] {
    return assertedServerTokens(
      toolCall,
      this.options.serverName,
      this.dialect
    );
  }

  private matchFoundry(
    toolCall: AcpPermissionToolCall,
    registeredTools: ReadonlySet<string>
  ): string | undefined {
    if (registeredTools.size === 0) {
      return undefined;
    }
    if (this.options.matchFoundryMcpTool !== undefined) {
      const matched = this.options.matchFoundryMcpTool(
        toolCall,
        this.options.serverName,
        registeredTools
      );
      return matched !== undefined && registeredTools.has(matched)
        ? matched
        : undefined;
    }
    return matchFoundryMcpToolCall(
      toolCall,
      this.options.serverName,
      registeredTools,
      this.dialect
    );
  }

  private recordServers(
    entry: ToolCallEntry,
    toolCall: AcpPermissionToolCall
  ): void {
    for (const token of this.tokensOf(toolCall)) {
      entry.assertedServers.add(token);
    }
  }

  private hasForeignServer(entry: ToolCallEntry | undefined): boolean {
    if (!entry?.assertedServers.size) {
      return false;
    }
    for (const token of entry.assertedServers) {
      if (
        canonicalizeToken(token, this.options.serverName, this.dialect) !==
        this.normalizedServerName
      ) {
        return true;
      }
    }
    return false;
  }

  private hasServerOutside(
    allowed: ReadonlySet<string>,
    incoming: AcpPermissionToolCall
  ): boolean {
    return (
      allowed.size > 0 &&
      this.tokensOf(incoming).some((token) => !allowed.has(token))
    );
  }

  private hasRawInputServerDrop(
    previous: AcpPermissionToolCall,
    incoming: AcpPermissionToolCall
  ): boolean {
    if (incoming.rawInput === undefined) {
      return false;
    }
    const previousTokens = rawInputServerTokens(
      previous.rawInput,
      previous._meta,
      this.options.serverName,
      this.dialect
    );
    if (previousTokens.length === 0) {
      return false;
    }
    const effectiveMeta =
      previous._meta !== undefined || incoming._meta !== undefined
        ? { ...previous._meta, ...incoming._meta }
        : undefined;
    const incomingSet = new Set(
      rawInputServerTokens(
        incoming.rawInput,
        effectiveMeta,
        this.options.serverName,
        this.dialect
      )
    );
    return previousTokens.some((token) => !incomingSet.has(token));
  }

  private hasIdentityContradiction(
    tracked: AcpPermissionToolCall,
    incoming: AcpPermissionToolCall
  ): boolean {
    const metaConflict =
      tracked._meta !== undefined &&
      incoming._meta !== undefined &&
      PROVENANCE_META_KEYS.some(
        (key) =>
          tracked._meta?.[key] !== undefined &&
          incoming._meta?.[key] !== undefined &&
          !isDeepEqualData(tracked._meta[key], incoming._meta[key])
      );
    if (
      (tracked.kind !== undefined &&
        incoming.kind !== undefined &&
        tracked.kind !== incoming.kind) ||
      (tracked.name !== undefined &&
        incoming.name !== undefined &&
        tracked.name !== incoming.name) ||
      metaConflict
    ) {
      return true;
    }
    return this.hasServerOutside(new Set(this.tokensOf(tracked)), incoming);
  }

  private markNative(toolCall: AcpPermissionToolCall): void {
    const entry = this.ensureEntry(toolCall.toolCallId);
    this.recordServers(entry, toolCall);
    if (entry.classification !== "native") {
      entry.classification = "native";
      entry.toolCall = toolCall;
    }
  }
}
