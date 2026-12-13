import type { StreamPart } from "@foundry/core/agents";
import type { LanguageModelUsage } from "ai";
import { nonEmpty, record } from "../../providers/harness/payload";
import {
  type DriverRun,
  toolReporter,
} from "../../providers/harness/tool-report";
import type {
  CursorInteractionUpdate,
  CursorRunResult,
  CursorTokenUsage,
  CursorToolCallPayload,
} from "./protocol";

const CUSTOM_USER_TOOLS_PROVIDER = "custom-user-tools";

function optionalNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

export function parseCursorTokenUsage(
  value: unknown
): CursorTokenUsage | undefined {
  const usage = record(value);
  const inputTokens = optionalNonNegativeNumber(usage.inputTokens);
  const outputTokens = optionalNonNegativeNumber(usage.outputTokens);
  const totalTokens = optionalNonNegativeNumber(usage.totalTokens);
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined;
  }
  const input = inputTokens ?? 0;
  const output = outputTokens ?? 0;
  const cacheReadTokens = optionalNonNegativeNumber(usage.cacheReadTokens);
  const cacheWriteTokens = optionalNonNegativeNumber(usage.cacheWriteTokens);
  const reasoningTokens = optionalNonNegativeNumber(usage.reasoningTokens);
  const total = totalTokens ?? input + output;
  return {
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    inputTokens: input,
    outputTokens: output,
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    totalTokens: total,
  };
}

export function toCursorLanguageModelUsage(
  usage: CursorTokenUsage | undefined
): LanguageModelUsage {
  if (usage === undefined) {
    return {
      inputTokenDetails: {
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
        noCacheTokens: undefined,
      },
      inputTokens: 0,
      outputTokenDetails: {
        reasoningTokens: undefined,
        textTokens: undefined,
      },
      outputTokens: 0,
      totalTokens: 0,
    };
  }
  const hasCache =
    usage.cacheReadTokens !== undefined || usage.cacheWriteTokens !== undefined;
  return {
    inputTokenDetails: {
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens,
      noCacheTokens: hasCache
        ? Math.max(
            0,
            usage.inputTokens -
              (usage.cacheReadTokens ?? 0) -
              (usage.cacheWriteTokens ?? 0)
          )
        : undefined,
    },
    inputTokens: usage.inputTokens,
    outputTokenDetails: {
      reasoningTokens: usage.reasoningTokens,
      textTokens: undefined,
    },
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
  };
}

function isCustomUserToolsCall(toolCall: CursorToolCallPayload): boolean {
  if (toolCall.type !== "mcp") {
    return false;
  }
  const args = record(toolCall.args);
  return nonEmpty(args.providerIdentifier) === CUSTOM_USER_TOOLS_PROVIDER;
}

function nativeToolName(toolCall: CursorToolCallPayload): string {
  if (toolCall.type !== "mcp") {
    return toolCall.type;
  }
  const args = record(toolCall.args);
  const provider = nonEmpty(args.providerIdentifier) ?? "mcp";
  const name = nonEmpty(args.toolName) ?? "unknown";
  return `${provider}/${name}`;
}

function nativeToolFailed(toolCall: CursorToolCallPayload): boolean {
  if (toolCall.result?.status === "error") {
    return true;
  }
  if (toolCall.type === "shell" && toolCall.result?.status === "success") {
    const value = record(toolCall.result.value);
    return typeof value.exitCode === "number" && value.exitCode !== 0;
  }
  if (toolCall.type === "mcp" && toolCall.result?.status === "success") {
    const value = record(toolCall.result.value);
    return value.isError === true;
  }
  return false;
}

export function translateCursorUpdate(
  update: CursorInteractionUpdate
): StreamPart | undefined {
  if (update.type === "text-delta" && typeof update.text === "string") {
    return update.text.length > 0
      ? { id: "text", text: update.text, type: "text-delta" }
      : undefined;
  }
  if (update.type === "thinking-delta" && typeof update.text === "string") {
    return update.text.length > 0
      ? { id: "reasoning", text: update.text, type: "reasoning-delta" }
      : undefined;
  }
  return undefined;
}

export interface CursorEventsOptions {
  readonly agentId: string;
  readonly isAccepting: () => boolean;
  readonly isDeferredInterrupt: () => boolean;
  readonly push: (part: StreamPart) => void;
  readonly run: DriverRun;
  readonly stop: (error: Error) => void;
}

export function createCursorEvents(options: CursorEventsOptions) {
  let { run } = options;
  const tools = toolReporter(options.agentId, "cursor", () => run);
  const countedSteps = new Set<string>();
  let steps = 0;
  let limitExceeded = false;
  let latestUsage: CursorTokenUsage | undefined;

  const recordStep = async (call: {
    readonly input: unknown;
    readonly toolCallId: string;
    readonly toolName: string;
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
      options.stop(new Error("Cursor exceeded the harness tool step limit."));
      return false;
    }
    return true;
  };

  const handleToolDelta = async (
    update: Record<string, unknown>,
    started: boolean
  ): Promise<void> => {
    const toolCall = record(
      update.toolCall
    ) as unknown as CursorToolCallPayload;
    if (typeof toolCall.type !== "string" || isCustomUserToolsCall(toolCall)) {
      return;
    }
    const callId = nonEmpty(update.callId) ?? "unknown";
    const toolName = nativeToolName(toolCall);
    const input = record(toolCall.args);
    if (started) {
      await tools.report({
        input,
        outcome: "started",
        toolCallId: callId,
        toolName,
      });
      await recordStep({ input, toolCallId: callId, toolName });
      return;
    }
    const failed = nativeToolFailed(toolCall);
    await tools.report({
      input,
      outcome: failed ? "failed" : "ran",
      ...(failed ? { reason: "CLI tool failed" } : {}),
      toolCallId: callId,
      toolName,
    });
  };

  return {
    async receiveDelta(rawUpdate: unknown): Promise<void> {
      if (!options.isAccepting()) {
        return;
      }
      const raw = record(rawUpdate);
      const update = raw as CursorInteractionUpdate;
      const part = translateCursorUpdate(update);
      if (part !== undefined) {
        options.push(part);
        return;
      }
      if (
        update.type === "turn-ended" ||
        update.type === "model-call-completed"
      ) {
        latestUsage = parseCursorTokenUsage(raw.usage) ?? latestUsage;
        return;
      }
      if (update.type === "tool-call-started") {
        await handleToolDelta(raw, true);
        return;
      }
      if (update.type === "tool-call-completed") {
        await handleToolDelta(raw, false);
      }
    },
    receiveRunDone(params: Record<string, unknown>): void {
      if (!options.isAccepting()) {
        return;
      }
      if (params.ok !== true) {
        if (options.isDeferredInterrupt()) {
          options.push({
            finishReason: "stop",
            rawFinishReason: "deferred",
            totalUsage: toCursorLanguageModelUsage(latestUsage),
            type: "finish",
          });
          return;
        }
        options.push({
          error: new Error(
            "Cursor turn failed; raw worker diagnostics are withheld."
          ),
          type: "error",
        });
        return;
      }
      const result = record(params.result) as unknown as CursorRunResult;
      const finalUsage = parseCursorTokenUsage(result.usage) ?? latestUsage;
      if (result.status === "cancelled") {
        if (options.isDeferredInterrupt()) {
          options.push({
            finishReason: "stop",
            rawFinishReason: "deferred",
            totalUsage: toCursorLanguageModelUsage(finalUsage),
            type: "finish",
          });
          return;
        }
        options.push({ type: "abort" });
        return;
      }
      if (result.status === "error") {
        if (options.isDeferredInterrupt()) {
          options.push({
            finishReason: "stop",
            rawFinishReason: "deferred",
            totalUsage: toCursorLanguageModelUsage(finalUsage),
            type: "finish",
          });
          return;
        }
        options.push({
          error: new Error(
            "Cursor turn failed; raw worker diagnostics are withheld."
          ),
          type: "error",
        });
        return;
      }
      options.push({
        finishReason: "stop",
        rawFinishReason: result.status,
        totalUsage: toCursorLanguageModelUsage(finalUsage),
        type: "finish",
      });
    },
    recordStep,
    report: tools.report,
    setRun(nextRun: DriverRun): void {
      run = nextRun;
      tools.reset();
      countedSteps.clear();
      steps = 0;
      limitExceeded = false;
      latestUsage = undefined;
    },
  };
}
