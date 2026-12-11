import type { StreamPart } from "@foundry/core/agents";
import type { LanguageModelUsage } from "ai";
import { record } from "../harness/payload";
import { type DriverRun, toolReporter } from "../harness/tool-report";
import { createCodexActivities } from "./activities";

interface EventOptions {
  agentId: string;
  isActiveParentTurn: (eventTurnId?: string) => boolean;
  isDeferredInterrupt?: () => boolean;
  isDeferredToolCall?: (toolCallId: string) => boolean;
  isParentThread: (threadId: unknown) => boolean;
  onChildTurn: (threadId: string, turn: Record<string, unknown>) => void;
  onComplete: (completedTurnId?: string) => void | Promise<void>;
  onItemCompleted?: (toolCallId: string) => void;
  onTurn: (params: Record<string, unknown>) => void;
  push: (part: StreamPart) => void;
  run: DriverRun;
  stop: (error?: Error) => void;
  subscribeChild: (threadId: string) => Promise<void>;
}

export function createCodexEvents(options: EventOptions) {
  let { run } = options;
  const { push } = options;
  const activities = createCodexActivities(run);
  const tools = toolReporter(options.agentId, "codex", () => run);
  const countedSteps = new Set<string>();
  let previousThreadTotal: CodexUsageTotals | undefined;
  let turnBaselineTotal: CodexUsageTotals | undefined;
  let latestThreadTotal: CodexUsageTotals | undefined;
  let latestUsage: LanguageModelUsage | undefined;
  let activeTurnId: string | undefined;
  const pendingTurnUsage: {
    readonly params: Record<string, unknown>;
    readonly turnId: string;
  }[] = [];
  let steps = 0;
  let limitExceeded = false;
  const seedBaselineFromParams = (params: Record<string, unknown>) => {
    const total = parseCodexBreakdown(record(record(params.tokenUsage).total));
    if (total === undefined) {
      return;
    }
    previousThreadTotal = total;
    if (latestUsage === undefined) {
      turnBaselineTotal = total;
    }
  };
  const applyLiveUsage = (params: Record<string, unknown>) => {
    const update = codexUsageUpdate(
      params,
      turnBaselineTotal ?? previousThreadTotal
    );
    if (update.baseline !== undefined) {
      turnBaselineTotal = update.baseline;
    }
    if (update.total !== undefined) {
      latestThreadTotal = update.total;
    }
    latestUsage = update.usage;
  };
  const reconcilePendingUsage = (resolvedTurnId: string) => {
    if (pendingTurnUsage.length === 0) {
      return;
    }
    for (const entry of pendingTurnUsage) {
      if (entry.turnId === resolvedTurnId) {
        applyLiveUsage(entry.params);
      } else if (latestUsage === undefined) {
        seedBaselineFromParams(entry.params);
      }
    }
    pendingTurnUsage.length = 0;
  };
  const setActiveTurnId = (id: string) => {
    if (activeTurnId === id) {
      return;
    }
    activeTurnId = id;
    reconcilePendingUsage(id);
  };
  const recordStep = async (call: {
    activityId?: string;
    input: unknown;
    toolCallId: string;
    toolName: string;
  }): Promise<boolean> => {
    if (limitExceeded) {
      return false;
    }
    if (call.toolCallId === "unknown" || !countedSteps.has(call.toolCallId)) {
      if (call.toolCallId !== "unknown") {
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
      options.stop(new Error("Codex exceeded the harness tool step limit."));
      return false;
    }
    return true;
  };
  const activityId = (threadId: unknown) =>
    typeof threadId === "string" && !options.isParentThread(threadId)
      ? activities.id(threadId)
      : undefined;
  const itemEvent = async (
    params: Record<string, unknown>,
    started: boolean
  ) => {
    const item = record(params.item);
    for (const child of await activities.item(item)) {
      try {
        await options.subscribeChild(child);
      } catch {
        await activities.turn(child, {});
      }
    }
    if (!isTool(item.type)) {
      return;
    }
    const toolCallId = String(item.id ?? "unknown");
    const name = itemToolName(item);
    const report = {
      activityId: activityId(params.threadId),
      input: item,
      toolCallId,
      toolName: name,
    };
    if (!started) {
      options.onItemCompleted?.(toolCallId);
      if (options.isDeferredToolCall?.(toolCallId)) {
        return;
      }
      const outcome = toolOutcome(item);
      await tools.report({
        ...report,
        outcome,
        ...(outcome === "ran" ? {} : { reason: `CLI tool ${outcome}` }),
      });
      return;
    }
    await tools.report({ ...report, outcome: "started" });
    await recordStep(report);
  };
  return {
    activityId,
    close: activities.close,
    observeChildThread: activities.thread,
    async receive(method: string, params: Record<string, unknown>) {
      const parent = options.isParentThread(params.threadId);
      const eventTurnId = turnIdFor(method, params);
      if (parent && !options.isActiveParentTurn(eventTurnId)) {
        if (
          method === "thread/tokenUsage/updated" &&
          previousThreadTotal === undefined &&
          latestUsage === undefined
        ) {
          seedBaselineFromParams(params);
        }
        return;
      }
      if (
        !parent &&
        (method === "turn/started" || method === "turn/completed") &&
        typeof params.threadId === "string"
      ) {
        const turn = record(params.turn);
        options.onChildTurn(params.threadId, turn);
        await activities.turn(
          params.threadId,
          turn,
          method === "turn/started" && typeof turn.id === "string"
        );
        return;
      }
      if (!(parent || ["item/started", "item/completed"].includes(method))) {
        return;
      }
      const handlers: Record<string, () => Promise<void> | void> = {
        error: () =>
          push({
            error: new Error(
              "Codex turn failed; raw CLI diagnostics are withheld."
            ),
            type: "error",
          }),
        "item/agentMessage/delta": () => push(deltaPart("text-delta", params)),
        "item/completed": () => itemEvent(params, false),
        "item/reasoning/summaryTextDelta": () =>
          push(deltaPart("reasoning-delta", params)),
        "item/reasoning/textDelta": () =>
          push(deltaPart("reasoning-delta", params)),
        "item/started": () => itemEvent(params, true),
        "thread/tokenUsage/updated": () => {
          const usageTurnId =
            typeof params.turnId === "string" ? params.turnId : undefined;
          if (usageTurnId === undefined) {
            applyLiveUsage(params);
            return;
          }
          if (activeTurnId === undefined) {
            pendingTurnUsage.push({ params, turnId: usageTurnId });
            return;
          }
          if (usageTurnId !== activeTurnId) {
            if (latestUsage === undefined) {
              seedBaselineFromParams(params);
            }
            return;
          }
          applyLiveUsage(params);
        },
        "turn/completed": async () => {
          const turn = record(params.turn);
          const completedTurnId =
            typeof turn.id === "string" ? turn.id : undefined;
          if (completedTurnId !== undefined) {
            setActiveTurnId(completedTurnId);
          } else if (pendingTurnUsage.length > 0) {
            for (const entry of pendingTurnUsage) {
              applyLiveUsage(entry.params);
            }
            pendingTurnUsage.length = 0;
          }
          const suppressedDeferred =
            turn.status === "interrupted" &&
            options.isDeferredInterrupt?.() === true;
          const finalUsage = latestUsage;
          if (latestThreadTotal !== undefined) {
            previousThreadTotal = latestThreadTotal;
          }
          activeTurnId = undefined;
          pendingTurnUsage.length = 0;
          turnBaselineTotal = previousThreadTotal;
          latestThreadTotal = undefined;
          latestUsage = undefined;
          emitCodexTurnCompletion(
            turn.status,
            suppressedDeferred,
            finalUsage,
            push
          );
          await options.onComplete(completedTurnId);
        },
        "turn/started": () => options.onTurn(params),
      };
      await handlers[method]?.();
    },
    recordStep,
    report: tools.report,
    setActiveTurnId,
    setRun(value: DriverRun) {
      run = value;
      activities.setRun(value);
      tools.reset();
      countedSteps.clear();
      activeTurnId = undefined;
      pendingTurnUsage.length = 0;
      turnBaselineTotal = previousThreadTotal;
      latestThreadTotal = undefined;
      latestUsage = undefined;
      limitExceeded = false;
      steps = 0;
    },
    stoppableNativeId: activities.taskId,
  };
}

function turnIdFor(
  method: string,
  params: Record<string, unknown>
): string | undefined {
  if (method === "turn/started") {
    return undefined;
  }
  if (typeof params.turnId === "string") {
    return params.turnId;
  }
  const turn = record(params.turn);
  return typeof turn.id === "string" ? turn.id : undefined;
}

function isTool(type: unknown): boolean {
  return (
    typeof type === "string" &&
    [
      "commandExecution",
      "fileChange",
      "mcpToolCall",
      "dynamicToolCall",
      "webSearch",
      "imageGeneration",
      "collabAgentToolCall",
    ].includes(type)
  );
}

function toolOutcome(
  item: Record<string, unknown>
): "ran" | "denied" | "failed" {
  if (item.status === "declined") {
    return "denied";
  }
  if (item.status === "failed" || item.success === false) {
    return "failed";
  }
  return "ran";
}

function deltaPart(
  type: "text-delta" | "reasoning-delta",
  params: Record<string, unknown>
): StreamPart {
  return {
    id: String(params.itemId ?? ""),
    text: String(params.delta ?? ""),
    type,
  };
}

interface CodexUsageTotals {
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens?: number;
  readonly totalTokens: number;
}

function emitCodexTurnCompletion(
  status: unknown,
  suppressedDeferred: boolean,
  finalUsage: LanguageModelUsage | undefined,
  push: (part: StreamPart) => void
): void {
  if (status === "completed") {
    push({
      finishReason: "stop",
      rawFinishReason: "completed",
      totalUsage: finalUsage ?? emptyCodexUsage(),
      type: "finish",
    });
    return;
  }
  if (suppressedDeferred) {
    if (finalUsage !== undefined) {
      push({
        finishReason: "other",
        rawFinishReason: "interrupted",
        totalUsage: finalUsage,
        type: "finish",
      });
    }
    return;
  }
  const label = String(status ?? "failed");
  if (finalUsage !== undefined) {
    push({
      finishReason: "error",
      rawFinishReason: label,
      totalUsage: finalUsage,
      type: "finish",
    });
  }
  push({
    error: new Error(`Codex turn ${label}.`),
    type: "error",
  });
}

function emptyCodexUsage(): LanguageModelUsage {
  return {
    inputTokenDetails: {
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
      noCacheTokens: undefined,
    },
    inputTokens: 0,
    outputTokenDetails: { reasoningTokens: undefined, textTokens: undefined },
    outputTokens: 0,
    totalTokens: 0,
  };
}

function parseCodexBreakdown(
  raw: Record<string, unknown>
): CodexUsageTotals | undefined {
  if (
    raw.inputTokens === undefined &&
    raw.outputTokens === undefined &&
    raw.totalTokens === undefined
  ) {
    return undefined;
  }
  const cacheReadTokens = optionalTokenCount(raw.cachedInputTokens);
  const cacheWriteTokens = optionalTokenCount(raw.cacheWriteInputTokens);
  const reasoningTokens = optionalTokenCount(raw.reasoningOutputTokens);
  return {
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    inputTokens: tokenCount(raw.inputTokens),
    outputTokens: tokenCount(raw.outputTokens),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    totalTokens: tokenCount(raw.totalTokens),
  };
}

function subtractOptional(
  current: number | undefined,
  baseline: number | undefined
): number | undefined {
  if (current === undefined) {
    return undefined;
  }
  return Math.max(0, current - (baseline ?? 0));
}

function subtractCodexTotals(
  current: CodexUsageTotals,
  baseline: CodexUsageTotals
): CodexUsageTotals {
  const cacheReadTokens = subtractOptional(
    current.cacheReadTokens,
    baseline.cacheReadTokens
  );
  const cacheWriteTokens = subtractOptional(
    current.cacheWriteTokens,
    baseline.cacheWriteTokens
  );
  const reasoningTokens = subtractOptional(
    current.reasoningTokens,
    baseline.reasoningTokens
  );
  return {
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    inputTokens: Math.max(0, current.inputTokens - baseline.inputTokens),
    outputTokens: Math.max(0, current.outputTokens - baseline.outputTokens),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    totalTokens: Math.max(0, current.totalTokens - baseline.totalTokens),
  };
}

function toLanguageModelUsage(totals: CodexUsageTotals): LanguageModelUsage {
  const hasCacheBreakdown =
    totals.cacheReadTokens !== undefined ||
    totals.cacheWriteTokens !== undefined;
  return {
    inputTokenDetails: {
      cacheReadTokens: totals.cacheReadTokens,
      cacheWriteTokens: totals.cacheWriteTokens,
      noCacheTokens: hasCacheBreakdown
        ? Math.max(
            0,
            totals.inputTokens -
              (totals.cacheReadTokens ?? 0) -
              (totals.cacheWriteTokens ?? 0)
          )
        : undefined,
    },
    inputTokens: totals.inputTokens,
    outputTokenDetails: {
      reasoningTokens: totals.reasoningTokens,
      textTokens: undefined,
    },
    outputTokens: totals.outputTokens,
    totalTokens: totals.totalTokens,
  };
}

function codexUsageUpdate(
  params: Record<string, unknown>,
  baseline: CodexUsageTotals | undefined
): {
  readonly baseline?: CodexUsageTotals;
  readonly total?: CodexUsageTotals;
  readonly usage: LanguageModelUsage;
} {
  const tokenUsage = record(params.tokenUsage);
  const total = parseCodexBreakdown(record(tokenUsage.total));
  const last = parseCodexBreakdown(record(tokenUsage.last));
  if (total !== undefined) {
    const resolvedBaseline =
      baseline ??
      (last === undefined
        ? { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
        : subtractCodexTotals(total, last));
    return {
      baseline: resolvedBaseline,
      total,
      usage: toLanguageModelUsage(subtractCodexTotals(total, resolvedBaseline)),
    };
  }
  return {
    usage: last === undefined ? emptyCodexUsage() : toLanguageModelUsage(last),
  };
}

function optionalTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function tokenCount(value: unknown): number {
  return optionalTokenCount(value) ?? 0;
}

function itemToolName(item: Record<string, unknown>): string {
  if (item.type === "commandExecution") {
    return "Bash";
  }
  if (item.type === "fileChange") {
    return "Edit";
  }
  return String(item.tool ?? item.type);
}
