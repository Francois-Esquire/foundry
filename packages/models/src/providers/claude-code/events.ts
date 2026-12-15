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
import {
  type HarnessResponseFormat,
  SessionExpiredError,
  type StreamPart,
} from "@foundry/core/agents";
import type { FinishReason, LanguageModelUsage } from "ai";
import { CLAUDE_CODE_FRESH } from "../../claude-code-cost";
import { record } from "../harness/payload";
import type { DriverRun } from "../harness/tool-report";
import type { ClaudeActivities } from "./activities";
import type { ReportClaudeTool } from "./tools";

const POLICY_REFUSAL = "CLI permission policy refused the tool call";
const INTERRUPT_ERROR_PATTERN = /abort|interrupt|cancel/i;
const SESSION_EXPIRED_PATTERN =
  /no conversation found with session id\b|invalid session id\b|resume_target_not_found/i;
const SESSION_ID_MENTION_PATTERN =
  /(?:no conversation found with session id\s*:?\s*["'`]?|invalid session id\s*(?::\s*["'`]?|["'`]))([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)/i;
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
  readonly cancel?: () => void;
  readonly closePrompt: () => void;
  readonly finish: () => Promise<void>;
  readonly freshTurn: boolean;
  readonly getStderrTail?: () => string;
  readonly isDeferredInterrupt?: () => boolean;
  readonly onMessage: (message: SDKMessage) => Promise<void>;
  readonly responseFormat?: HarnessResponseFormat;
  readonly resumedSessionId?: string;
  readonly signal: AbortSignal;
}

interface StreamTracker {
  readonly emittedBlocks: Set<string>;
  emittedOutput: boolean;
  hasPendingStructuredOutput: boolean;
  readonly openReasoning: Map<number, string>;
  readonly openText: Map<number, string>;
  partSeq: number;
  pendingFinish: StreamPart | undefined;
  pendingStructuredOutput: unknown;
  streamedText: boolean;
  streamedThinkingThisAssistant: boolean;
  streamedThisAssistant: boolean;
  suppressedDeferredError: boolean;
  usageAcc: LanguageModelUsage | undefined;
}

function* flushPendingOnDone(tracker: StreamTracker): Generator<StreamPart> {
  if (tracker.hasPendingStructuredOutput) {
    yield* emitStructuredText(tracker.pendingStructuredOutput, tracker);
    clearPendingStructured(tracker);
  }
  if (tracker.pendingFinish !== undefined) {
    yield tracker.pendingFinish;
    tracker.pendingFinish = undefined;
  }
}

export function consume(
  query: Query,
  options: ConsumeClaudeQueryOptions
): AsyncIterable<StreamPart> {
  const cancel = (): void => {
    options.cancel?.();
    options.closePrompt();
    safeClose(query);
  };
  const cleanup = (): Promise<void> => {
    options.closePrompt();
    safeClose(query);
    return options.finish();
  };
  return {
    [Symbol.asyncIterator](): AsyncIterator<StreamPart> {
      const generator = consumeStream(query, options, cleanup);
      return {
        next: () => generator.next(),
        async return(value) {
          cancel();
          try {
            return await generator.return(value);
          } finally {
            await cleanup();
          }
        },
        async throw(error) {
          cancel();
          try {
            return await generator.throw(error);
          } finally {
            await cleanup();
          }
        },
      };
    },
  };
}

async function* consumeStream(
  query: Query,
  options: ConsumeClaudeQueryOptions,
  cleanup: () => Promise<void>
): AsyncGenerator<StreamPart> {
  const iterator = query[Symbol.asyncIterator]();
  const tracker: StreamTracker = {
    emittedBlocks: new Set(),
    emittedOutput: false,
    hasPendingStructuredOutput: false,
    openReasoning: new Map(),
    openText: new Map(),
    partSeq: 0,
    pendingFinish: undefined,
    pendingStructuredOutput: undefined,
    streamedText: false,
    streamedThinkingThisAssistant: false,
    streamedThisAssistant: false,
    suppressedDeferredError: false,
    usageAcc: undefined,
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
        yield* flushPendingOnDone(tracker);
        break;
      }
      if (step.kind === "error") {
        if (
          options.isDeferredInterrupt?.() &&
          !tracker.suppressedDeferredError &&
          isDeferredInterruptError(step.error)
        ) {
          tracker.suppressedDeferredError = true;
        } else if (
          options.resumedSessionId !== undefined &&
          !hasStreamedOutput(tracker) &&
          isClaudeSessionExpiredError(
            step.error,
            options.getStderrTail?.(),
            options.resumedSessionId
          )
        ) {
          throw new SessionExpiredError(options.resumedSessionId);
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
    await cleanup();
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
    tracker.emittedOutput = true;
    tracker.emittedBlocks.add(id);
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
    tracker.emittedOutput = true;
    tracker.emittedBlocks.add(id);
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
    if (tracker.emittedBlocks.delete(textId)) {
      yield { id: textId, type: "text-end" };
    }
  }
  const reasoningId = tracker.openReasoning.get(index);
  if (reasoningId !== undefined) {
    tracker.openReasoning.delete(index);
    if (tracker.emittedBlocks.delete(reasoningId)) {
      yield { id: reasoningId, type: "reasoning-end" };
    }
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
        tracker.emittedOutput = true;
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
        tracker.emittedOutput = true;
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
    if (tracker.emittedBlocks.delete(id)) {
      yield { id, type: "reasoning-end" };
    }
  }
  tracker.openReasoning.clear();
  for (const id of tracker.openText.values()) {
    if (tracker.emittedBlocks.delete(id)) {
      yield { id, type: "text-end" };
    }
  }
  tracker.openText.clear();
  tracker.emittedBlocks.clear();
}

function discardOpenBlocks(tracker: StreamTracker): void {
  tracker.openReasoning.clear();
  tracker.openText.clear();
  tracker.emittedBlocks.clear();
}

function resetTurnStreamState(tracker: StreamTracker): void {
  tracker.streamedText = false;
  tracker.streamedThisAssistant = false;
  tracker.streamedThinkingThisAssistant = false;
}

function clearPendingStructured(tracker: StreamTracker): void {
  tracker.hasPendingStructuredOutput = false;
  tracker.pendingStructuredOutput = undefined;
}

function* emitStructuredText(
  structuredOutput: unknown,
  tracker: StreamTracker
): Generator<StreamPart> {
  tracker.partSeq += 1;
  const id = `text-${tracker.partSeq}`;
  tracker.emittedOutput = true;
  yield { id, text: JSON.stringify(structuredOutput), type: "text-delta" };
  yield { id, type: "text-end" };
}

function* handleErrorResult(
  message: SDKResultMessage,
  tracker: StreamTracker,
  options: ConsumeClaudeQueryOptions,
  providerMetadata: Record<string, Record<string, unknown>> | undefined,
  rawFinishReason: string | undefined
): Generator<StreamPart> {
  const hadOutput = hasStreamedOutput(tracker);
  resetTurnStreamState(tracker);
  clearPendingStructured(tracker);
  tracker.pendingFinish = undefined;
  if (
    options.isDeferredInterrupt?.() &&
    !tracker.suppressedDeferredError &&
    isDeferredInterruptResult(message)
  ) {
    yield* closeOpenBlocks(tracker);
    tracker.suppressedDeferredError = true;
    if (providerMetadata !== undefined || hasKnownUsage(tracker.usageAcc)) {
      yield {
        finishReason: "stop",
        ...(providerMetadata === undefined ? {} : { providerMetadata }),
        rawFinishReason,
        totalUsage: tracker.usageAcc ?? claudeUsage(undefined),
        type: "finish",
      };
    }
    return;
  }
  if (
    options.resumedSessionId !== undefined &&
    !hadOutput &&
    isClaudeSessionExpiredResult(
      message,
      options.getStderrTail?.(),
      options.resumedSessionId
    )
  ) {
    discardOpenBlocks(tracker);
    throw new SessionExpiredError(options.resumedSessionId);
  }
  yield* closeOpenBlocks(tracker);
  if (providerMetadata !== undefined || hasKnownUsage(tracker.usageAcc)) {
    yield {
      finishReason: "error",
      ...(providerMetadata === undefined ? {} : { providerMetadata }),
      rawFinishReason,
      totalUsage: tracker.usageAcc ?? claudeUsage(undefined),
      type: "finish",
    };
  }
  yield { error: new Error(WITHHELD_ERROR), type: "error" };
}

function* emitResultText(
  message: SDKResultMessage,
  tracker: StreamTracker,
  structuredMode: boolean,
  queuedTurns: number
): Generator<StreamPart> {
  const structuredOutput =
    "structured_output" in message ? message.structured_output : undefined;
  if (structuredMode) {
    if (structuredOutput !== undefined) {
      if (queuedTurns > 0) {
        tracker.hasPendingStructuredOutput = true;
        tracker.pendingStructuredOutput = structuredOutput;
        return;
      }
      clearPendingStructured(tracker);
      yield* emitStructuredText(structuredOutput, tracker);
      return;
    }
    if (queuedTurns === 0 && tracker.hasPendingStructuredOutput) {
      const pending = tracker.pendingStructuredOutput;
      clearPendingStructured(tracker);
      yield* emitStructuredText(pending, tracker);
      return;
    }
  }
  const resultText =
    "result" in message && typeof message.result === "string"
      ? message.result
      : undefined;
  if (
    !tracker.streamedText &&
    resultText !== undefined &&
    resultText.length > 0
  ) {
    tracker.partSeq += 1;
    const id = `text-${tracker.partSeq}`;
    tracker.emittedOutput = true;
    yield { id, text: resultText, type: "text-delta" };
    yield { id, type: "text-end" };
  }
}

function* handleResultMessage(
  message: SDKResultMessage,
  tracker: StreamTracker,
  options: ConsumeClaudeQueryOptions,
  structuredMode: boolean
): Generator<StreamPart> {
  const queuedTurns = message.queued_turn_count ?? 0;
  if (queuedTurns === 0) {
    options.closePrompt();
  }
  if (message.usage !== undefined) {
    tracker.usageAcc = accumulateUsage(tracker.usageAcc, message.usage);
  }
  const providerMetadata = resultProviderMetadata(
    message.total_cost_usd,
    options.freshTurn
  );
  const mapped = mapFinishReason(
    message.subtype,
    message.stop_reason ?? undefined
  );
  if (
    message.is_error === true ||
    message.subtype === "error_max_structured_output_retries"
  ) {
    yield* handleErrorResult(
      message,
      tracker,
      options,
      providerMetadata,
      mapped.raw
    );
    return;
  }
  yield* closeOpenBlocks(tracker);
  yield* emitResultText(message, tracker, structuredMode, queuedTurns);
  resetTurnStreamState(tracker);
  const hasStructured =
    ("structured_output" in message &&
      message.structured_output !== undefined) ||
    tracker.hasPendingStructuredOutput;
  const finishReason: FinishReason =
    hasStructured && mapped.unified === "tool-calls" ? "stop" : mapped.unified;
  const finishPart: StreamPart = {
    finishReason,
    ...(providerMetadata === undefined ? {} : { providerMetadata }),
    rawFinishReason: mapped.raw,
    totalUsage: tracker.usageAcc ?? claudeUsage(message.usage),
    type: "finish",
  };
  if (queuedTurns > 0) {
    tracker.pendingFinish = finishPart;
    return;
  }
  tracker.pendingFinish = undefined;
  yield finishPart;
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

function sumOptional(
  left: number | undefined,
  right: number | undefined
): number | undefined {
  if (left === undefined && right === undefined) {
    return undefined;
  }
  return (left ?? 0) + (right ?? 0);
}

function hasKnownUsage(usage: LanguageModelUsage | undefined): boolean {
  return (
    usage !== undefined &&
    (usage.inputTokens !== undefined ||
      usage.outputTokens !== undefined ||
      usage.totalTokens !== undefined)
  );
}

function accumulateUsage(
  previous: LanguageModelUsage | undefined,
  nextValue: unknown
): LanguageModelUsage {
  const current = claudeUsage(nextValue);
  if (previous === undefined || !hasKnownUsage(previous)) {
    return current;
  }
  if (!hasKnownUsage(current)) {
    return previous;
  }
  const noCacheTokens = sumOptional(
    previous.inputTokenDetails.noCacheTokens,
    current.inputTokenDetails.noCacheTokens
  );
  const cacheReadTokens = sumOptional(
    previous.inputTokenDetails.cacheReadTokens,
    current.inputTokenDetails.cacheReadTokens
  );
  const cacheWriteTokens = sumOptional(
    previous.inputTokenDetails.cacheWriteTokens,
    current.inputTokenDetails.cacheWriteTokens
  );
  const inputTokens = sumOptional(previous.inputTokens, current.inputTokens);
  const outputTokens = sumOptional(previous.outputTokens, current.outputTokens);
  const textTokens = sumOptional(
    previous.outputTokenDetails.textTokens,
    current.outputTokenDetails.textTokens
  );
  const reasoningTokens = sumOptional(
    previous.outputTokenDetails.reasoningTokens,
    current.outputTokenDetails.reasoningTokens
  );
  const totalTokens =
    inputTokens === undefined && outputTokens === undefined
      ? undefined
      : (inputTokens ?? 0) + (outputTokens ?? 0);
  const raw: JSONObject = {
    ...(cacheWriteTokens === undefined
      ? {}
      : { cache_creation_input_tokens: cacheWriteTokens }),
    ...(cacheReadTokens === undefined
      ? {}
      : { cache_read_input_tokens: cacheReadTokens }),
    ...(noCacheTokens === undefined ? {} : { input_tokens: noCacheTokens }),
    ...(outputTokens === undefined ? {} : { output_tokens: outputTokens }),
  };
  return {
    inputTokenDetails: {
      cacheReadTokens,
      cacheWriteTokens,
      noCacheTokens,
    },
    inputTokens,
    outputTokenDetails: {
      reasoningTokens,
      textTokens,
    },
    outputTokens,
    raw,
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

function hasStreamedOutput(tracker: StreamTracker): boolean {
  return tracker.emittedOutput;
}

function matchesClaudeSessionExpiredText(
  text: string,
  resumedSessionId?: string
): boolean {
  if (text.length === 0 || !SESSION_EXPIRED_PATTERN.test(text)) {
    return false;
  }
  if (resumedSessionId === undefined) {
    return true;
  }
  const mentioned = SESSION_ID_MENTION_PATTERN.exec(text)?.[1];
  return mentioned === undefined || mentioned === resumedSessionId;
}

export function isClaudeSessionExpiredError(
  error: unknown,
  stderrTail = "",
  resumedSessionId?: string
): boolean {
  if (SessionExpiredError.is(error)) {
    return true;
  }
  if (
    error instanceof Error &&
    matchesClaudeSessionExpiredText(error.message, resumedSessionId)
  ) {
    return true;
  }
  return matchesClaudeSessionExpiredText(stderrTail, resumedSessionId);
}

function isClaudeSessionExpiredResult(
  message: SDKResultMessage,
  stderrTail = "",
  resumedSessionId?: string
): boolean {
  const raw = record(message);
  if (raw.startup_failure_reason === "resume_target_not_found") {
    return true;
  }
  const errors =
    "errors" in message && Array.isArray(message.errors)
      ? message.errors.filter(
          (entry): entry is string => typeof entry === "string"
        )
      : [];
  if (
    errors.some((entry) =>
      matchesClaudeSessionExpiredText(entry, resumedSessionId)
    )
  ) {
    return true;
  }
  const resultText =
    "result" in message && typeof message.result === "string"
      ? message.result
      : "";
  if (matchesClaudeSessionExpiredText(resultText, resumedSessionId)) {
    return true;
  }
  return matchesClaudeSessionExpiredText(stderrTail, resumedSessionId);
}

function isDeferredInterruptResult(message: SDKResultMessage): boolean {
  const errors =
    "errors" in message && Array.isArray(message.errors)
      ? message.errors.filter(
          (entry): entry is string => typeof entry === "string"
        )
      : [];
  if (errors.length > 0) {
    return errors.some((entry) => INTERRUPT_ERROR_PATTERN.test(entry));
  }
  const stopReason =
    typeof message.stop_reason === "string" ? message.stop_reason : undefined;
  if (stopReason !== undefined && INTERRUPT_ERROR_PATTERN.test(stopReason)) {
    return true;
  }
  return message.subtype === "error_during_execution";
}
