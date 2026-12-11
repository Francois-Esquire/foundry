import type {
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";
import type { StreamPart } from "@foundry/core/agents";
import type { LanguageModelUsage } from "ai";
import type { ClaudeCodeSettings } from "ai-sdk-provider-claude-code";
import { record } from "../harness/payload";
import type { DriverRun } from "../harness/tool-report";
import type { ClaudeActivities } from "./activities";
import type { ReportClaudeTool } from "./tools";

const POLICY_REFUSAL = "CLI permission policy refused the tool call";
const INTERRUPT_ERROR_PATTERN = /abort|interrupt|cancel/i;

export interface ClaudeMessageHooks {
  readonly isDeferredToolCall?: (toolCallId: string) => boolean;
  readonly normalizeToolName?: (rawName: string, mcpServer?: unknown) => string;
}

export function claudeMessages(
  run: DriverRun,
  activities: ClaudeActivities,
  report: ReportClaudeTool,
  hooks: ClaudeMessageHooks = {}
): NonNullable<ClaudeCodeSettings["onSdkMessage"]> {
  let { nativeSessionId } = run;
  const denied = async (denial: Record<string, unknown>) => {
    const toolCallId = String(denial.tool_use_id ?? "unknown");
    if (hooks.isDeferredToolCall?.(toolCallId)) {
      return;
    }
    const rawName = String(denial.tool_name ?? "unknown");
    await report({
      input: denial.tool_input,
      outcome: "denied",
      reason: POLICY_REFUSAL,
      toolCallId,
      toolName:
        hooks.normalizeToolName?.(rawName, denial.mcp_server) ?? rawName,
    });
  };
  return async (message) => {
    const data = record(message);
    await activities.message(data);
    if (
      typeof data.session_id === "string" &&
      data.session_id &&
      data.session_id !== nativeSessionId
    ) {
      nativeSessionId = data.session_id;
      await run.onSessionId(nativeSessionId);
    }
    if (Array.isArray(data.permission_denials)) {
      for (const item of data.permission_denials) {
        await denied(record(item));
      }
    }
    if (data.type === "system" && data.subtype === "permission_denied") {
      await denied(data);
    }
  };
}

export function claudeActivityHooks(
  activities: ClaudeActivities
): ClaudeCodeSettings["hooks"] {
  const handle = async (data: unknown) => {
    await activities.hook(record(data));
    return {};
  };
  return {
    Stop: [{ hooks: [handle] }],
    SubagentStart: [{ hooks: [handle] }],
    SubagentStop: [{ hooks: [handle] }],
  };
}

export async function* consume(
  stream: ReadableStream<LanguageModelV4StreamPart>,
  finish: () => Promise<void>,
  isDeferredInterrupt?: () => boolean
): AsyncGenerator<StreamPart> {
  const reader = stream.getReader();
  let suppressedDeferredError = false;
  try {
    let item = await reader.read();
    while (!item.done) {
      const part = item.value;
      if (part.type === "text-delta" || part.type === "reasoning-delta") {
        yield { id: part.id, text: part.delta, type: part.type };
      } else if (part.type === "text-end" || part.type === "reasoning-end") {
        yield { id: part.id, type: part.type };
      } else if (part.type === "error") {
        if (
          isDeferredInterrupt?.() &&
          !suppressedDeferredError &&
          isDeferredInterruptError(part.error)
        ) {
          suppressedDeferredError = true;
        } else {
          yield {
            error: new Error(
              "Claude Code turn failed; raw CLI diagnostics are withheld."
            ),
            type: "error",
          };
        }
      } else if (part.type === "finish") {
        yield {
          finishReason: part.finishReason.unified,
          rawFinishReason: part.finishReason.raw,
          totalUsage: languageModelUsage(part.usage),
          type: "finish",
        };
      }
      item = await reader.read();
    }
  } finally {
    reader.releaseLock();
    await finish();
  }
}

function isDeferredInterruptError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return (
    error.name === "AbortError" || INTERRUPT_ERROR_PATTERN.test(error.message)
  );
}

function languageModelUsage({
  inputTokens,
  outputTokens,
  raw,
}: LanguageModelV4Usage): LanguageModelUsage {
  return {
    inputTokenDetails: {
      cacheReadTokens: inputTokens.cacheRead,
      cacheWriteTokens: inputTokens.cacheWrite,
      noCacheTokens: inputTokens.noCache,
    },
    inputTokens: inputTokens.total,
    outputTokenDetails: {
      reasoningTokens: outputTokens.reasoning,
      textTokens: outputTokens.text,
    },
    outputTokens: outputTokens.total,
    raw,
    totalTokens:
      inputTokens.total === undefined && outputTokens.total === undefined
        ? undefined
        : (inputTokens.total ?? 0) + (outputTokens.total ?? 0),
  };
}
