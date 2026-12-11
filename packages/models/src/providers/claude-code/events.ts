import type { JSONObject } from "@ai-sdk/provider";
import type {
  HookCallback,
  Options,
  Query,
  SDKAssistantMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { HarnessResponseFormat, StreamPart } from "@foundry/core/agents";
import type { FinishReason, LanguageModelUsage } from "ai";
import { CLAUDE_CODE_FRESH } from "../../claude-code-cost";
import { record } from "../harness/payload";
import type { DriverRun } from "../harness/tool-report";
import type { ClaudeActivities } from "./activities";
import type { ReportClaudeTool } from "./tools";

const POLICY_REFUSAL = "CLI permission policy refused the tool call";
const INTERRUPT_ERROR_PATTERN = /abort|interrupt|cancel/i;
const WITHHELD_ERROR =
  "Claude Code turn failed; raw CLI diagnostics are withheld.";

export interface ClaudeMessageHooks {
  readonly isDeferredToolCall?: (toolCallId: string) => boolean;
  readonly normalizeToolName?: (rawName: string, mcpServer?: unknown) => string;
}

export function claudeMessages(
  run: DriverRun,
  activities: ClaudeActivities,
  report: ReportClaudeTool,
  hooks: ClaudeMessageHooks = {}
): (message: SDKMessage) => Promise<void> {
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
): Options["hooks"] {
  const handle: HookCallback = async (data) => {
    await activities.hook(record(data));
    return {};
  };
  return {
    Stop: [{ hooks: [handle] }],
    SubagentStart: [{ hooks: [handle] }],
    SubagentStop: [{ hooks: [handle] }],
  };
}

export interface ConsumeClaudeQueryOptions {
  readonly closePrompt: () => void;
  readonly finish: () => Promise<void>;
  readonly freshTurn: boolean;
  readonly isDeferredInterrupt?: () => boolean;
  readonly onMessage: (message: SDKMessage) => Promise<void>;
  readonly responseFormat?: HarnessResponseFormat;
  readonly signal: AbortSignal;
}

interface StreamTracker {
  readonly openReasoning: Map<number, string>;
  readonly openText: Map<number, string>;
  partSeq: number;
  streamedText: boolean;
  streamedThinkingThisAssistant: boolean;
  streamedThisAssistant: boolean;
  suppressedDeferredError: boolean;
}

export async function* consume(
  query: Query,
  options: ConsumeClaudeQueryOptions
): AsyncGenerator<StreamPart> {
  const iterator = query[Symbol.asyncIterator]();
  const tracker: StreamTracker = {
    openReasoning: new Map(),
    openText: new Map(),
    partSeq: 0,
    streamedText: false,
    streamedThinkingThisAssistant: false,
    streamedThisAssistant: false,
    suppressedDeferredError: false,
  };
  const structuredMode = options.responseFormat?.type === "json";
  try {
    for (;;) {
      const step = await nextMessage(iterator, options.signal);
      if (step.kind === "aborted") {
        yield* closeOpenBlocks(tracker);
        yield { type: "abort" };
        break;
      }
      if (step.kind === "done") {
        break;
      }
      if (step.kind === "error") {
        if (
          options.isDeferredInterrupt?.() &&
          !tracker.suppressedDeferredError &&
          isDeferredInterruptError(step.error)
        ) {
          tracker.suppressedDeferredError = true;
        } else {
          yield { error: new Error(WITHHELD_ERROR), type: "error" };
        }
        break;
      }
      const { message } = step;
      await options.onMessage(message);
      if (message.type === "stream_event") {
        yield* handleStreamEvent(message, tracker, structuredMode);
      } else if (message.type === "assistant") {
        yield* handleAssistantMessage(message, tracker, structuredMode);
      } else if (message.type === "result") {
        yield* handleResultMessage(message, tracker, options, structuredMode);
      }
    }
  } finally {
    options.closePrompt();
    safeClose(query);
    await options.finish();
  }
}

function* handleStreamEvent(
  message: SDKPartialAssistantMessage,
  tracker: StreamTracker,
  structuredMode: boolean
): Generator<StreamPart> {
  if (message.parent_tool_use_id !== null) {
    return;
  }
  const event = record(message.event);
  if (event.type === "message_start") {
    tracker.streamedThisAssistant = false;
    tracker.streamedThinkingThisAssistant = false;
    return;
  }
  const index = typeof event.index === "number" ? event.index : -1;
  if (event.type === "content_block_start") {
    handleBlockStart(
      record(event.content_block),
      index,
      tracker,
      structuredMode
    );
    return;
  }
  if (event.type === "content_block_delta") {
    yield* handleBlockDelta(
      record(event.delta),
      index,
      tracker,
      structuredMode
    );
    return;
  }
  if (event.type === "content_block_stop") {
    yield* handleBlockStop(index, tracker);
  }
}

function handleBlockStart(
  block: Record<string, unknown>,
  index: number,
  tracker: StreamTracker,
  structuredMode: boolean
): void {
  if (block.type === "text" && !structuredMode) {
    tracker.partSeq += 1;
    tracker.openText.set(index, `text-${tracker.partSeq}`);
  } else if (block.type === "thinking") {
    tracker.partSeq += 1;
    tracker.openReasoning.set(index, `reasoning-${tracker.partSeq}`);
  }
}

function* handleBlockDelta(
  delta: Record<string, unknown>,
  index: number,
  tracker: StreamTracker,
  structuredMode: boolean
): Generator<StreamPart> {
  if (
    delta.type === "text_delta" &&
    typeof delta.text === "string" &&
    delta.text.length > 0 &&
    !structuredMode
  ) {
    const id = ensureBlockId(tracker.openText, index, "text", tracker);
    tracker.streamedText = true;
    tracker.streamedThisAssistant = true;
    yield { id, text: delta.text, type: "text-delta" };
    return;
  }
  if (
    delta.type === "thinking_delta" &&
    typeof delta.thinking === "string" &&
    delta.thinking.length > 0
  ) {
    const id = ensureBlockId(
      tracker.openReasoning,
      index,
      "reasoning",
      tracker
    );
    tracker.streamedThinkingThisAssistant = true;
    yield { id, text: delta.thinking, type: "reasoning-delta" };
  }
}

function* handleBlockStop(
  index: number,
  tracker: StreamTracker
): Generator<StreamPart> {
  const textId = tracker.openText.get(index);
  if (textId !== undefined) {
    tracker.openText.delete(index);
    yield { id: textId, type: "text-end" };
  }
  const reasoningId = tracker.openReasoning.get(index);
  if (reasoningId !== undefined) {
    tracker.openReasoning.delete(index);
    yield { id: reasoningId, type: "reasoning-end" };
  }
}

function ensureBlockId(
  map: Map<number, string>,
  index: number,
  prefix: "reasoning" | "text",
  tracker: StreamTracker
): string {
  const existing = map.get(index);
  if (existing !== undefined) {
    return existing;
  }
  tracker.partSeq += 1;
  const id = `${prefix}-${tracker.partSeq}`;
  map.set(index, id);
  return id;
}

function* handleAssistantMessage(
  message: SDKAssistantMessage,
  tracker: StreamTracker,
  structuredMode: boolean
): Generator<StreamPart> {
  if (message.parent_tool_use_id !== null) {
    return;
  }
  const content = message.message?.content;
  if (Array.isArray(content)) {
    for (const rawBlock of content) {
      const block = record(rawBlock);
      if (
        block.type === "thinking" &&
        typeof block.thinking === "string" &&
        block.thinking.length > 0 &&
        !tracker.streamedThinkingThisAssistant
      ) {
        tracker.partSeq += 1;
        const id = `reasoning-${tracker.partSeq}`;
        yield { id, text: block.thinking, type: "reasoning-delta" };
        yield { id, type: "reasoning-end" };
      } else if (
        block.type === "text" &&
        typeof block.text === "string" &&
        block.text.length > 0 &&
        !structuredMode &&
        !tracker.streamedThisAssistant
      ) {
        tracker.partSeq += 1;
        const id = `text-${tracker.partSeq}`;
        tracker.streamedText = true;
        yield { id, text: block.text, type: "text-delta" };
        yield { id, type: "text-end" };
      }
    }
  }
  tracker.streamedThisAssistant = false;
  tracker.streamedThinkingThisAssistant = false;
}

function* closeOpenBlocks(tracker: StreamTracker): Generator<StreamPart> {
  for (const id of tracker.openReasoning.values()) {
    yield { id, type: "reasoning-end" };
  }
  tracker.openReasoning.clear();
  for (const id of tracker.openText.values()) {
    yield { id, type: "text-end" };
  }
  tracker.openText.clear();
}

function* handleResultMessage(
  message: SDKResultMessage,
  tracker: StreamTracker,
  options: ConsumeClaudeQueryOptions,
  structuredMode: boolean
): Generator<StreamPart> {
  yield* closeOpenBlocks(tracker);
  if ((message.queued_turn_count ?? 0) === 0) {
    options.closePrompt();
  }
  const isError =
    message.is_error === true ||
    message.subtype === "error_max_structured_output_retries";
  if (isError) {
    if (options.isDeferredInterrupt?.() && !tracker.suppressedDeferredError) {
      tracker.suppressedDeferredError = true;
      return;
    }
    yield { error: new Error(WITHHELD_ERROR), type: "error" };
    return;
  }
  const structuredOutput =
    "structured_output" in message ? message.structured_output : undefined;
  const resultText =
    "result" in message && typeof message.result === "string"
      ? message.result
      : undefined;
  if (structuredMode && structuredOutput !== undefined) {
    tracker.partSeq += 1;
    const id = `text-${tracker.partSeq}`;
    tracker.streamedText = true;
    yield { id, text: JSON.stringify(structuredOutput), type: "text-delta" };
    yield { id, type: "text-end" };
  } else if (
    !tracker.streamedText &&
    resultText !== undefined &&
    resultText.length > 0
  ) {
    tracker.partSeq += 1;
    const id = `text-${tracker.partSeq}`;
    tracker.streamedText = true;
    yield { id, text: resultText, type: "text-delta" };
    yield { id, type: "text-end" };
  }
  const mapped = mapFinishReason(
    message.subtype,
    message.stop_reason ?? undefined
  );
  const finishReason: FinishReason =
    structuredOutput !== undefined && mapped.unified === "tool-calls"
      ? "stop"
      : mapped.unified;
  const providerMetadata = resultProviderMetadata(
    message.total_cost_usd,
    options.freshTurn
  );
  yield {
    finishReason,
    ...(providerMetadata === undefined ? {} : { providerMetadata }),
    rawFinishReason: mapped.raw,
    totalUsage: claudeUsage(message.usage),
    type: "finish",
  };
}

function resultProviderMetadata(
  totalCostUsd: unknown,
  freshTurn: boolean
): Record<string, Record<string, unknown>> | undefined {
  if (
    typeof totalCostUsd !== "number" ||
    !Number.isFinite(totalCostUsd) ||
    totalCostUsd < 0
  ) {
    return undefined;
  }
  return {
    "claude-code": { costUsd: totalCostUsd },
    ...(freshTurn
      ? { [CLAUDE_CODE_FRESH.key]: { [CLAUDE_CODE_FRESH.field]: true } }
      : {}),
  };
}

function mapFinishReason(
  subtype: string | undefined,
  stopReason: string | undefined
): { readonly raw: string | undefined; readonly unified: FinishReason } {
  if (stopReason !== undefined) {
    switch (stopReason) {
      case "end_turn":
      case "stop_sequence":
        return { raw: stopReason, unified: "stop" };
      case "max_tokens":
        return { raw: stopReason, unified: "length" };
      case "tool_use":
        return { raw: stopReason, unified: "tool-calls" };
      case "refusal":
        return { raw: stopReason, unified: "content-filter" };
      default:
        break;
    }
  }
  const raw = stopReason ?? subtype;
  switch (subtype) {
    case "success":
    case undefined:
      return { raw, unified: "stop" };
    case "error_max_turns":
      return { raw, unified: "length" };
    case "error_during_execution":
      return { raw, unified: "error" };
    default:
      return { raw, unified: "other" };
  }
}

function claudeUsage(value: unknown): LanguageModelUsage {
  const raw = record(value);
  const inputTokens = numberField(raw.input_tokens);
  const outputTokens = numberField(raw.output_tokens);
  const cacheReadTokens = numberField(raw.cache_read_input_tokens);
  const cacheWriteTokens = numberField(raw.cache_creation_input_tokens);
  const hasInput =
    inputTokens !== undefined ||
    cacheReadTokens !== undefined ||
    cacheWriteTokens !== undefined;
  const totalInput = hasInput
    ? (inputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
    : undefined;
  const totalTokens =
    totalInput === undefined && outputTokens === undefined
      ? undefined
      : (totalInput ?? 0) + (outputTokens ?? 0);
  return {
    inputTokenDetails: {
      cacheReadTokens,
      cacheWriteTokens,
      noCacheTokens: inputTokens,
    },
    inputTokens: totalInput,
    outputTokenDetails: {
      reasoningTokens: undefined,
      textTokens: outputTokens,
    },
    outputTokens,
    raw: value === undefined ? undefined : (raw as JSONObject),
    totalTokens,
  };
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

type NextStep =
  | { readonly kind: "aborted" }
  | { readonly kind: "done" }
  | { readonly error: unknown; readonly kind: "error" }
  | { readonly kind: "message"; readonly message: SDKMessage };

function nextMessage(
  iterator: AsyncIterator<SDKMessage, void>,
  signal: AbortSignal
): Promise<NextStep> {
  if (signal.aborted) {
    return Promise.resolve({ kind: "aborted" });
  }
  return new Promise<NextStep>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({ kind: "aborted" });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    iterator.next().then(
      (result) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) {
          return;
        }
        settled = true;
        resolve(
          result.done
            ? { kind: "done" }
            : { kind: "message", message: result.value }
        );
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) {
          return;
        }
        settled = true;
        resolve({ error, kind: "error" });
      }
    );
  });
}

export function safeClose(query: Query): boolean {
  try {
    query.close();
    return true;
  } catch {
    return false;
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
