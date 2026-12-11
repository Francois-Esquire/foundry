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
  let latestUsage: LanguageModelUsage | undefined;
  let steps = 0;
  let limitExceeded = false;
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
      if (parent && !options.isActiveParentTurn(turnIdFor(method, params))) {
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
          latestUsage = codexUsage(params);
        },
        "turn/completed": async () => {
          const turn = record(params.turn);
          const suppressedDeferred =
            turn.status === "interrupted" &&
            options.isDeferredInterrupt?.() === true;
          const finalUsage = latestUsage;
          latestUsage = undefined;
          if (turn.status === "completed") {
            push({
              finishReason: "stop",
              rawFinishReason: "completed",
              totalUsage: finalUsage ?? emptyCodexUsage(),
              type: "finish",
            });
          } else if (!suppressedDeferred) {
            push({
              error: new Error(
                `Codex turn ${String(turn.status ?? "failed")}.`
              ),
              type: "error",
            });
          } else if (finalUsage !== undefined) {
            push({
              finishReason: "stop",
              rawFinishReason: "interrupted",
              totalUsage: finalUsage,
              type: "finish",
            });
          }
          await options.onComplete(
            typeof turn.id === "string" ? turn.id : undefined
          );
        },
        "turn/started": () => options.onTurn(params),
      };
      await handlers[method]?.();
    },
    recordStep,
    report: tools.report,
    setRun(value: DriverRun) {
      run = value;
      activities.setRun(value);
      tools.reset();
      countedSteps.clear();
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

function codexUsage(params: Record<string, unknown>): LanguageModelUsage {
  const usage = record(record(params.tokenUsage).last);
  const inputTokens = tokenCount(usage.inputTokens);
  const cacheReadTokens = optionalTokenCount(usage.cachedInputTokens);
  return {
    inputTokenDetails: {
      cacheReadTokens,
      cacheWriteTokens: undefined,
      noCacheTokens:
        cacheReadTokens === undefined
          ? undefined
          : Math.max(0, inputTokens - cacheReadTokens),
    },
    inputTokens,
    outputTokenDetails: { reasoningTokens: undefined, textTokens: undefined },
    outputTokens: tokenCount(usage.outputTokens),
    totalTokens: tokenCount(usage.totalTokens),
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
