import type { ModelRoute, StreamPart } from "@foundry/core/agents";
import type {
  InferGenerateOutput,
  InferStreamOutput,
  LanguageModelUsage,
  Output,
  ProviderMetadata,
  StreamTextResult,
  TextStreamPart,
  ToolSet,
} from "ai";
import { isDeepEqualData } from "ai";
import type {
  MessageMetadata,
  MessageStatus,
  SessionMessage,
  SessionPart,
  SessionUsage,
} from "../schema";
import type {
  AgentApprovalRequest,
  SessionEvent,
  SessionStream,
  SessionTurnOutcome,
  StreamHandlers,
  TurnCall,
  TurnEnding,
} from "../session/events";
import { normalizeUsage } from "../session/metadata";
import { keptValue, stringifyValue } from "../session/serialize";

import {
  createDenialLog,
  type DenialLog,
  readToolDenialReason,
} from "./denials";
import { createEventQueue } from "./event-queue";
import type { PartPolicy } from "./part-policy";
import { applyPartPolicy } from "./part-policy";
import { isDeferredQuestionResult } from "./question";
import { keepToolOutput, UnkeepableToolOutput } from "./tool-output";

export type { HarnessStreamPart, StreamPart } from "@foundry/core/agents";

type SdkStreamPart = TextStreamPart<ToolSet>;

type RegisteredToolCallPart = Extract<StreamPart, { type: "tool-call" }>;

type RegisteredApprovalRequestPart = Extract<
  StreamPart,
  { type: "tool-approval-request" }
>;

type FinishPart = Extract<StreamPart, { type: "finish" }>;

export type StreamSource =
  | AsyncIterable<StreamPart>
  | Promise<AsyncIterable<StreamPart>>;

export interface TransformOptions<OUTPUT extends Output.Output = never> {
  checkpoint?: (
    snapshot: SessionMessage
  ) => Promise<SessionMessage | undefined>;
  clock?: () => number;
  commit?: (message: SessionMessage) => Promise<SessionMessage>;
  deadlineMs?: number;
  denials?: DenialLog;
  discardEvents?: boolean;
  handlers?: StreamHandlers;
  isQuestionTool?: (toolName: string) => boolean;
  isYielded?: () => boolean;
  maxBuffer?: number;
  model?: ModelRoute;
  onCancel?: () => void;
  onDeadlineExceeded?: () => Promise<void> | void;
  output?: OUTPUT;
  partPolicy?: PartPolicy;
  result?: Promise<
    StreamTextResult<ToolSet, Record<string, unknown>, OUTPUT> | undefined
  >;
  sessionId?: string;
  signal?: AbortSignal;
}

type AccumulatingPart = Extract<SessionPart, { type: "text" | "reasoning" }>;

const CANCELLED = Symbol("stream-cancelled");

export function transformStream<OUTPUT extends Output.Output = never>(
  source: StreamSource,
  options: TransformOptions<OUTPUT> = {}
): SessionStream<OUTPUT> {
  const clock = options.clock ?? Date.now;
  let cancelled = false;
  let activeIterator: AsyncIterator<StreamPart> | undefined;
  let iteratorReturned = false;
  let wakeCancelled: (() => void) | undefined;
  const returnIterator = (
    iterator: AsyncIterator<StreamPart> | undefined
  ): Promise<unknown> | undefined => {
    if (iterator === undefined || iteratorReturned) {
      return undefined;
    }
    iteratorReturned = true;
    return iterator.return?.()?.catch(() => undefined);
  };
  const cancelUpstream = () => {
    if (cancelled) {
      return;
    }
    cancelled = true;
    const wake = wakeCancelled;
    wakeCancelled = undefined;
    wake?.();
    options.onCancel?.();
    returnIterator(activeIterator);
  };
  const queue = createEventQueue<SessionEvent>({
    ...(options.maxBuffer === undefined
      ? {}
      : { maxBuffer: options.maxBuffer }),
    onCancel: cancelUpstream,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const parser = createOutputParser(options.output);

  let resolveEnding!: (value: TurnEnding) => void;
  let resolveText!: (value: string) => void;
  let resolveUsage!: (value: SessionUsage) => void;
  let resolveMessage!: (value: SessionMessage) => void;
  let resolveOutcome!: (value: SessionTurnOutcome) => void;
  const ending = new Promise<TurnEnding>((resolve) => {
    resolveEnding = resolve;
  });
  const text = new Promise<string>((resolve) => {
    resolveText = resolve;
  });
  const usage = new Promise<SessionUsage>((resolve) => {
    resolveUsage = resolve;
  });
  const message = new Promise<SessionMessage>((resolve) => {
    resolveMessage = resolve;
  });
  const outcome = new Promise<SessionTurnOutcome>((resolve) => {
    resolveOutcome = resolve;
  });
  let settleOutput!: (parsed: Parsed) => void;
  const structured = new Promise<InferGenerateOutput<OUTPUT>>(
    (resolve, reject) => {
      settleOutput = (parsed) =>
        "error" in parsed
          ? reject(parsed.error)
          : resolve(parsed.value as InferGenerateOutput<OUTPUT>);
    }
  );
  structured.catch(() => undefined);

  const { handlers } = options;
  const invokeHandler = (event: SessionEvent, isolate: boolean): boolean => {
    const dispatch = () => {
      switch (event.type) {
        case "text-delta":
          handlers?.onText?.(event.delta);
          break;
        case "harness-activity":
          handlers?.onHarnessActivity?.(event.event);
          break;
        case "harness-tool":
          handlers?.onHarnessTool?.(event.event);
          break;
        case "reasoning-delta":
          handlers?.onReasoning?.(event.delta);
          break;
        case "tool-call":
          handlers?.onToolCall?.({
            input: event.input,
            name: event.name,
            provenance: event.provenance,
            toolCallId: event.toolCallId,
          });
          break;
        case "tool-result":
          handlers?.onToolResult?.({
            ...(event.isError === undefined ? {} : { isError: event.isError }),
            output: event.output,
            ...(event.preliminary === undefined
              ? {}
              : { preliminary: event.preliminary }),
            ...(event.reason === undefined ? {} : { reason: event.reason }),
            ...(event.status === undefined ? {} : { status: event.status }),
            toolCallId: event.toolCallId,
          });
          break;
        case "tool-approval-request": {
          const { type: _type, ...request } = event;
          handlers?.onApprovalRequest?.(request);
          break;
        }
        case "harness-question-request": {
          const { type: _type, ...request } = event;
          handlers?.onQuestionRequest?.(request);
          break;
        }
        case "error":
          handlers?.onError?.(event.error);
          break;
        case "finish":
          handlers?.onFinish?.({ message: event.message, usage: event.usage });
          break;
        default:
          break;
      }
    };
    if (!isolate) {
      dispatch();
      return true;
    }
    try {
      dispatch();
      return true;
    } catch {
      return false;
    }
  };
  const emit = async (
    event: SessionEvent,
    isolateHandler = false
  ): Promise<void> => {
    invokeHandler(event, isolateHandler);
    if (options.discardEvents === true) {
      return;
    }
    await queue.enqueue(event);
  };

  const drive = async () => {
    const startedAt = clock();
    const parts: SessionPart[] = [];
    const sessionId = options.sessionId ?? "";
    let messageId: string = crypto.randomUUID();
    let textBuf = "";
    let open: AccumulatingPart | undefined;
    let usageAcc: SessionUsage = emptyUsage();
    const calls: TurnCall[] = [];
    let finish: FinishPart | undefined;
    let lastStreamError: Error | undefined;
    let aborted = false;
    const denials = options.denials ?? createDenialLog();
    let hasApprovalRequest = false;
    let hasDeferredQuestion = false;
    let yielded = false;
    let unkept: Error | undefined;

    const flushOpen = async (bestEffort = false) => {
      if (open === undefined || options.partPolicy === undefined) {
        open = undefined;
        return;
      }
      const index = parts.lastIndexOf(open);
      const closing = open;
      open = undefined;
      if (index !== -1) {
        try {
          parts[index] = await applyPartPolicy(
            closing,
            sessionId,
            options.partPolicy
          );
        } catch (error) {
          parts.splice(index, 1);
          if (!bestEffort) {
            throw error;
          }
        }
      }
    };
    const append = async <P extends SessionPart>(part: P): Promise<P> => {
      await flushOpen();
      const stored = await applyPartPolicy(part, sessionId, options.partPolicy);
      parts.push(stored);
      return stored;
    };
    const accumulate = async (
      type: AccumulatingPart["type"],
      delta: string
    ) => {
      if (open?.type !== type) {
        await flushOpen();
        const part: AccumulatingPart = { text: "", type };
        parts.push(part);
        open = part;
      }
      open.text += delta;
    };
    const close = async (type: AccumulatingPart["type"]) => {
      if (open?.type === type) {
        await flushOpen();
      }
    };

    let terminalSettled = false;
    const appendTerminalError = async (error: Error): Promise<void> => {
      const part: Extract<SessionPart, { type: "error" }> = {
        message: error.message,
        type: "error",
      };
      try {
        parts.push(await applyPartPolicy(part, sessionId, options.partPolicy));
      } catch {
        if (options.partPolicy?.maxPartBytes !== undefined) {
          try {
            parts.push(
              await applyPartPolicy(part, sessionId, {
                maxPartBytes: options.partPolicy.maxPartBytes,
              })
            );
            return;
          } catch {
            parts.push({
              message: "Turn error (redacted).",
              type: "error",
            });
            return;
          }
        }
        parts.push({
          message: "Turn error (redacted).",
          type: "error",
        });
      }
    };
    const finalize = async (
      status: MessageStatus,
      error?: Error,
      finalizeOptions: {
        readonly emitErrorEvent?: boolean;
        readonly endingStatus?: TurnEnding["status"];
      } = {}
    ): Promise<SessionMessage | undefined> => {
      if (terminalSettled) {
        return undefined;
      }
      await flushOpen(status === "error");
      const metadata = buildMetadata(
        options.model,
        usageAcc,
        startedAt,
        clock,
        finish?.providerMetadata
      );
      const assembled = assembleMessage(
        parts,
        status,
        metadata,
        sessionId,
        messageId,
        clock
      );
      const completed = await parser.complete(
        status === "complete" &&
          outputContext(assembled.id, options.model, finish, clock),
        error
      );
      const output = options.output
        ? keptParse(completed, metadata)
        : completed;
      const kept = await keep(assembled, options.commit);
      const committed = kept.message;
      const parsed: Parsed =
        options.output && kept.error ? { error: kept.error } : output;
      const endingValue = buildTurnEnding(
        calls,
        status,
        error,
        kept.error,
        finalizeOptions.endingStatus
      );
      terminalSettled = true;
      resolveEnding(endingValue);
      resolveText(textBuf);
      resolveUsage(usageAcc);
      resolveMessage(committed);
      settleOutput(parsed);
      resolveOutcome(
        outcomeOf(kept, {
          hasApprovalRequest,
          hasDeferredQuestion,
          yielded: yielded || options.isYielded?.() === true,
        })
      );
      for (const event of terminalEvents(
        kept,
        status,
        error,
        usageAcc,
        finalizeOptions.emitErrorEvent !== false
      )) {
        await emit(event, true);
      }
      return committed;
    };

    const toolCall = async (part: RegisteredToolCallPart) => {
      const { input, provenance, providerMetadata, toolCallId, toolName } =
        part;
      const call: Extract<SessionPart, { type: "tool_call" }> = {
        input,
        name: toolName,
        toolCallId,
        type: "tool_call",
      };
      if (providerMetadata) {
        call.providerOptions = providerMetadata;
      }
      if (provenance) {
        call.provenance = provenance;
      }
      const stored = await append(call);
      await emit({
        input: stored.input,
        name: toolName,
        provenance,
        toolCallId,
        type: "tool-call",
      });
    };

    const approvalRequest = async (part: RegisteredApprovalRequestPart) => {
      if (part.isAutomatic === true) {
        return;
      }
      const { approvalId, capability, signature, toolCall: call } = part;
      if (!capability) {
        throw new Error(
          `Approval request for "${call.toolName}" carries no registered capability.`
        );
      }
      const approval: AgentApprovalRequest = {
        approvalId,
        capability,
        input: call.input,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
      };
      if (signature) {
        approval.signature = signature;
      }
      if (part.agentId) {
        approval.agentId = part.agentId;
      }
      if (part.agentGeneration !== undefined) {
        approval.agentGeneration = part.agentGeneration;
      }
      hasApprovalRequest = true;
      const stored = await append({
        approvalId,
        capability,
        input: call.input,
        name: call.toolName,
        signature,
        toolCallId: call.toolCallId,
        type: "tool_approval_request",
      });
      await emit({
        ...approval,
        input: stored.input,
        type: "tool-approval-request",
      });
    };

    const toolError = async (
      part: Extract<SdkStreamPart, { type: "tool-error" }>
    ) => {
      if (part.error instanceof UnkeepableToolOutput) {
        unkept ??= part.error;
      }
      const output = toError(part.error).message;
      const { toolCallId } = part;
      const stored = await append({
        isError: true,
        output,
        status: "failed",
        toolCallId,
        type: "tool_result",
      });
      await emit({
        isError: true,
        output: stored.output,
        status: "failed",
        toolCallId,
        type: "tool-result",
      });
    };

    const toolOutputDenied = async (
      part: Extract<SdkStreamPart, { type: "tool-output-denied" }>
    ) => {
      const reason = denials.take(part.toolCallId);
      const stored = await append({
        ...(reason === undefined ? {} : { reason }),
        status: "denied",
        toolCallId: part.toolCallId,
        type: "tool_result",
      });
      await emit({
        output: undefined,
        ...(stored.reason === undefined ? {} : { reason: stored.reason }),
        status: "denied",
        toolCallId: part.toolCallId,
        type: "tool-result",
      });
    };

    const checkpointStep = async () => {
      if (options.checkpoint === undefined || parts.length === 0) {
        return;
      }
      await flushOpen();
      const snapshot = assembleMessage(
        [...parts],
        "streaming",
        buildMetadata(options.model, usageAcc, startedAt, clock),
        sessionId,
        messageId,
        clock
      );
      const saved = await options.checkpoint(snapshot);
      if (saved !== undefined) {
        messageId = saved.id;
      }
    };

    const emitPreliminaryToolResult = async (
      part: Extract<SdkStreamPart, { type: "tool-result" }>
    ) => {
      const processed = await applyPartPolicy(
        {
          output: part.output,
          toolCallId: part.toolCallId,
          type: "tool_result",
        },
        sessionId,
        options.partPolicy
      );
      await emit({
        output: processed.output,
        preliminary: true,
        toolCallId: part.toolCallId,
        type: "tool-result",
      });
    };

    const emitDeniedToolResult = async (
      part: Extract<SdkStreamPart, { type: "tool-result" }>,
      kept: Extract<SessionPart, { type: "tool_result" }>,
      deniedReason: string
    ) => {
      const stored = await append({
        output: kept.output,
        reason: deniedReason,
        status: "denied",
        toolCallId: part.toolCallId,
        type: "tool_result",
      });
      const emittedOutput =
        options.partPolicy === undefined ? part.output : stored.output;
      await emit({
        output: emittedOutput,
        reason: stored.reason,
        status: "denied",
        toolCallId: part.toolCallId,
        type: "tool-result",
      });
    };

    const toolResult = async (
      part: Extract<SdkStreamPart, { type: "tool-result" }>
    ) => {
      if (part.preliminary) {
        await emitPreliminaryToolResult(part);
        return;
      }
      if (
        options.isQuestionTool?.(part.toolName) === true &&
        isDeferredQuestionResult(part.output)
      ) {
        hasDeferredQuestion = true;
      }
      const kept = keptToolResult(part, (error) => {
        unkept ??= error;
      });
      const loggedReason = denials.take(part.toolCallId);
      const deniedReason = readToolDenialReason(part.output) ?? loggedReason;
      if (deniedReason !== undefined) {
        await emitDeniedToolResult(part, kept, deniedReason);
        return;
      }
      const stored = await append(kept);
      const fallbackOutput = kept.isError === true ? kept.output : part.output;
      const emittedOutput =
        options.partPolicy === undefined ? fallbackOutput : stored.output;
      await emit(
        kept.isError === true
          ? {
              isError: true,
              output: emittedOutput,
              status: "failed",
              toolCallId: part.toolCallId,
              type: "tool-result",
            }
          : {
              output: emittedOutput,
              status: "complete",
              toolCallId: part.toolCallId,
              type: "tool-result",
            }
      );
    };

    const harnessApprovalRequest = async (
      part: Extract<StreamPart, { type: "harness-approval-request" }>
    ) => {
      if (part.approvalMode === "deferred") {
        hasApprovalRequest = true;
      }
      let emittedInput = part.input;
      if (options.partPolicy !== undefined) {
        const processed = await applyPartPolicy(
          {
            approvalId: part.approvalId,
            ...(part.approvalMode === undefined
              ? {}
              : { approvalMode: part.approvalMode }),
            capability: part.capability,
            input: part.input,
            name: part.toolName,
            toolCallId: part.toolCallId,
            type: "tool_approval_request",
          },
          sessionId,
          options.partPolicy
        );
        emittedInput = processed.input;
      }
      await emit({
        ...part,
        input: emittedInput,
        type: "tool-approval-request",
      });
    };

    const finishStep = async (): Promise<boolean> => {
      await checkpointStep();
      if (options.deadlineMs !== undefined && clock() >= options.deadlineMs) {
        yielded = true;
        await options.onDeadlineExceeded?.();
      }
      return true;
    };

    // biome-ignore-start lint/suspicious/noUnnecessaryConditions: Biome cannot resolve the AI SDK's `TextStreamPart` union, so it sees only the harness members of `StreamPart`; tsc validates each case label against the full union.
    const consumeStepOrFinish = async (part: StreamPart): Promise<boolean> => {
      switch (part.type) {
        case "error": {
          const error = toError(part.error);
          lastStreamError = error;
          await append({ message: error.message, type: "error" });
          await emit({ error, type: "error" });
          return true;
        }
        case "abort":
          aborted = true;
          throw new Error(part.reason ?? "Harness turn interrupted.");
        case "start-step":
          parser.step();
          return true;
        case "finish-step":
          usageAcc = recordFinishStep(part, calls, usageAcc);
          return await finishStep();
        case "finish":
          finish = part;
          lastStreamError = undefined;
          usageAcc = recordFinish(part, calls, usageAcc);
          return true;
        default:
          return true;
      }
    };

    const consume = async (part: StreamPart): Promise<boolean> => {
      switch (part.type) {
        case "text-delta":
          if (part.text) {
            await accumulate("text", part.text);
            textBuf += part.text;
            parser.text(part.text);
            await emit({ delta: part.text, type: "text-delta" });
          }
          break;
        case "reasoning-delta":
          if (part.text) {
            await accumulate("reasoning", part.text);
            await emit({ delta: part.text, type: "reasoning-delta" });
          }
          break;
        case "text-end":
          await close("text");
          break;
        case "reasoning-end":
          await close("reasoning");
          break;
        case "tool-call":
          await toolCall(part);
          break;
        case "tool-result":
          await toolResult(part);
          break;
        case "tool-error":
          await toolError(part);
          break;
        case "tool-approval-request":
          await approvalRequest(part);
          break;
        case "tool-approval-response":
          if (!part.approved && part.reason !== undefined) {
            denials.record(part.toolCall.toolCallId, part.reason);
          }
          break;
        case "tool-output-denied":
          await toolOutputDenied(part);
          break;
        case "harness-approval-request":
          await harnessApprovalRequest(part);
          break;
        case "harness-question-request":
          hasDeferredQuestion = true;
          await emit(part);
          break;
        case "harness-activity":
        case "harness-tool":
          await emit(part);
          break;
        default:
          return await consumeStepOrFinish(part);
      }
      return true;
    };
    // biome-ignore-end lint/suspicious/noUnnecessaryConditions: see above

    const raceCancel = <T>(
      promise: Promise<T>
    ): Promise<T | typeof CANCELLED> => {
      if (cancelled) {
        return Promise.resolve(CANCELLED);
      }
      return new Promise<T | typeof CANCELLED>((resolve, reject) => {
        let settled = false;
        const finishRace = (cb: () => void) => {
          if (settled) {
            return;
          }
          settled = true;
          if (wakeCancelled === onCancel) {
            wakeCancelled = undefined;
          }
          cb();
        };
        const onCancel = () => {
          finishRace(() => resolve(CANCELLED));
        };
        wakeCancelled = onCancel;
        promise.then(
          (value) => finishRace(() => resolve(value)),
          (error) => finishRace(() => reject(error))
        );
      });
    };

    const readNext = (
      iterator: AsyncIterator<StreamPart>
    ): Promise<IteratorResult<StreamPart> | typeof CANCELLED> =>
      raceCancel(iterator.next());

    const closeIterator = async (
      iterator: AsyncIterator<StreamPart>,
      streamDone: boolean
    ) => {
      activeIterator = undefined;
      if (streamDone) {
        return;
      }
      const closing = returnIterator(iterator);
      if (!cancelled) {
        await closing;
      }
    };

    const acquireStream = async (): Promise<
      AsyncIterable<StreamPart> | undefined
    > => {
      const sourcePromise = Promise.resolve(source);
      sourcePromise.catch(() => undefined);
      const resolved = await raceCancel(sourcePromise);
      return resolved === CANCELLED || cancelled ? undefined : resolved;
    };

    const pumpStream = async () => {
      const resolved = await acquireStream();
      if (resolved === undefined) {
        return;
      }
      const iterator = resolved[Symbol.asyncIterator]();
      activeIterator = iterator;
      let streamDone = false;
      try {
        while (!cancelled) {
          const next = await readNext(iterator);
          if (next === CANCELLED || cancelled) {
            break;
          }
          if (next.done) {
            streamDone = true;
            break;
          }
          if (!(await consume(next.value))) {
            break;
          }
        }
      } finally {
        await closeIterator(iterator, streamDone);
      }
    };

    const settleAfterPump = async () => {
      if (cancelled) {
        const error = new Error("Stream cancelled by consumer.");
        await appendTerminalError(error);
        await finalize("error", error, { endingStatus: "cancelled" });
        return;
      }
      if (lastStreamError !== undefined) {
        await finalize("error", lastStreamError, {
          emitErrorEvent: false,
          endingStatus: failureEndingStatus(
            false,
            false,
            options.signal,
            lastStreamError
          ),
        });
        return;
      }
      if (finish === undefined && options.signal?.aborted === true) {
        const error = abortReasonError(options.signal);
        await appendTerminalError(error);
        await finalize("error", error, { endingStatus: "cancelled" });
        return;
      }
      if (unkept) {
        throw unkept;
      }
      await finalize("complete");
    };

    try {
      try {
        await pumpStream();
        await settleAfterPump();
      } catch (err) {
        if (!terminalSettled) {
          const error = toError(err);
          await appendTerminalError(error);
          await finalize("error", error, {
            endingStatus: failureEndingStatus(
              cancelled,
              aborted,
              options.signal,
              error
            ),
          });
        }
      }
    } finally {
      queue.close();
    }
  };

  drive().catch(() => undefined);

  return {
    [Symbol.asyncIterator]: () => queue.iterator(),
    ending,
    message,
    outcome,
    output: structured,
    partialOutputStream: parser.partials as AsyncIterable<
      InferStreamOutput<OUTPUT>
    >,
    result: options.result ?? Promise.resolve(undefined),
    text,
    usage,
  };
}

type Parsed = { value: unknown } | { error: unknown };
type OutputContext = Parameters<Output.Output["parseCompleteOutput"]>[1];

interface OutputParser {
  complete(context: OutputContext | false, error?: Error): Promise<Parsed>;
  readonly partials: AsyncIterable<unknown>;
  step(): void;
  text(delta: string): void;
}

function createOutputParser(output: Output.Output | undefined): OutputParser {
  const partials = createEventQueue<unknown>();
  let stepText = "";
  let last: unknown;
  let pending: Promise<void> = Promise.resolve();
  return {
    async complete(context, error) {
      await pending;
      partials.close();
      if (!output) {
        return { value: undefined };
      }
      if (!context) {
        return { error: error ?? new Error("The turn ended with an error.") };
      }
      try {
        return {
          value: await output.parseCompleteOutput({ text: stepText }, context),
        };
      } catch (invalid) {
        return { error: invalid };
      }
    },
    partials: { [Symbol.asyncIterator]: () => partials.iterator() },
    step() {
      stepText = "";
    },
    text(delta) {
      if (!output) {
        return;
      }
      stepText += delta;
      const text = stepText;
      pending = pending.then(() => parsePartial(output, text));
    },
  };

  async function parsePartial(spec: Output.Output, text: string) {
    let result:
      | Awaited<ReturnType<Output.Output["parsePartialOutput"]>>
      | undefined;
    try {
      result = await spec.parsePartialOutput({ text });
    } catch {
      return;
    }
    if (result && !isDeepEqualData(result.partial, last)) {
      last = result.partial;
      await partials.enqueue(result.partial);
    }
  }
}

function outputContext(
  id: string,
  model: ModelRoute | undefined,
  finish: Extract<SdkStreamPart, { type: "finish" }> | undefined,
  clock: () => number
): OutputContext {
  return {
    finishReason: finish?.finishReason ?? "other",
    response: {
      id,
      modelId: model?.id ?? "unknown",
      timestamp: new Date(clock()),
    },
    usage: finish?.totalUsage ?? emptyModelUsage(),
  };
}

function keptParse(parsed: Parsed, metadata: MessageMetadata): Parsed {
  if (!("value" in parsed)) {
    return parsed;
  }
  try {
    metadata.output = keptValue(parsed.value);
    return parsed;
  } catch (cause) {
    return {
      error: new Error(
        `The turn's structured output has no JSON form, so the session cannot keep it: ${toError(cause).message}`,
        { cause }
      ),
    };
  }
}

function keptToolResult(
  part: { output: unknown; toolCallId: string; toolName: string },
  unkept: (error: Error) => void
): Extract<SessionPart, { type: "tool_result" }> {
  const { output, toolCallId, toolName } = part;
  try {
    return {
      output: keepToolOutput(output, toolName, toolCallId),
      status: "complete",
      toolCallId,
      type: "tool_result",
    };
  } catch (cause) {
    const error = toError(cause);
    unkept(error);
    return {
      isError: true,
      output: error.message,
      status: "failed",
      toolCallId,
      type: "tool_result",
    };
  }
}

function assembleMessage(
  parts: SessionPart[],
  status: MessageStatus,
  metadata: MessageMetadata,
  sessionId: string,
  id: string,
  clock: () => number
): SessionMessage {
  const now = clock();
  return {
    createdAt: now,
    id,
    metadata,
    parts,
    role: "assistant",
    sessionId,
    status,
    updatedAt: now,
  };
}

function outcomeOf(
  kept: { readonly error?: Error; readonly message: SessionMessage },
  flags: {
    readonly hasApprovalRequest: boolean;
    readonly hasDeferredQuestion: boolean;
    readonly yielded: boolean;
  }
): SessionTurnOutcome {
  if (kept.error) {
    return "failed";
  }
  if (kept.message.status === "complete") {
    if (flags.hasDeferredQuestion) {
      return "awaiting-question";
    }
    if (flags.hasApprovalRequest) {
      return "awaiting-approval";
    }
    if (flags.yielded) {
      return "yielded";
    }
  }
  return "complete";
}

function terminalEvents(
  kept: { readonly error?: Error; readonly message: SessionMessage },
  status: MessageStatus,
  error: Error | undefined,
  usage: SessionUsage,
  emitErrorEvent = true
): SessionEvent[] {
  const events: SessionEvent[] = kept.error
    ? [{ error: kept.error, type: "error" }]
    : [];
  if (status === "error") {
    if (emitErrorEvent) {
      events.push({ error: error ?? new Error("stream error"), type: "error" });
    }
  } else if (kept.message.status === "complete") {
    events.push({ message: kept.message, type: "finish", usage });
  }
  return events;
}

async function keep(
  assembled: SessionMessage,
  commit: TransformOptions["commit"]
): Promise<{ readonly error?: Error; readonly message: SessionMessage }> {
  if (!commit) {
    return { message: assembled };
  }
  try {
    return { message: await commit(assembled) };
  } catch (cause) {
    const error = new Error(
      `The session could not keep the turn's reply: ${toError(cause).message}`,
      { cause }
    );
    return {
      error,
      message: {
        ...assembled,
        parts: [...assembled.parts, { message: error.message, type: "error" }],
        status: "error",
      },
    };
  }
}

function emptyUsage(): SessionUsage {
  return { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
}

function addUsage(acc: SessionUsage, delta: SessionUsage): SessionUsage {
  const result: SessionUsage = {
    inputTokens: acc.inputTokens + delta.inputTokens,
    outputTokens: acc.outputTokens + delta.outputTokens,
    totalTokens: acc.totalTokens + delta.totalTokens,
  };
  if (
    acc.cachedInputTokens !== undefined ||
    delta.cachedInputTokens !== undefined
  ) {
    result.cachedInputTokens =
      (acc.cachedInputTokens ?? 0) + (delta.cachedInputTokens ?? 0);
  }
  if (
    acc.cacheWriteTokens !== undefined ||
    delta.cacheWriteTokens !== undefined
  ) {
    result.cacheWriteTokens =
      (acc.cacheWriteTokens ?? 0) + (delta.cacheWriteTokens ?? 0);
  }
  if (
    acc.reasoningTokens !== undefined ||
    delta.reasoningTokens !== undefined
  ) {
    result.reasoningTokens =
      (acc.reasoningTokens ?? 0) + (delta.reasoningTokens ?? 0);
  }
  return result;
}

function hasReportedUsage(usage: LanguageModelUsage | undefined): boolean {
  if (usage === undefined) {
    return false;
  }
  return (
    usage.inputTokens !== undefined ||
    usage.outputTokens !== undefined ||
    usage.totalTokens !== undefined ||
    usage.inputTokenDetails?.noCacheTokens !== undefined ||
    usage.inputTokenDetails?.cacheReadTokens !== undefined ||
    usage.inputTokenDetails?.cacheWriteTokens !== undefined ||
    usage.outputTokenDetails?.textTokens !== undefined ||
    usage.outputTokenDetails?.reasoningTokens !== undefined
  );
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof DOMException !== "undefined" &&
      error instanceof DOMException &&
      error.name === "AbortError")
  );
}

function abortReasonError(signal: AbortSignal): Error {
  const { reason } = signal;
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(typeof reason === "string" ? reason : "Stream aborted.");
}

function failureEndingStatus(
  cancelled: boolean,
  aborted: boolean,
  signal: AbortSignal | undefined,
  error: Error
): TurnEnding["status"] {
  return cancelled || aborted || signal?.aborted === true || isAbortError(error)
    ? "cancelled"
    : "failed";
}

function buildTurnEnding(
  calls: readonly TurnCall[],
  status: MessageStatus,
  error: Error | undefined,
  keptError: Error | undefined,
  explicitStatus: TurnEnding["status"] | undefined
): TurnEnding {
  const endingStatus: TurnEnding["status"] =
    explicitStatus ??
    (status === "error" || keptError !== undefined ? "failed" : "complete");
  const endingError =
    endingStatus === "complete" ? undefined : (error ?? keptError);
  return {
    calls: [...calls],
    ...(endingError === undefined ? {} : { error: endingError }),
    status: endingStatus,
  };
}

function recordFinishStep(
  part: Extract<SdkStreamPart, { type: "finish-step" }>,
  calls: TurnCall[],
  usageAcc: SessionUsage
): SessionUsage {
  calls.push({
    ...(part.providerMetadata === undefined
      ? {}
      : { providerMetadata: part.providerMetadata }),
    usage: part.usage,
  });
  return addUsage(usageAcc, normalizeUsage(part.usage));
}

function recordFinish(
  part: FinishPart,
  calls: TurnCall[],
  usageAcc: SessionUsage
): SessionUsage {
  if (calls.length === 0) {
    if (
      hasReportedUsage(part.totalUsage) ||
      part.providerMetadata !== undefined
    ) {
      calls.push({
        ...(part.providerMetadata === undefined
          ? {}
          : { providerMetadata: part.providerMetadata as ProviderMetadata }),
        usage: part.totalUsage,
      });
      return normalizeUsage(part.totalUsage);
    }
    return usageAcc;
  }
  return hasReportedUsage(part.totalUsage)
    ? normalizeUsage(part.totalUsage)
    : usageAcc;
}

function emptyModelUsage(): LanguageModelUsage {
  return {
    inputTokenDetails: {
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
      noCacheTokens: undefined,
    },
    inputTokens: undefined,
    outputTokenDetails: { reasoningTokens: undefined, textTokens: undefined },
    outputTokens: undefined,
    totalTokens: undefined,
  };
}

function buildMetadata(
  model: ModelRoute | undefined,
  usage: SessionUsage,
  startedAt: number,
  clock: () => number,
  providerMetadata?: Record<string, Record<string, unknown>>
): MessageMetadata {
  const completedAt = clock();
  return {
    ...(model
      ? {
          model: { id: model.id, provider: model.provider },
        }
      : {}),
    ...(providerMetadata === undefined
      ? {}
      : { providerOptions: providerMetadata }),
    timing: { completedAt, durationMs: completedAt - startedAt, startedAt },
    usage,
  };
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(stringifyValue(value));
}
