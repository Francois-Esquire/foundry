import type { HarnessActivity, StreamPart } from "@foundry/core/agents";
import type { LanguageModelUsage } from "ai";
import { createNativeActivities } from "../harness/native-activity";
import { nonEmpty, record } from "../harness/payload";
import { type DriverRun, toolReporter } from "../harness/tool-report";
import { type AcpToolCallLedger, resolveAcpToolName } from "./ledger";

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
  readonly ledger: AcpToolCallLedger;
  readonly onToolCompleted: (toolCallId: string) => void;
  readonly push: (part: StreamPart) => void;
  readonly run: DriverRun;
  readonly stop: (error: Error) => void;
}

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
  const cachedReadTokens = optionalNonNegativeInt(usage.cachedReadTokens);
  const cachedWriteTokens = optionalNonNegativeInt(usage.cachedWriteTokens);
  const thoughtTokens = optionalNonNegativeInt(usage.thoughtTokens);
  return {
    ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
    ...(cachedWriteTokens === undefined ? {} : { cachedWriteTokens }),
    inputTokens: input,
    outputTokens: output,
    ...(thoughtTokens === undefined ? {} : { thoughtTokens }),
    totalTokens: totalTokens ?? input + output,
  };
}

export function toLanguageModelUsage(
  usage: AcpUsageCounters | undefined
): LanguageModelUsage {
  const inputTokens = usage?.inputTokens ?? 0;
  const outputTokens = usage?.outputTokens ?? 0;
  return {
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
    totalTokens: usage?.totalTokens ?? inputTokens + outputTokens,
  };
}

const FINISH_REASONS = new Map<
  string,
  Extract<StreamPart, { type: "finish" }>["finishReason"]
>([
  ["end_turn", "stop"],
  ["max_tokens", "length"],
  ["refusal", "content-filter"],
]);

export function buildAcpFinishPart(
  stopReason: string | undefined,
  usage: AcpUsageCounters | undefined
): Extract<StreamPart, { type: "finish" }> {
  return {
    finishReason:
      (stopReason === undefined ? undefined : FINISH_REASONS.get(stopReason)) ??
      "other",
    rawFinishReason: stopReason,
    totalUsage: toLanguageModelUsage(usage),
    type: "finish",
  };
}

function extractTextBlock(content: unknown): string | undefined {
  const block = record(content);
  return block.type === "text" &&
    typeof block.text === "string" &&
    block.text.length > 0
    ? block.text
    : undefined;
}

function planStatus(
  rawStatus: unknown,
  entries: readonly Record<string, unknown>[]
): HarnessActivity["status"] {
  if (rawStatus === "completed") {
    return "complete";
  }
  if (rawStatus === "failed" || rawStatus === "cancelled") {
    return rawStatus;
  }
  return entries.length > 0 &&
    entries.every((entry) => entry.status === "completed")
    ? "complete"
    : "running";
}

export function createAcpEvents(options: AcpEventsOptions) {
  let { run } = options;
  const { ledger } = options;
  const activities = createNativeActivities(run, options.driverId);
  const tools = toolReporter(options.agentId, options.driverId, () => run);
  let latestUsage: AcpUsageCounters | undefined;
  let runGeneration = 0;
  let chain: Promise<void> = Promise.resolve();

  const isCurrentGeneration = (generation: number): boolean =>
    generation === runGeneration && options.isAccepting();

  const recordStep = async (
    call: { input: unknown; toolCallId: string; toolName: string },
    stepOptions: { readonly deduplicate?: boolean } = {},
    expectedGeneration?: number
  ): Promise<boolean> => {
    if (
      expectedGeneration !== undefined &&
      !isCurrentGeneration(expectedGeneration)
    ) {
      return false;
    }
    const result = ledger.recordStep(
      call.toolCallId,
      run.profile.maxSteps,
      stepOptions.deduplicate !== false
    );
    if (result === "ok") {
      return true;
    }
    if (result === "exceeded-now") {
      await tools.report({
        ...call,
        outcome: "refused",
        reason: "Harness tool step limit exceeded",
      });
      if (
        expectedGeneration === undefined ||
        isCurrentGeneration(expectedGeneration)
      ) {
        options.stop(
          new Error(`${options.driverId} exceeded the harness tool step limit.`)
        );
      }
    }
    return false;
  };

  const reportTerminalTool = async (
    status: string | undefined,
    call: { input: unknown; toolCallId: string; toolName: string },
    generation: number
  ): Promise<void> => {
    if (!isCurrentGeneration(generation)) {
      return;
    }
    if (status === "completed" || status === "failed") {
      await recordStep(call, { deduplicate: true }, generation);
    }
    if (!isCurrentGeneration(generation)) {
      return;
    }
    options.onToolCompleted(call.toolCallId);
    if (ledger.isDeferred(call.toolCallId)) {
      return;
    }
    if (status === "completed") {
      await tools.report({ ...call, outcome: "ran" });
    } else if (!ledger.isDenied(call.toolCallId)) {
      await tools.report({
        ...call,
        outcome: "failed",
        reason:
          status === "cancelled" ? "ACP tool cancelled" : "ACP tool failed",
      });
    }
  };

  const handleToolUpdate = async (
    kind: "tool_call" | "tool_call_update",
    update: Record<string, unknown>,
    generation: number
  ): Promise<void> => {
    const { isFoundryMcp, isTerminal, state } = ledger.observeUpdate(update, {
      hasActiveMcpBridge: options.hasActiveMcpBridge(),
      registeredTools: new Set(Object.keys(run.tools ?? {})),
    });
    if (isFoundryMcp) {
      if (isTerminal) {
        options.onToolCompleted(state.toolCallId);
      }
      return;
    }
    const call = {
      input: state.rawInput ?? {},
      toolCallId: state.toolCallId,
      toolName: resolveAcpToolName(state) ?? "tool",
    };
    if (
      state.status === "in_progress" ||
      (kind === "tool_call" && state.status === undefined)
    ) {
      await tools.report({ ...call, outcome: "started" });
      await recordStep(call, { deduplicate: true }, generation);
    }
    if (isTerminal) {
      await reportTerminalTool(state.status, call, generation);
    }
  };

  const handlePlanUpdate = async (
    kind: "plan" | "plan_update" | "plan_removed",
    update: Record<string, unknown>
  ): Promise<void> => {
    const planId = nonEmpty(update.planId) ?? "plan";
    const title = nonEmpty(update.title) ?? "Plan";
    if (kind === "plan_removed") {
      await activities.publish(planId, {
        kind: "task",
        lifetime: "session",
        status: "complete",
        title,
      });
      return;
    }
    const entries = Array.isArray(update.entries)
      ? update.entries.map((entry) => record(entry))
      : [];
    const completed = entries.filter(
      (entry) => entry.status === "completed"
    ).length;
    const activeText = nonEmpty(
      entries.find((entry) => entry.status === "in_progress")?.content
    );
    await activities.publish(planId, {
      kind: "task",
      lifetime: "session",
      status: planStatus(update.status, entries),
      summary:
        activeText === undefined
          ? `${completed}/${entries.length} plan steps completed`
          : `${completed}/${entries.length} completed — ${activeText}`,
      title,
    });
  };

  const pushTextChunk = (
    kind: "agent_message_chunk" | "agent_thought_chunk",
    update: Record<string, unknown>
  ): void => {
    const text = extractTextBlock(update.content);
    if (text === undefined) {
      return;
    }
    const isMessage = kind === "agent_message_chunk";
    options.push({
      id: nonEmpty(update.messageId) ?? (isMessage ? "message" : "thought"),
      text,
      type: isMessage ? "text-delta" : "reasoning-delta",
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
    const generation = runGeneration;
    if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
      pushTextChunk(kind, update);
    } else if (kind === "tool_call" || kind === "tool_call_update") {
      await handleToolUpdate(kind, update, generation);
    } else if (
      kind === "plan" ||
      kind === "plan_update" ||
      kind === "plan_removed"
    ) {
      await handlePlanUpdate(kind, update);
    } else if (kind === "usage_update") {
      latestUsage = parseAcpUsage(update.usage ?? update) ?? latestUsage;
    }
  };

  return {
    close: (reason?: string) => {
      runGeneration += 1;
      return activities.close(reason);
    },
    drain: () => chain,
    enqueueSessionUpdate(params: Record<string, unknown>) {
      if (!options.isAccepting()) {
        return;
      }
      const generation = runGeneration;
      chain = chain
        .then(() => {
          if (generation === runGeneration) {
            return processUpdate(params);
          }
        })
        .catch(() => {
          if (generation === runGeneration) {
            options.stop(
              new Error(`${options.driverId} session update failed.`)
            );
          }
        });
    },
    latestUsage: () => latestUsage,
    ledger,
    recordStep,
    report: tools.report,
    setRun(nextRun: DriverRun) {
      runGeneration += 1;
      run = nextRun;
      activities.setRun(nextRun);
      tools.reset();
      ledger.reset();
      latestUsage = undefined;
    },
  };
}
