import type { HarnessActivity, StreamPart } from "@foundry/core/agents";
import { createNativeActivities } from "../harness/native-activity";
import { nonEmpty, record } from "../harness/payload";
import { type DriverRun, toolReporter } from "../harness/tool-report";
import {
  assertedServerTokens,
  hasForeignServerToken,
  hasRawInputServerProvenanceDrop,
  hasToolCallIdentityContradiction,
  matchFoundryMcpToolCall,
} from "./permissions";
import type { AcpDriverOptions, AcpPermissionToolCall } from "./types";

export interface AcpUsageCounters {
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly thoughtTokens?: number;
  readonly totalTokens: number;
}

export interface AcpEventsOptions {
  readonly agentId: string;
  readonly driverId: string;
  readonly hasActiveMcpBridge: () => boolean;
  readonly isAccepting: () => boolean;
  readonly isDeferredToolCall: (toolCallId: string) => boolean;
  readonly matchFoundryMcpTool?: AcpDriverOptions["matchFoundryMcpTool"];
  readonly onToolCompleted: (toolCallId: string) => void;
  readonly push: (part: StreamPart) => void;
  readonly run: DriverRun;
  readonly serverName: string;
  readonly stop: (error: Error) => void;
}

const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled"]);

function optionalNonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

export function parseAcpUsage(value: unknown): AcpUsageCounters | undefined {
  const usage = record(value);
  const inputTokens = optionalNonNegativeInt(usage.inputTokens);
  const outputTokens = optionalNonNegativeInt(usage.outputTokens);
  const totalTokens = optionalNonNegativeInt(usage.totalTokens);
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined;
  }
  const input = inputTokens ?? 0;
  const output = outputTokens ?? 0;
  const total = totalTokens ?? input + output;
  const cachedReadTokens = optionalNonNegativeInt(usage.cachedReadTokens);
  const cachedWriteTokens = optionalNonNegativeInt(usage.cachedWriteTokens);
  const thoughtTokens = optionalNonNegativeInt(usage.thoughtTokens);
  return {
    ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
    ...(cachedWriteTokens === undefined ? {} : { cachedWriteTokens }),
    inputTokens: input,
    outputTokens: output,
    ...(thoughtTokens === undefined ? {} : { thoughtTokens }),
    totalTokens: total,
  };
}

function mapFinishReason(
  stopReason: string | undefined
): Extract<StreamPart, { type: "finish" }>["finishReason"] {
  switch (stopReason) {
    case "end_turn":
      return "stop";
    case "max_tokens":
      return "length";
    case "refusal":
      return "content-filter";
    default:
      return "other";
  }
}

export function buildAcpFinishPart(
  stopReason: string | undefined,
  usage: AcpUsageCounters | undefined
): Extract<StreamPart, { type: "finish" }> {
  const inputTokens = usage?.inputTokens ?? 0;
  const outputTokens = usage?.outputTokens ?? 0;
  const totalTokens = usage?.totalTokens ?? inputTokens + outputTokens;
  return {
    finishReason: mapFinishReason(stopReason),
    rawFinishReason: stopReason,
    totalUsage: {
      inputTokenDetails: {
        cacheReadTokens: usage?.cachedReadTokens,
        cacheWriteTokens: usage?.cachedWriteTokens,
        noCacheTokens: undefined,
      },
      inputTokens,
      outputTokenDetails: {
        reasoningTokens: usage?.thoughtTokens,
        textTokens: undefined,
      },
      outputTokens,
      totalTokens,
    },
    type: "finish",
  };
}

function extractTextBlock(content: unknown): string | undefined {
  const block = record(content);
  if (block.type === "text" && typeof block.text === "string") {
    return block.text.length > 0 ? block.text : undefined;
  }
  return undefined;
}

function planStatus(
  rawStatus: unknown,
  entries: readonly Record<string, unknown>[]
): HarnessActivity["status"] {
  if (rawStatus === "completed") {
    return "complete";
  }
  if (rawStatus === "failed") {
    return "failed";
  }
  if (rawStatus === "cancelled") {
    return "cancelled";
  }
  if (entries.length === 0) {
    return "running";
  }
  if (entries.every((entry) => entry.status === "completed")) {
    return "complete";
  }
  return "running";
}

function planSummary(entries: readonly Record<string, unknown>[]): string {
  const completed = entries.filter(
    (entry) => entry.status === "completed"
  ).length;
  const active = entries.find((entry) => entry.status === "in_progress");
  const activeText = nonEmpty(active?.content);
  if (activeText !== undefined) {
    return `${completed}/${entries.length} completed — ${activeText}`;
  }
  return `${completed}/${entries.length} plan steps completed`;
}

export function createAcpEvents(options: AcpEventsOptions) {
  let { run } = options;
  const activities = createNativeActivities(run, options.driverId);
  const tools = toolReporter(options.agentId, options.driverId, () => run);
  const countedSteps = new Set<string>();
  const toolStates = new Map<string, AcpPermissionToolCall>();
  const assertedServersByToolCall = new Map<string, Set<string>>();
  const foundryMcpToolCallIds = new Set<string>();
  const nativeToolCallIds = new Set<string>();
  const contradictedToolCallIds = new Set<string>();
  const deniedToolCallIds = new Set<string>();
  let steps = 0;
  let limitExceeded = false;
  let latestUsage: AcpUsageCounters | undefined;
  let chain: Promise<void> = Promise.resolve();

  const recordStep = async (
    call: {
      input: unknown;
      toolCallId: string;
      toolName: string;
    },
    stepOptions: { readonly deduplicate?: boolean } = {}
  ): Promise<boolean> => {
    if (limitExceeded) {
      return false;
    }
    const deduplicate = stepOptions.deduplicate !== false;
    if (
      !deduplicate ||
      call.toolCallId === "unknown" ||
      !countedSteps.has(call.toolCallId)
    ) {
      if (deduplicate && call.toolCallId !== "unknown") {
        countedSteps.add(call.toolCallId);
      }
      steps += 1;
    }
    if (steps > run.profile.maxSteps) {
      limitExceeded = true;
      await tools.report({
        ...call,
        outcome: "refused",
        reason: "Harness tool step limit exceeded",
      });
      options.stop(
        new Error(`${options.driverId} exceeded the harness tool step limit.`)
      );
      return false;
    }
    return true;
  };

  const parseToolUpdate = (
    update: Record<string, unknown>,
    toolCallId: string
  ): AcpPermissionToolCall => {
    const rawMeta = record(update._meta);
    const kind = nonEmpty(update.kind);
    const name = nonEmpty(update.name);
    const status = nonEmpty(update.status);
    const title = nonEmpty(update.title);
    return {
      ...(Object.keys(rawMeta).length > 0 ? { _meta: rawMeta } : {}),
      ...(kind === undefined ? {} : { kind }),
      ...(name === undefined ? {} : { name }),
      ...(update.rawInput === undefined || update.rawInput === null
        ? {}
        : { rawInput: update.rawInput }),
      ...(status === undefined ? {} : { status }),
      ...(title === undefined ? {} : { title }),
      toolCallId,
    };
  };

  const applyToolCallIdentityFields = (
    target: {
      _meta?: Record<string, unknown>;
      kind?: string;
      name?: string;
      rawInput?: unknown;
      title?: string;
    },
    previous: AcpPermissionToolCall | undefined,
    incoming: AcpPermissionToolCall
  ): void => {
    if (incoming._meta !== undefined) {
      target._meta = { ...previous?._meta, ...incoming._meta };
    }
    if (incoming.kind !== undefined) {
      target.kind = incoming.kind;
    }
    if (incoming.name !== undefined) {
      target.name = incoming.name;
    }
    if (incoming.rawInput !== undefined) {
      target.rawInput = incoming.rawInput;
    }
    if (incoming.title !== undefined) {
      target.title = incoming.title;
    }
  };

  const recordAssertedServers = (
    toolCallId: string,
    toolCall: AcpPermissionToolCall
  ): void => {
    const tokens = assertedServerTokens(toolCall, options.serverName);
    if (tokens.length === 0) {
      return;
    }
    let recorded = assertedServersByToolCall.get(toolCallId);
    if (recorded === undefined) {
      recorded = new Set<string>();
      assertedServersByToolCall.set(toolCallId, recorded);
    }
    for (const token of tokens) {
      recorded.add(token);
    }
  };

  const hasPreAuthServerContradiction = (
    toolCallId: string,
    previous: AcpPermissionToolCall,
    incoming: AcpPermissionToolCall
  ): boolean => {
    const priorServers = assertedServersByToolCall.get(toolCallId);
    if (
      priorServers !== undefined &&
      priorServers.size > 0 &&
      assertedServerTokens(incoming, options.serverName).some(
        (token) => !priorServers.has(token)
      )
    ) {
      return true;
    }
    return hasRawInputServerProvenanceDrop(
      previous,
      incoming,
      options.serverName
    );
  };

  const mergeToolCall = (
    update: Record<string, unknown>
  ): AcpPermissionToolCall => {
    const toolCallId = nonEmpty(update.toolCallId) ?? "unknown";
    const previous = toolStates.get(toolCallId);
    const incoming = parseToolUpdate(update, toolCallId);
    const next: AcpPermissionToolCall = {
      ...previous,
      toolCallId,
    };
    const mutable = next as {
      _meta?: Record<string, unknown>;
      kind?: string;
      name?: string;
      rawInput?: unknown;
      status?: string;
      title?: string;
    };
    if (incoming.status !== undefined) {
      mutable.status = incoming.status;
    }
    if (previous !== undefined && nativeToolCallIds.has(toolCallId)) {
      toolStates.set(toolCallId, next);
      return next;
    }
    if (
      previous !== undefined &&
      (hasToolCallIdentityContradiction(
        previous,
        incoming,
        options.serverName
      ) ||
        hasPreAuthServerContradiction(toolCallId, previous, incoming))
    ) {
      contradictedToolCallIds.add(toolCallId);
      recordAssertedServers(toolCallId, incoming);
      toolStates.set(toolCallId, next);
      return next;
    }
    applyToolCallIdentityFields(mutable, previous, incoming);
    recordAssertedServers(toolCallId, incoming);
    recordAssertedServers(toolCallId, next);
    toolStates.set(toolCallId, next);
    return next;
  };

  const reportTerminalToolState = async (
    state: AcpPermissionToolCall,
    call: { input: unknown; toolCallId: string; toolName: string }
  ): Promise<void> => {
    options.onToolCompleted(state.toolCallId);
    if (options.isDeferredToolCall(state.toolCallId)) {
      return;
    }
    if (state.status === "completed") {
      await tools.report({ ...call, outcome: "ran" });
      return;
    }
    if (deniedToolCallIds.has(state.toolCallId)) {
      return;
    }
    await tools.report({
      ...call,
      outcome: "failed",
      reason:
        state.status === "cancelled" ? "ACP tool cancelled" : "ACP tool failed",
    });
  };

  const isRecognizedFoundryMcpToolCall = (
    state: AcpPermissionToolCall
  ): boolean => {
    if (foundryMcpToolCallIds.has(state.toolCallId)) {
      return true;
    }
    if (
      nativeToolCallIds.has(state.toolCallId) ||
      countedSteps.has(state.toolCallId) ||
      hasForeignServerToken(
        assertedServersByToolCall.get(state.toolCallId),
        options.serverName
      ) ||
      !options.hasActiveMcpBridge()
    ) {
      return false;
    }
    const registeredTools = new Set(Object.keys(run.tools ?? {}));
    return (
      matchFoundryMcpToolCall(
        state,
        options.serverName,
        registeredTools,
        options.matchFoundryMcpTool
      ) !== undefined
    );
  };

  const handleFoundryMcpToolUpdate = (
    state: AcpPermissionToolCall
  ): boolean => {
    if (!isRecognizedFoundryMcpToolCall(state)) {
      return false;
    }
    foundryMcpToolCallIds.add(state.toolCallId);
    if (
      state.status !== undefined &&
      TERMINAL_TOOL_STATUSES.has(state.status)
    ) {
      options.onToolCompleted(state.toolCallId);
    }
    return true;
  };

  const toolCallIdentity = (state: AcpPermissionToolCall) => {
    const meta = record(state._meta);
    return {
      input: state.rawInput ?? {},
      toolCallId: state.toolCallId,
      toolName:
        nonEmpty(state.name) ??
        nonEmpty(meta.toolName) ??
        nonEmpty(state.title) ??
        nonEmpty(state.kind) ??
        "tool",
    };
  };

  const handleToolUpdate = async (
    kind: "tool_call" | "tool_call_update",
    update: Record<string, unknown>
  ): Promise<void> => {
    const state = mergeToolCall(update);
    if (handleFoundryMcpToolUpdate(state)) {
      return;
    }

    const call = toolCallIdentity(state);
    if (
      state.status === "in_progress" ||
      (kind === "tool_call" && state.status === undefined)
    ) {
      await tools.report({ ...call, outcome: "started" });
      await recordStep(call, { deduplicate: true });
    }

    if (
      state.status !== undefined &&
      TERMINAL_TOOL_STATUSES.has(state.status)
    ) {
      if (state.status === "completed" || state.status === "failed") {
        await recordStep(call, { deduplicate: true });
      }
      await reportTerminalToolState(state, call);
    }
  };

  const handlePlanUpdate = async (
    kind: "plan" | "plan_update" | "plan_removed",
    update: Record<string, unknown>
  ): Promise<void> => {
    const planId = nonEmpty(update.planId) ?? "plan";
    if (kind === "plan_removed") {
      await activities.publish(planId, {
        kind: "task",
        lifetime: "session",
        status: "complete",
        title: nonEmpty(update.title) ?? "Plan",
      });
      return;
    }
    const entries = Array.isArray(update.entries)
      ? update.entries.map((entry) => record(entry))
      : [];
    await activities.publish(planId, {
      kind: "task",
      lifetime: "session",
      status: planStatus(update.status, entries),
      summary: planSummary(entries),
      title: nonEmpty(update.title) ?? "Plan",
    });
  };

  const processUpdate = async (
    params: Record<string, unknown>
  ): Promise<void> => {
    if (!options.isAccepting()) {
      return;
    }
    const update = record(params.update);
    const kind = nonEmpty(update.sessionUpdate);
    if (kind === undefined) {
      return;
    }
    switch (kind) {
      case "agent_message_chunk": {
        const text = extractTextBlock(update.content);
        if (text !== undefined) {
          options.push({
            id: nonEmpty(update.messageId) ?? "message",
            text,
            type: "text-delta",
          });
        }
        return;
      }
      case "agent_thought_chunk": {
        const text = extractTextBlock(update.content);
        if (text !== undefined) {
          options.push({
            id: nonEmpty(update.messageId) ?? "thought",
            text,
            type: "reasoning-delta",
          });
        }
        return;
      }
      case "tool_call":
      case "tool_call_update":
        await handleToolUpdate(kind, update);
        return;
      case "plan":
      case "plan_update":
      case "plan_removed":
        await handlePlanUpdate(kind, update);
        return;
      case "usage_update": {
        const parsed = parseAcpUsage(update.usage ?? update);
        if (parsed !== undefined) {
          latestUsage = parsed;
        }
        return;
      }
      default:
        return;
    }
  };

  return {
    close: (reason?: string) => activities.close(reason),
    drain: () => chain,
    enqueueSessionUpdate(params: Record<string, unknown>) {
      if (!options.isAccepting()) {
        return;
      }
      const next = chain
        .then(() => processUpdate(params))
        .catch(() => {
          options.stop(new Error(`${options.driverId} session update failed.`));
        });
      chain = next;
    },
    getAssertedServers: (toolCallId: string) =>
      assertedServersByToolCall.get(toolCallId),
    getToolCall: (toolCallId: string) => toolStates.get(toolCallId),
    isContradictedToolCall: (toolCallId: string) =>
      contradictedToolCallIds.has(toolCallId),
    isNativeToolCall: (toolCallId: string) => nativeToolCallIds.has(toolCallId),
    latestUsage: () => latestUsage,
    markDeniedToolCall(toolCallId: string) {
      deniedToolCallIds.add(toolCallId);
    },
    markFoundryMcpToolCall(toolCallId: string) {
      if (nativeToolCallIds.has(toolCallId)) {
        return;
      }
      foundryMcpToolCallIds.add(toolCallId);
      if (countedSteps.delete(toolCallId)) {
        steps = Math.max(0, steps - 1);
      }
    },
    markNativeToolCall(toolCall: AcpPermissionToolCall) {
      recordAssertedServers(toolCall.toolCallId, toolCall);
      if (!nativeToolCallIds.has(toolCall.toolCallId)) {
        nativeToolCallIds.add(toolCall.toolCallId);
        toolStates.set(toolCall.toolCallId, toolCall);
      }
    },
    recordStep,
    report: tools.report,
    setRun(nextRun: DriverRun) {
      run = nextRun;
      activities.setRun(nextRun);
      tools.reset();
      countedSteps.clear();
      toolStates.clear();
      assertedServersByToolCall.clear();
      foundryMcpToolCallIds.clear();
      nativeToolCallIds.clear();
      contradictedToolCallIds.clear();
      deniedToolCallIds.clear();
      steps = 0;
      limitExceeded = false;
      latestUsage = undefined;
    },
  };
}
